// Non-live remote-access provider guard.
//
// Remote-access doors (Tailscale Funnel/Serve, Cloudflare Named Tunnel) may
// only be inspected or opened from the *live* installation. A developer
// checkout, a test run or any server pointed at a temporary data directory
// must never spawn the real `tailscale` or `cloudflared` binaries: doing so
// could expose a real machine or interfere with the owner's live tunnels.
//
// This module decides which CLI runner the server hands to the remote-access
// adapter:
//   - `live`  the caller's runner, or the real `execFile` runner;
//   - `fake`  a deterministic in-memory runner that reports both CLIs as
//             absent, so every door stays closed and every switch fails
//             with an explicit "not installed" reason.
//
// The rule is deliberately fail-closed and identity-based:
//   1. Any test/dev/harness signal (NODE_ENV, VITEST, node --test, a Tauri
//      dev/debug build, ...) forces `fake`, whatever the environment says.
//   2. Otherwise `live` requires an explicit live-install marker file inside
//      the data directory. The marker is created only by the installed
//      desktop app/installer; it is never inferred from `os.homedir()`,
//      `USERPROFILE`, `cwd`, `.git` or any environment variable.
//   3. The marker file and every ancestor directory must be real files and
//      directories: symlinks, Windows reparse points and junctions are
//      rejected, and the resolved path must equal `realpath`.
//   4. Even a valid marker is not enough when the backend runs from a source
//      checkout (its `cwd` or an ancestor contains `.git`): a developer build
//      pointed at a real data directory must stay on the fake provider.
//
// An explicitly injected runner that is *not* the production default is
// always honoured: that is the unit-test injection seam (fixtures spy on it
// instead of spawning processes).

import fs from 'node:fs';
import path from 'node:path';
import { defaultCliRunner, type CliRunOptions, type CliRunResult, type CliRunner } from './adapters/orca-cli';
import { defaultDataDir } from './store';

export type RemoteAccessProviderMode = 'live' | 'fake';

export interface RuntimeSignalInput {
  env?: NodeJS.ProcessEnv;
  execArgv?: string[];
  argv?: string[];
}

export interface LiveDataDirInput extends RuntimeSignalInput {
  dataDir: string;
  platform?: NodeJS.Platform;
  /**
   * Working directory of the backend process. Defaults to `process.cwd()`.
   * Used only to reject `live` when it runs from a source checkout.
   */
  cwd?: string;
}

export interface ResolveRunnerInput extends LiveDataDirInput {
  runner?: CliRunner;
}

/** Explicit opt-out used by the desktop shell: `fake` always wins. */
export const REMOTE_ACCESS_PROVIDER_ENV = 'ORCA_CONSOLE_REMOTE_ACCESS';

/**
 * Marker written by the installed desktop app/installer into its data
 * directory. Its presence is the *only* live-identity signal; tests and
 * development checkouts never create it.
 */
export const LIVE_INSTALL_MARKER_FILE = 'live-install.json';

const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT = 0x400;

function normalized(target: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(target);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isReparsePoint(target: string, platform: NodeJS.Platform): boolean {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return true;
  if (platform === 'win32') {
    const attributes = (stat as fs.Stats & { attributes?: number }).attributes ?? 0;
    if ((attributes & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return true;
  }
  return false;
}

/**
 * True when `target` (and every ancestor up to the filesystem root) is a real
 * directory/file with no symlink, junction or other reparse point, and when
 * `realpath(target)` agrees with the spelling the caller passed in.
 */
function hasNoReparsePointInPath(target: string, platform: NodeJS.Platform): boolean {
  let current = path.resolve(target);
  for (;;) {
    try {
      if (isReparsePoint(current, platform)) return false;
    } catch {
      // A missing or unreadable component cannot be trusted.
      return false;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  try {
    const real = fs.realpathSync.native
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
    return normalized(real, platform) === normalized(target, platform);
  } catch {
    return false;
  }
}

/**
 * True when `dataDir` holds a well-formed live-install marker: a regular,
 * non-symlink file whose parsed JSON says `{ "live": true }`, in a directory
 * tree that contains no symlink, junction or Windows reparse point.
 */
export function hasLiveInstallMarker(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const marker = path.join(path.resolve(dataDir), LIVE_INSTALL_MARKER_FILE);
  try {
    const stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (platform === 'win32') {
      const attributes = (stat as fs.Stats & { attributes?: number }).attributes ?? 0;
      if ((attributes & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return false;
    }
    if (!hasNoReparsePointInPath(path.resolve(dataDir), platform)) return false;
    const parsed: unknown = JSON.parse(fs.readFileSync(marker, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && (parsed as { live?: unknown }).live === true);
  } catch {
    return false;
  }
}

/**
 * True when the process itself is a test/dev harness (regardless of the data
 * directory): `NODE_ENV=test|development|dev`, Vitest/Jest, `node --test`, a
 * `*.test.js` entrypoint, or a Tauri dev/debug build.
 *
 * `ORCA_CONSOLE_REMOTE_ACCESS=live` is intentionally NOT consulted here: a
 * harness signal always wins, so test/dev mode uses the fake provider even
 * when the environment asks for `live`.
 */
export function isTestOrDevRuntime(input: RuntimeSignalInput = {}): boolean {
  const env = input.env ?? process.env;
  const execArgv = input.execArgv ?? process.execArgv;
  const argv = input.argv ?? process.argv;
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'test' || nodeEnv === 'development' || nodeEnv === 'dev') return true;
  if (env.VITEST || env.JEST_WORKER_ID || env.ORCA_CONSOLE_TEST === '1') return true;
  if (env.TAURI_DEV || env.TAURI_ENV_DEBUG || env.ORCA_CONSOLE_DEV === '1' || env.ORCA_CONSOLE_DESKTOP_DEV === '1') {
    return true;
  }
  if (execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'))) return true;
  return argv.some((arg) => /(?:^|[\\/])[^\\/]*\.test\.[cm]?js$/.test(arg));
}

/**
 * True when `cwd` (or any ancestor) is inside a source checkout, i.e. contains
 * a `.git` entry. The installed app lives in its install directory and never
 * has a checkout marker; a developer build (`node dist/server.js` from the
 * repository) does. A `.git` file counts too, because a worktree uses one.
 */
export function isDevelopmentCheckout(
  cwd: string,
  exists: (candidate: string) => boolean = (candidate) => fs.existsSync(candidate),
): boolean {
  let current = path.resolve(cwd);
  for (;;) {
    if (exists(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * True only for a live installation: no test/dev/harness signal, not running
 * from a source checkout, and a valid explicit live-install marker in a
 * non-reparse directory tree.
 */
export function isLiveDataDir(input: LiveDataDirInput): boolean {
  const platform = input.platform ?? process.platform;
  if (isTestOrDevRuntime(input)) return false;
  const cwd = input.cwd ?? process.cwd();
  // An implicit cwd belongs to the real process: under a real test harness
  // `isTestOrDevRuntime()` (no injected overrides) is already true, so only an
  // explicit cwd or a genuinely non-harness process applies the checkout rule.
  if ((input.cwd !== undefined || !isTestOrDevRuntime()) && isDevelopmentCheckout(cwd)) {
    return false;
  }
  return hasLiveInstallMarker(input.dataDir, platform);
}

/**
 * `fake` unless this is the live install running outside a test/dev harness.
 * `ORCA_CONSOLE_REMOTE_ACCESS=live` can no longer override a harness signal or
 * a missing live-install marker; only `fake` is honoured as an explicit
 * override.
 */
export function remoteAccessProviderMode(input: LiveDataDirInput): RemoteAccessProviderMode {
  const env = input.env ?? process.env;
  const explicit = (env[REMOTE_ACCESS_PROVIDER_ENV] ?? '').trim().toLowerCase();
  if (explicit === 'fake') return 'fake';
  return isLiveDataDir(input) ? 'live' : 'fake';
}

function enoent(file: string): Error {
  const error = new Error(`spawn ${file} ENOENT (remote access disabled outside the live installation)`) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

const fakeRemoteAccessRunners = new WeakSet<CliRunner>();

/**
 * Deterministic in-memory provider. It never touches the filesystem or spawns
 * a process; both CLIs are reported absent, so the adapter honestly shows every
 * public door as unavailable instead of pretending one is open.
 */
export function createFakeRemoteAccessRunner(): CliRunner {
  const runner: CliRunner = async (
    file: string, _args: string[] = [], _options: CliRunOptions = {},
  ): Promise<CliRunResult> => {
    throw enoent(file);
  };
  fakeRemoteAccessRunners.add(runner);
  return runner;
}

/**
 * Explicit provenance for the built-in fake provider. Callers that perform
 * local (non-remote-access) CLI reads can tell the fake provider apart from an
 * injected runner without inspecting error text; an injected runner is never
 * classified as the fake provider.
 */
export function isFakeRemoteAccessRunner(runner: unknown): boolean {
  return typeof runner === 'function' && fakeRemoteAccessRunners.has(runner as CliRunner);
}

/**
 * Chooses the runner for remote access. The production default is replaced by
 * the fake provider unless this is the live installation. An explicitly
 * injected (non-default) runner is preserved so unit fixtures keep working.
 */
export function resolveRemoteAccessCliRunner(input: ResolveRunnerInput): CliRunner {
  if (remoteAccessProviderMode(input) === 'live') {
    return input.runner ?? defaultCliRunner;
  }
  if (input.runner && input.runner !== defaultCliRunner) return input.runner;
  return createFakeRemoteAccessRunner();
}

/**
 * Runner for reading this PC's own Orca (bots, accounts and quota). Those reads
 * open no remote door, so a trial copy (a source checkout or a copied DATA_DIR)
 * uses the real CLI instead of the fake provider. Remote access must keep using
 * `resolveRemoteAccessCliRunner`. A test/dev harness and any injected runner
 * are left as they are.
 */
export function resolveLocalReadCliRunner(runner: CliRunner, runtime: RuntimeSignalInput = {}): CliRunner {
  return isFakeRemoteAccessRunner(runner) && !isTestOrDevRuntime(runtime) ? defaultCliRunner : runner;
}

/** Convenience wrapper for adapter defaults (no store/store root in scope). */
export function defaultRemoteAccessCliRunner(): CliRunner {
  return resolveRemoteAccessCliRunner({ dataDir: defaultDataDir() });
}

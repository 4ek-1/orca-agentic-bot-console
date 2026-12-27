// W2 · Orca CLI adapter.
// Read-only access to the Orca CLI through `execFile` only (never a shell
// string). Used by `departments.ts` (bot list) and `quota.ts` (account quota
// fallback). The Orca CLI is resolved from trusted installed locations only;
// ambient PATH entries never choose the executable, and child processes get a
// sanitized environment with a trusted-only search path.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { probeWindowsReparsePoints, probeWindowsReparsePointsAsync } from '../oabc-backup-folder';

const WINDOWS_DRIVE_QUALIFIED = /^[A-Za-z]:[\\/]/;
// Explicit minimal child environment allowlist: only runtime basics, user
// profile/config locations, and locale/timezone settings the Orca CLI needs.
// Preload, loader, proxy, credential, and feature-specific variables are never
// inherited from the backend process environment.
const CLI_CHILD_ENV_ALLOWLIST = new Set([
  'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'USER', 'USERNAME',
  'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
]);
const WINDOWS_SYSTEM_ENV_KEYS = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT']);

export type OrcaCliExecutableResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'cli-missing' | 'cli-unsafe' };

type TrustedPathInspection =
  | { readonly ok: true; readonly path: string; readonly windowsComponents: readonly string[] }
  | { readonly ok: false; readonly reason: 'missing' | 'unsafe' };

/** Answers for the reparse-point attribute of each path; `null` means "could not check". */
export type ReparseCheck = (paths: readonly string[]) => boolean[] | null;

/** `null` and `false` both fail closed. */
function reparseClean(paths: readonly string[], check: ReparseCheck): boolean {
  const verdicts = check(paths);
  return verdicts !== null && verdicts.length === paths.length && verdicts.every((clean) => clean === true);
}

interface InspectedTrustedDirectory {
  readonly path: string;
  readonly windowsComponents: readonly string[];
}

/**
 * Validates an absolute path by walking every component from the filesystem
 * root: each component must be a regular non-symlink entry, ancestors must be
 * directories, the resolved path must not contain the PATH separator, and
 * realpath must equal the lexical path. On Windows it also probes the
 * `FILE_ATTRIBUTE_REPARSE_POINT` attribute on every component (root through
 * target) with the trusted sanitized PowerShell executable; a missing or
 * failing probe fails closed. Returns the resolved path or a fail-closed reason.
 */
function inspectTrustedAbsolutePath(
  target: string,
  expected: 'file' | 'directory',
  verifyWindowsReparse = true,
  check: ReparseCheck = probeWindowsReparsePoints,
): TrustedPathInspection {
  if (typeof target !== 'string' || target.length === 0) return { ok: false, reason: 'unsafe' };
  if (process.platform === 'win32') {
    if (!WINDOWS_DRIVE_QUALIFIED.test(target)) return { ok: false, reason: 'unsafe' };
  } else if (!path.posix.isAbsolute(target)) {
    return { ok: false, reason: 'unsafe' };
  }
  if (target.split(/[\\/]/).includes('..')) return { ok: false, reason: 'unsafe' };
  const resolved = process.platform === 'win32' ? path.win32.resolve(target) : path.posix.resolve(target);
  if (process.platform === 'win32' && !WINDOWS_DRIVE_QUALIFIED.test(resolved)) return { ok: false, reason: 'unsafe' };
  // A directory containing the PATH delimiter would serialize as multiple
  // PATH entries, so the child PATH could name unvalidated directories.
  if (resolved.includes(path.delimiter)) return { ok: false, reason: 'unsafe' };
  try {
    const parsed = path.parse(resolved);
    let current = parsed.root;
    let stats = fs.lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return { ok: false, reason: 'unsafe' };
    const windowsComponents: string[] = [current];
    const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      try {
        stats = fs.lstatSync(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unsafe' };
      }
      if (stats.isSymbolicLink()) return { ok: false, reason: 'unsafe' };
      windowsComponents.push(current);
      const last = index === segments.length - 1;
      if (last) {
        if (expected === 'file' ? !stats.isFile() : !stats.isDirectory()) return { ok: false, reason: 'unsafe' };
      } else if (!stats.isDirectory()) {
        return { ok: false, reason: 'unsafe' };
      }
    }
    const real = fs.realpathSync(resolved);
    const same = process.platform === 'win32' ? real.toLowerCase() === resolved.toLowerCase() : real === resolved;
    if (!same) return { ok: false, reason: 'unsafe' };
    if (verifyWindowsReparse && process.platform === 'win32') {
      if (!reparseClean(windowsComponents, check)) return { ok: false, reason: 'unsafe' };
    }
    return { ok: true, path: resolved, windowsComponents };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unsafe' };
  }
}

function inspectTrustedCliDirectory(
  dir: string,
  verifyWindowsReparse = true,
): InspectedTrustedDirectory | null {
  const inspected = inspectTrustedAbsolutePath(dir, 'directory', verifyWindowsReparse);
  return inspected.ok ? { path: inspected.path, windowsComponents: inspected.windowsComponents } : null;
}

function inspectWindowsRootRaw(rawValue: unknown): InspectedTrustedDirectory | null {
  if (typeof rawValue !== 'string' || rawValue.length === 0) return null;
  if (!WINDOWS_DRIVE_QUALIFIED.test(rawValue)) return null;
  if (rawValue.split(/[\\/]/).includes('..')) return null;
  const resolved = path.win32.resolve(rawValue);
  if (!WINDOWS_DRIVE_QUALIFIED.test(resolved)) return null;
  return inspectTrustedCliDirectory(resolved, false);
}

/**
 * Reads a trusted root from the local startup environment and validates the
 * directory itself (drive-qualified, absolute, existing non-symlink/non-reparse
 * directory, canonical path). Trust boundary: on Windows the root variables
 * still come from the local startup environment; true tamper resistance
 * against a same-user process requires a protected startup environment or
 * installation.
 */
function validatedWindowsRoot(rawValue: unknown, check: ReparseCheck): string | null {
  const inspected = inspectWindowsRootRaw(rawValue);
  if (!inspected) return null;
  if (process.platform === 'win32' && !reparseClean(inspected.windowsComponents, check)) return null;
  return inspected.path;
}

function windowsEnvironmentPath(env: NodeJS.ProcessEnv, check: ReparseCheck): string[] {
  const candidates: string[] = [];
  const rawSystemRoot = typeof env.SystemRoot === 'string' && env.SystemRoot.length > 0
    ? env.SystemRoot
    : env.WINDIR;
  const systemRoot = inspectWindowsRootRaw(rawSystemRoot);
  if (systemRoot) {
    const system32 = path.win32.join(systemRoot.path, 'System32');
    candidates.push(
      system32,
      systemRoot.path,
      path.win32.join(system32, 'Wbem'),
      path.win32.join(system32, 'WindowsPowerShell', 'v1.0'),
    );
  }
  const localAppData = inspectWindowsRootRaw(env.LOCALAPPDATA);
  if (localAppData) {
    candidates.push(path.win32.join(localAppData.path, 'Programs', 'orca', 'resources', 'bin'));
  }
  for (const key of ['ProgramFiles', 'ProgramFiles(x86)'] as const) {
    const root = inspectWindowsRootRaw(env[key]);
    if (!root) continue;
    candidates.push(
      path.win32.join(root.path, 'Tailscale'),
      path.win32.join(root.path, 'Cloudflare', 'cloudflared'),
      path.win32.join(root.path, 'orca', 'resources', 'bin'),
    );
  }
  const inspectedDirs: InspectedTrustedDirectory[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const inspected = inspectTrustedCliDirectory(dir, false);
    if (!inspected) continue;
    const key = inspected.path;
    if (seen.has(key)) continue;
    seen.add(key);
    inspectedDirs.push(inspected);
  }
  if (inspectedDirs.length === 0) return [];
  const uniqueComponents: string[] = [];
  const componentIndex = new Map<string, number>();
  for (const dir of inspectedDirs) {
    for (const component of dir.windowsComponents) {
      const key = component;
      if (componentIndex.has(key)) continue;
      componentIndex.set(key, uniqueComponents.length);
      uniqueComponents.push(component);
    }
  }
  const verdicts = check(uniqueComponents);
  if (verdicts === null) return [];
  const result: string[] = [];
  for (const dir of inspectedDirs) {
    const clean = dir.windowsComponents.every((component) => {
      const index = componentIndex.get(component);
      return index !== undefined && verdicts[index] === true;
    });
    if (clean) result.push(dir.path);
  }
  return result;
}

function trustedCliSearchDirs(env: NodeJS.ProcessEnv, check: ReparseCheck): string[] {
  if (process.platform === 'win32') return windowsEnvironmentPath(env, check);
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const dir of ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin']) {
    const validated = inspectTrustedCliDirectory(dir);
    if (!validated) continue;
    if (seen.has(validated.path)) continue;
    seen.add(validated.path);
    dirs.push(validated.path);
  }
  return dirs;
}

function orcaCliCandidatePaths(env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const localAppData = inspectWindowsRootRaw(env.LOCALAPPDATA);
    if (localAppData) {
      candidates.push(path.win32.join(localAppData.path, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
    }
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)'] as const) {
      const root = inspectWindowsRootRaw(env[key]);
      if (root) candidates.push(path.win32.join(root.path, 'orca', 'resources', 'bin', 'orca.exe'));
    }
  } else {
    candidates.push('/usr/local/bin/orca', '/usr/bin/orca');
    const home = env.HOME;
    if (typeof home === 'string' && home.startsWith('/') && !home.split('/').includes('..')) {
      candidates.push(path.posix.join(home, '.local', 'bin', 'orca'));
    }
  }
  return candidates;
}

function inspectOrcaCliCandidate(candidate: string, check: ReparseCheck):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'cli-missing' | 'cli-unsafe' } {
  if (process.platform === 'win32' && !/\.exe$/i.test(candidate)) return { ok: false, reason: 'cli-unsafe' };
  const inspected = inspectTrustedAbsolutePath(candidate, 'file', true, check);
  if (!inspected.ok) {
    return { ok: false, reason: inspected.reason === 'missing' ? 'cli-missing' : 'cli-unsafe' };
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(inspected.path, fs.constants.X_OK);
    } catch {
      return { ok: false, reason: 'cli-unsafe' };
    }
  }
  return { ok: true, path: inspected.path };
}

/**
 * Resolves the Orca CLI to a trusted installed executable path. There is no
 * PATH lookup and no environment executable override: only the per-user
 * Orca install (`%LOCALAPPDATA%\Programs\orca\resources\bin\orca.exe`) and
 * standard machine install locations are considered, and any symlink or
 * redirected candidate fails closed.
 */
export function resolveOrcaCliExecutable(
  env: NodeJS.ProcessEnv = process.env,
  check: ReparseCheck = probeWindowsReparsePoints,
): OrcaCliExecutableResolution {
  let unsafe = false;
  for (const candidate of orcaCliCandidatePaths(env)) {
    const inspected = inspectOrcaCliCandidate(candidate, check);
    if (inspected.ok) return inspected;
    if (inspected.reason === 'cli-unsafe') unsafe = true;
  }
  return { ok: false, reason: unsafe ? 'cli-unsafe' : 'cli-missing' };
}

/**
 * Builds the child process environment from an explicit minimal allowlist
 * (runtime basics, user profile/config paths, locale/timezone). Every PATH
 * entry is a validated absolute non-symlink/non-reparse directory; Windows
 * system variables are rebuilt from a validated drive-qualified system root
 * rather than copied from the inherited environment. See the startup-root
 * trust boundary comment on `validatedWindowsRoot`.
 */
export function sanitizedCliEnv(
  env: NodeJS.ProcessEnv = process.env,
  check: ReparseCheck = probeWindowsReparsePoints,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const isWindows = process.platform === 'win32';
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const normalized = isWindows ? key.toUpperCase() : key;
    if (normalized === 'PATH') continue;
    if (isWindows && WINDOWS_SYSTEM_ENV_KEYS.has(normalized)) continue;
    if (!CLI_CHILD_ENV_ALLOWLIST.has(normalized)) continue;
    result[key] = value;
  }
  if (isWindows) {
    const rawSystemRoot = typeof env.SystemRoot === 'string' && env.SystemRoot.length > 0
      ? env.SystemRoot
      : env.WINDIR;
    const systemRoot = validatedWindowsRoot(rawSystemRoot, check);
    if (systemRoot) {
      const system32 = path.win32.join(systemRoot, 'System32');
      result.SystemRoot = systemRoot;
      result.WINDIR = systemRoot;
      result.SystemDrive = systemRoot.slice(0, 2);
      result.ComSpec = path.win32.join(system32, 'cmd.exe');
      result.PATHEXT = '.COM;.EXE;.BAT;.CMD';
      result.OS = 'Windows_NT';
    }
  }
  result.PATH = trustedCliSearchDirs(env, check).join(path.delimiter);
  return result;
}

function resolveRunnerExecutable(file: string, check?: ReparseCheck):
  | { readonly ok: true; readonly file: string }
  | { readonly ok: false; readonly error: Error } {
  if (file !== 'orca') return { ok: true, file };
  const resolved = resolveOrcaCliExecutable(process.env, check);
  if (!resolved.ok) {
    const error = Object.assign(
      new Error('orca CLI executable is unavailable in a trusted installation location'),
      { code: 'ENOENT' },
    );
    return { ok: false, error };
  }
  return { ok: true, file: resolved.path };
}

/**
 * Runs `evaluate` until every path it asked about has an answer from `probe`,
 * then returns its result. Each pass repeats the file checks around the probe,
 * so the last word on links and types is taken right before the command
 * starts. Answers live for this one call only and are never kept for another
 * command. A failed probe, or paths that keep changing, answers "not clean".
 */
export async function withReparseAnswers<T>(
  evaluate: (check: ReparseCheck) => T,
  probe: (paths: readonly string[]) => Promise<boolean[] | null>,
): Promise<T> {
  const answers = new Map<string, boolean>();
  for (let round = 0; round < 4; round += 1) {
    const missing = new Set<string>();
    const result = evaluate((paths) => paths.map((entry) => {
      const known = answers.get(entry);
      if (known === undefined) missing.add(entry);
      return known ?? true;
    }));
    if (missing.size === 0) return result;
    const asked = [...missing];
    const verdicts = await probe(asked);
    const usable = verdicts !== null && verdicts.length === asked.length;
    asked.forEach((entry, index) => answers.set(entry, usable && verdicts[index] === true));
  }
  return evaluate(() => null);
}

type CliLaunch =
  | { readonly ok: true; readonly file: string; readonly env: NodeJS.ProcessEnv }
  | { readonly ok: false; readonly error: Error };

function cliLaunch(file: string, check?: ReparseCheck): CliLaunch {
  const resolved = resolveRunnerExecutable(file, check);
  return resolved.ok ? { ok: true, file: resolved.file, env: sanitizedCliEnv(process.env, check) } : resolved;
}

export interface CliRunOptions {
  /** Hard timeout per command. */
  timeoutMs?: number;
  /**
   * Start a long-running command without waiting for it to finish.
   * The returned `stop`/`waitExit` controls the process lifetime.
   */
  background?: boolean;
  /**
   * How long a background command must stay alive before it is considered
   * started when no `readyPattern` is given. Exposed for tests; adapters that
   * need a working door always pass `readyPattern`.
   */
  startupGraceMs?: number;
  /**
   * Background only: resolve once stdout/stderr matches this pattern, proving
   * the door is actually serving. The promise rejects when the child exits or
   * `startupTimeoutMs` elapses before the pattern appears, and the child is
   * killed so a half-started door never lingers.
   */
  readyPattern?: RegExp;
  /** Background only: maximum wait for `readyPattern` (defaults to `timeoutMs`). */
  startupTimeoutMs?: number;
}

export interface CliRunResult {
  stdout: string;
  stderr: string;
  /** Present only when `background: true`. */
  pid?: number;
  /**
   * Present only when `background: true`: `true` when readiness was confirmed
   * (the pattern matched, or the process survived the grace period when no
   * pattern was requested).
   */
  ready?: boolean;
  /** Stops a background command (present only when `background: true`). */
  stop?: () => void;
  /** Resolves once a background command has exited (immediately if it already did). */
  waitExit?: () => Promise<void>;
}

/** Every adapter accepts an injectable runner so tests never spawn processes. */
export type CliRunner = (file: string, args: string[], options?: CliRunOptions) => Promise<CliRunResult>;

export const CLI_TIMEOUT_MS = 10_000;
/** A background door must survive this long before it counts as started. */
export const BACKGROUND_STARTUP_GRACE_MS = 500;
const CLI_MAX_BUFFER = 4 * 1024 * 1024;
/**
 * Diagnostics returned to the caller stay small. Readiness scanning is *not*
 * bounded by this: every chunk is checked and only the matching window is
 * trimmed (see `BACKGROUND_MATCH_OVERLAP`), so a verbose startup can never hide
 * a late readiness line.
 */
const BACKGROUND_OUTPUT_CAPTURE_LIMIT = 4_000;
const BACKGROUND_STDERR_CAPTURE_LIMIT = 2_000;
/**
 * Characters kept between chunks so a readiness line split across two writes
 * still matches. Independent of the diagnostics caps above.
 */
const BACKGROUND_MATCH_OVERLAP = 2_048;

/** `RegExp.test` with `g`/`y` flags keeps state; always start from index 0. */
function matchesPattern(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(text);
}

/**
 * Every command is checked in full before it starts. On Windows the reparse
 * check needs PowerShell: one call covers the executable, the system root and
 * every search directory, and the server keeps answering while it runs.
 */
export const defaultCliRunner: CliRunner = async (file, args, options = {}) => {
  const launch = process.platform === 'win32'
    ? await withReparseAnswers((check) => cliLaunch(file, check), probeWindowsReparsePointsAsync)
    : cliLaunch(file);
  if (!launch.ok) throw launch.error;
  const executable = launch.file;
  const childEnv = launch.env;
  return new Promise<CliRunResult>((resolve, reject) => {
    if (options.background) {
      const child = execFile(executable, args, { env: childEnv, windowsHide: true, encoding: 'utf8' });
      const readyPattern = options.readyPattern;
      let stdoutText = '';
      let stderrText = '';
      // Rolling window used only for readiness matching. It is trimmed to the
      // overlap size, never dropped, so every incoming chunk is scanned for the
      // whole startup window even after the diagnostics caps are full.
      let matchWindow = '';
      let settled = false;
      const scanForReadiness = (text: string): void => {
        if (settled || !readyPattern) return;
        const window = matchWindow + text;
        if (matchesPattern(readyPattern, window)) {
          settleReady();
          return;
        }
        matchWindow = window.slice(-BACKGROUND_MATCH_OVERLAP);
      };
      const keepTail = (current: string, text: string, limit: number): string => {
        const next = current + text;
        return next.length > limit ? next.slice(next.length - limit) : next;
      };
      const captureStdout = (chunk: unknown): void => {
        const text = String(chunk);
        stdoutText = keepTail(stdoutText, text, BACKGROUND_OUTPUT_CAPTURE_LIMIT);
        scanForReadiness(text);
      };
      const captureStderr = (chunk: unknown): void => {
        const text = String(chunk);
        stderrText = keepTail(stderrText, text, BACKGROUND_STDERR_CAPTURE_LIMIT);
        scanForReadiness(text);
      };

      let exited = false;
      const exitWaiters: Array<() => void> = [];
      child.on('exit', () => {
        exited = true;
        for (const waiter of exitWaiters.splice(0)) waiter();
      });
      const waitExit = (): Promise<void> =>
        exited ? Promise.resolve() : new Promise<void>((done) => exitWaiters.push(done));

      const graceMs = Math.min(
        options.startupGraceMs ?? BACKGROUND_STARTUP_GRACE_MS,
        options.timeoutMs ?? CLI_TIMEOUT_MS,
      );
      const readyDeadlineMs = Math.max(graceMs, options.startupTimeoutMs ?? options.timeoutMs ?? CLI_TIMEOUT_MS);

      const cleanup = (): void => {
        clearTimeout(timer);
        child.stdout?.removeListener('data', captureStdout);
        child.stderr?.removeListener('data', captureStderr);
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
      };
      const settleReady = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        child.unref();
        resolve({ stdout: stdoutText, stderr: stderrText, pid: child.pid, ready: true, stop: () => child.kill(), waitExit });
      };
      const failWith = (message: string, extra: Record<string, unknown> = {}): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error(message), { stdout: stdoutText, stderr: stderrText, ready: false, ...extra }));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        if (readyPattern) {
          // No readiness signal in the window: a background "success" here
          // would be a lie, so kill the child and report the failure.
          try {
            child.kill();
          } catch {
            // The process may already be gone; the rejection below still stands.
          }
          failWith('คำสั่งพื้นหลังไม่รายงานว่าพร้อมใช้งานภายในเวลาที่กำหนด', { exitCode: null });
          return;
        }
        settleReady();
      }, readyPattern ? readyDeadlineMs : graceMs);
      // A door that dies before it is ready did not start: report it.
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(error, { stdout: stdoutText, stderr: stderrText, ready: false }));
      };
      const onExit = (code: number | null): void => {
        if (settled) return;
        failWith(
          readyPattern ? 'คำสั่งพื้นหลังจบการทำงานก่อนพร้อมใช้งาน' : 'คำสั่งพื้นหลังจบการทำงานทันทีหลังเริ่ม',
          { exitCode: code },
        );
      };
      child.stdout?.on('data', captureStdout);
      child.stderr?.on('data', captureStderr);
      child.on('error', onError);
      child.on('exit', onExit);
      return;
    }
    execFile(
      executable,
      args,
      {
        timeout: options.timeoutMs ?? CLI_TIMEOUT_MS,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: CLI_MAX_BUFFER,
        env: childEnv,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout: stdout ?? '', stderr: stderr ?? '' }));
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
};

/** Strict JSON parse of CLI stdout; returns `null` instead of throwing. */
export function parseCliJson(stdout: string): unknown {
  const text = stdout.replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface DiscoveredBot {
  id: string;
  name: string;
  agent: string;
  paused: boolean;
  specialty?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function rawBotEntries(payload: unknown): unknown[] {
  const root = asRecord(payload);
  const result = root ? asRecord(root.result) : null;
  return Array.isArray(payload)
    ? payload
    : Array.isArray(root?.bots)
      ? (root?.bots as unknown[])
      : Array.isArray(result?.bots)
        ? (result?.bots as unknown[])
        : [];
}

/**
 * Normalizes the payload of `orca bot list --json`.
 * The CLI wraps its result in `{ ok, result: { bots } }`; older/newer builds
 * may answer `{ bots: [...] }` or a bare array, so all three are accepted.
 */
export function parseBotList(payload: unknown): DiscoveredBot[] {
  const raw = rawBotEntries(payload);
  const bots: DiscoveredBot[] = [];
  for (const entry of raw) {
    const bot = asRecord(entry);
    const name = bot ? asString(bot.name).trim() : '';
    if (!bot || !name) continue;
    bots.push({
      id: asString(bot.id) || name.toLocaleLowerCase(),
      name,
      agent: asString(bot.agent),
      paused: bot.paused === true,
      ...(asString(bot.specialty) ? { specialty: asString(bot.specialty) } : {}),
    });
  }
  return bots;
}

const botListReads = new WeakMap<CliRunner, (fresh: boolean) => Promise<CliRunResult>>();

/**
 * A runner whose bot list is shared by every display read (`listBots`). Each
 * Orca command starts a process, and on Windows several at once only slow each
 * other down. Callers that ask at the same time share one command. With
 * `reuse`, an answer also serves for `freshMs`, and until `keepMs` it is
 * returned at once while a newer one is read. A failed read is never kept.
 *
 * The runner itself passes every command through, so `listBotsStrict` (the
 * relation check before a write) always asks Orca. An explicit refresh asks
 * Orca too, and its answer replaces the shared one.
 */
export function shareBotList(
  runner: CliRunner,
  reuse?: { freshMs: number; keepMs: number; now?: () => number },
): CliRunner {
  const shared: CliRunner = (file, args, options) => runner(file, args, options);
  const now = reuse?.now ?? Date.now;
  let last: { at: number; result: CliRunResult } | null = null;
  let running: Promise<CliRunResult> | null = null;
  const read = (): Promise<CliRunResult> => {
    const current = runBotList(runner);
    running = current;
    const settle = (value: typeof last): void => {
      // A read that a newer one has overtaken must not replace its answer.
      if (running !== current) return;
      running = null;
      last = value;
    };
    current.then((result) => settle({ at: now(), result }), () => settle(null));
    return current;
  };
  botListReads.set(shared, (fresh) => {
    if (fresh) return read();
    const age = reuse && last ? now() - last.at : Infinity;
    if (!reuse || !last || age < 0 || age >= reuse.keepMs) return running ?? read();
    if (age >= reuse.freshMs && !running) read().catch(() => undefined);
    return Promise.resolve(last.result);
  });
  return shared;
}

function runBotList(runner: CliRunner): Promise<CliRunResult> {
  return runner('orca', ['bot', 'list', '--json'], { timeoutMs: CLI_TIMEOUT_MS });
}

/** Runs `orca bot list --json` and returns the normalized bot list. `fresh` asks Orca even when an answer is shared. */
export async function listBots(runner: CliRunner = defaultCliRunner, fresh = false): Promise<DiscoveredBot[]> {
  const shared = botListReads.get(runner);
  const { stdout } = await (shared ? shared(fresh) : runBotList(runner));
  return parseBotList(parseCliJson(stdout));
}

export type BotDiscoveryErrorCode =
  | 'EMPTY_OUTPUT'
  | 'INVALID_JSON'
  | 'INVALID_ENVELOPE'
  | 'ENVELOPE_FAILED'
  | 'MISSING_BOTS'
  | 'INVALID_BOT_ENTRY';

export class BotDiscoveryError extends Error {
  readonly code: BotDiscoveryErrorCode;

  constructor(code: BotDiscoveryErrorCode, message: string) {
    super(message);
    this.name = 'BotDiscoveryError';
    this.code = code;
  }
}

function strictRawBotEntries(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) throw new BotDiscoveryError('INVALID_ENVELOPE', 'bot list response must be an object or array');
  if (root.ok === false) throw new BotDiscoveryError('ENVELOPE_FAILED', 'bot list reported failure');
  if (Object.prototype.hasOwnProperty.call(root, 'ok') && root.ok !== true) {
    throw new BotDiscoveryError('INVALID_ENVELOPE', 'bot list envelope ok field must be true');
  }
  const result = asRecord(root.result);
  if (result) {
    if (!Array.isArray(result.bots)) {
      throw new BotDiscoveryError('MISSING_BOTS', 'bot list result.bots must be an array');
    }
    return result.bots as unknown[];
  }
  if (Array.isArray(root.bots)) return root.bots as unknown[];
  throw new BotDiscoveryError('MISSING_BOTS', 'bot list response is missing the bots array');
}

/**
 * Strict parse for write-path discovery: malformed output, failure envelopes,
 * a missing/non-array bots field and unusable rows (that the permissive parser
 * would silently skip) throw instead of becoming an empty or partial list.
 */
export function parseBotListStrict(payload: unknown): DiscoveredBot[] {
  const raw = strictRawBotEntries(payload);
  for (const entry of raw) {
    const bot = asRecord(entry);
    if (!bot) {
      throw new BotDiscoveryError('INVALID_BOT_ENTRY', 'bot list entry must be an object');
    }
    if (typeof bot.id !== 'string' || !bot.id.trim()) {
      throw new BotDiscoveryError('INVALID_BOT_ENTRY', 'bot list entry id must be a non-empty string');
    }
    if (typeof bot.name !== 'string' || !bot.name.trim()) {
      throw new BotDiscoveryError('INVALID_BOT_ENTRY', 'bot list entry name must be a non-empty string');
    }
    if (typeof bot.agent !== 'string') {
      throw new BotDiscoveryError('INVALID_BOT_ENTRY', 'bot list entry agent must be a string');
    }
    if (bot.paused !== undefined && typeof bot.paused !== 'boolean') {
      throw new BotDiscoveryError('INVALID_BOT_ENTRY', 'bot list entry paused must be a boolean');
    }
    if (bot.specialty !== undefined && typeof bot.specialty !== 'string') {
      throw new BotDiscoveryError('INVALID_BOT_ENTRY', 'bot list entry specialty must be a string');
    }
  }
  return parseBotList(raw);
}

/** Strict write-path bot discovery; throws `BotDiscoveryError` on invalid output. */
export async function listBotsStrict(runner: CliRunner = defaultCliRunner): Promise<DiscoveredBot[]> {
  const { stdout } = await runner('orca', ['bot', 'list', '--json'], { timeoutMs: CLI_TIMEOUT_MS });
  const text = stdout.replace(/^\uFEFF/, '').trim();
  if (!text) throw new BotDiscoveryError('EMPTY_OUTPUT', 'bot list returned empty output');
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new BotDiscoveryError('INVALID_JSON', 'bot list returned invalid JSON');
  }
  return parseBotListStrict(payload);
}

/**
 * Explicit local-environment bot list arguments. Writes must use this list and
 * the actual ID returned by the CLI, never a name-derived fallback ID.
 */
export const LOCAL_BOT_LIST_ARGS = ['bot', 'list', '--environment', 'local', '--json'] as const;

/** Same shape as the bot-id pattern accepted by the rules target resolver. */
const LOCAL_BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export type LocalBotListUnresolvedReason =
  | 'invalid-entry'
  | 'missing-id'
  | 'invalid-id'
  | 'missing-name'
  | 'duplicate-id';

export interface LocalBotListUnresolved {
  /** The actual returned ID when one was present, otherwise null. */
  readonly id: string | null;
  /** The returned name, or an empty string when absent. */
  readonly name: string;
  readonly reason: LocalBotListUnresolvedReason;
}

export interface LocalBotListResult {
  /** Bots with an actual returned ID and a non-empty name, usable for writes. */
  readonly bots: DiscoveredBot[];
  /** Entries returned by the CLI that cannot be used for writes, with a reason. */
  readonly unresolved: LocalBotListUnresolved[];
}

/**
 * Strict parser for `orca bot list --environment local --json`. Unlike
 * `parseBotList`, an entry only belongs in `bots` when the CLI returned an
 * actual ID matching the safe ID pattern; name-derived fallback IDs are never
 * produced here. Every other entry is reported in `unresolved`.
 */
export function parseLocalBotList(payload: unknown): LocalBotListResult {
  const raw = rawBotEntries(payload);
  const parsedEntries: Array<
    | { readonly ok: true; readonly id: string; readonly name: string; readonly bot: Record<string, unknown>; readonly reason?: 'missing-name' }
    | { readonly ok: false; readonly unresolved: LocalBotListUnresolved }
  > = [];
  for (const entry of raw) {
    const bot = asRecord(entry);
    if (!bot) {
      parsedEntries.push({ ok: false, unresolved: { id: null, name: '', reason: 'invalid-entry' } });
      continue;
    }
    const idValue = typeof bot.id === 'string' ? bot.id : '';
    const nameValue = typeof bot.name === 'string' ? bot.name : '';
    if (!idValue) {
      parsedEntries.push({ ok: false, unresolved: { id: null, name: nameValue, reason: 'missing-id' } });
      continue;
    }
    if (!LOCAL_BOT_ID_PATTERN.test(idValue)) {
      parsedEntries.push({ ok: false, unresolved: { id: idValue, name: nameValue, reason: 'invalid-id' } });
      continue;
    }
    if (!nameValue.trim()) {
      // Keep the real ID in the usable list so target resolution can apply an
      // explicit owner binding; also expose the missing display/home name.
      parsedEntries.push({ ok: true, id: idValue, name: nameValue, bot, reason: 'missing-name' });
      continue;
    }
    parsedEntries.push({ ok: true, id: idValue, name: nameValue, bot });
  }
  const idCounts = new Map<string, number>();
  for (const entry of parsedEntries) {
    const id = entry.ok ? entry.id : entry.unresolved.id;
    if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  const bots: DiscoveredBot[] = [];
  const unresolved: LocalBotListUnresolved[] = [];
  for (const entry of parsedEntries) {
    if (!entry.ok) {
      unresolved.push(entry.unresolved);
      continue;
    }
    if ((idCounts.get(entry.id) ?? 0) > 1) {
      unresolved.push({ id: entry.id, name: entry.name, reason: 'duplicate-id' });
      if (entry.reason) unresolved.push({ id: entry.id, name: entry.name, reason: entry.reason });
      continue;
    }
    const bot = entry.bot;
    if (entry.reason) unresolved.push({ id: entry.id, name: entry.name, reason: entry.reason });
    const specialty = asString(bot.specialty);
    bots.push({
      id: entry.id,
      name: entry.name,
      agent: asString(bot.agent),
      paused: bot.paused === true,
      ...(specialty ? { specialty } : {}),
    });
  }
  return { bots, unresolved };
}

/**
 * Runs `orca bot list --environment local --json` and returns the strict local
 * list used for target resolution and writes.
 */
export async function listLocalBots(runner: CliRunner = defaultCliRunner): Promise<LocalBotListResult> {
  const { stdout } = await runner('orca', [...LOCAL_BOT_LIST_ARGS], { timeoutMs: CLI_TIMEOUT_MS });
  return parseLocalBotList(parseCliJson(stdout));
}

export interface CliQuotaWindow {
  usedPercent: number;
  resetsAt: number | null;
  windowMinutes: number;
}

export interface CliQuotaUnit {
  provider: string;
  pool: string | null;
  fiveHour: CliQuotaWindow | null;
  weekly: CliQuotaWindow | null;
  monthly: CliQuotaWindow | null;
  /** Raw CLI status/error are surfaced so `quota.ts` can mark unreadable units. */
  error: string | null;
  /** The reading came from a different account than the active/attempted one. */
  accountMismatch?: boolean;
}

function toNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toWindow(value: unknown): CliQuotaWindow | null {
  const record = asRecord(value);
  if (!record) return null;
  const usedPercent = toNumberOrNull(record.usedPercent);
  if (usedPercent === null) return null;
  const resetsAt = toNumberOrNull(record.resetsAt);
  const windowMinutes = toNumberOrNull(record.windowMinutes) ?? 0;
  return { usedPercent, resetsAt: resetsAt && resetsAt > 0 ? resetsAt : null, windowMinutes };
}

/** Maps a bucket's window length onto fiveHour/weekly/monthly. */
function bucketKind(windowMinutes: number): 'monthly' | 'weekly' | 'fiveHour' {
  if (windowMinutes >= 28 * 24 * 60) return 'monthly';
  if (windowMinutes >= 24 * 60) return 'weekly';
  return 'fiveHour';
}

export interface ParseAccountQuotaOptions {
  /** pool id -> CLI bucket group name (from `thresholds.antigravityPools`). */
  antigravityPools?: Record<string, string>;
}

/**
 * Compares the CLI's attempted/reading account IDs with the provider's active
 * account. Any explicit disagreement is real evidence that the quota numbers
 * belong to a different account (Grill Me 2.2) and must never feed a gate.
 * Missing IDs stay "unconfirmed" rather than becoming a mismatch.
 */
function cliAccountMismatch(
  entry: Record<string, unknown>,
  result: Record<string, unknown> | null,
  accountKey: string,
): boolean {
  const metadata = asRecord(entry.usageMetadata);
  const attempted = asRecord(metadata?.attemptedAccount);
  const reading = asRecord(metadata?.readingAccount);
  const active = asRecord(result?.[accountKey])?.activeAccountId;
  const attemptedId = asString(attempted?.accountId).trim();
  const readingId = asString(reading?.accountId).trim();
  const activeId = asString(active).trim();
  if (attemptedId && readingId && attemptedId !== readingId) return true;
  if (readingId && activeId && readingId !== activeId) return true;
  return false;
}

/**
 * Normalizes the `rateLimits` payload of `orca account list --json`.
 * Only the four providers the console supports are returned; account e-mails
 * and every other identity field are ignored on purpose.
 */
export function parseAccountQuota(payload: unknown, options: ParseAccountQuotaOptions = {}): CliQuotaUnit[] {
  const root = asRecord(payload);
  const result = asRecord(root?.result);
  const rateLimits = asRecord(result?.rateLimits);
  if (!rateLimits) return [];
  const units: CliQuotaUnit[] = [];
  const simple: Array<[string, string, string]> = [
    ['claude', 'claude', 'claude'],
    ['codex', 'codex', 'codex'],
    ['opencodeGo', 'opencodeGo', 'opencode'],
  ];
  for (const [key, provider, accountKey] of simple) {
    const entry = asRecord(rateLimits[key]);
    if (!entry) continue;
    const errorText =
      asString(entry.error) || (asString(entry.status) && asString(entry.status) !== 'ok' ? asString(entry.status) : '');
    units.push({
      provider,
      pool: null,
      fiveHour: toWindow(entry.session),
      weekly: toWindow(entry.weekly),
      monthly: toWindow(entry.monthly),
      error: errorText || null,
      accountMismatch: cliAccountMismatch(entry, result, accountKey),
    });
  }
  const antigravity = asRecord(rateLimits.antigravity);
  if (antigravity) {
    const pools = options.antigravityPools ?? {};
    const buckets = Array.isArray(antigravity.buckets) ? antigravity.buckets : [];
    const errorText =
      asString(antigravity.error) || (asString(antigravity.status) && asString(antigravity.status) !== 'ok' ? asString(antigravity.status) : '');
    for (const [pool, groupName] of Object.entries(pools)) {
      let fiveHour: CliQuotaWindow | null = null;
      let weekly: CliQuotaWindow | null = null;
      let monthly: CliQuotaWindow | null = null;
      for (const rawBucket of buckets) {
        const bucket = asRecord(rawBucket);
        if (!bucket || asString(bucket.group) !== groupName) continue;
        const window = toWindow(bucket);
        if (!window) continue;
        const kind = bucketKind(window.windowMinutes);
        if (kind === 'monthly') monthly = monthly ?? window;
        else if (kind === 'weekly') weekly = weekly ?? window;
        else fiveHour = fiveHour ?? window;
      }
      units.push({ provider: 'antigravity', pool, fiveHour, weekly, monthly, error: errorText || null });
    }
  }
  return units;
}

/** Runs `orca account list --json` and returns normalized quota units. */
export async function listAccountQuota(
  runner: CliRunner = defaultCliRunner,
  options: ParseAccountQuotaOptions = {},
): Promise<CliQuotaUnit[]> {
  const { stdout } = await runner('orca', ['account', 'list', '--json'], { timeoutMs: CLI_TIMEOUT_MS });
  return parseAccountQuota(parseCliJson(stdout), options);
}

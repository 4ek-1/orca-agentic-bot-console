// Git-backed proof for the scaffold backup-directory ignore rule.
//
// The scaffold core deliberately stays free of filesystem and Git code: it only
// consumes the trusted verifier contract below. This module is the concrete
// verifier a future wiring layer must inject. It never inspects the live
// project; it writes the exact `.gitignore` text into a fresh temporary
// repository and asks that isolated Git for the winning ignore rule.
//
// Fail closed. Git availability, configuration, output shape, unsupported
// input, a non-canonical winning rule, any override that changes the proof and
// a temporary-repository cleanup failure all return an error instead of
// claiming protection.
//
// Configuration isolation is allowlist-based. The child Git process receives
// only the operating-system variables it needs to execute plus the explicit
// variables below; nothing else is inherited. In particular every inherited
// `GIT_*` variable (configuration counts, numbered key/value pairs,
// `GIT_CONFIG_PARAMETERS`, `GIT_DIR`, alternate object directories, system or
// global config paths, ...) and `HOME`/`XDG_CONFIG_HOME` is discarded before
// Git runs.

import { execFile } from 'node:child_process';
import { lstat, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  SCAFFOLD_BACKUP_DIRECTORY,
  SCAFFOLD_BACKUP_IGNORE_RULE,
  type ScaffoldIgnoreVerification,
  type ScaffoldIgnoreVerificationRequest,
  type ScaffoldIgnoreVerifier,
} from './oabc-scaffold-apply';

const execFileAsync = promisify(execFile);

export const GIT_SCAFFOLD_IGNORE_VERIFIER = 'git-check-ignore-v1';
const MAX_GITIGNORE_BYTES = 256 * 1024;
const MAX_OVERRIDE_COUNT = 64;
const MAX_OVERRIDE_BYTES = 16 * 1024;
const GIT_TIMEOUT_MS = 10_000;

/**
 * Host variables the isolated Git process may inherit. These are required to
 * start a process and nothing here changes Git configuration, repository
 * discovery or ignore matching.
 */
const ALLOWED_HOST_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SYSTEMDRIVE',
  'TEMP',
  'TMP',
  'TMPDIR',
]);

/** Every Git variable the verifier sets itself. Nothing else may survive. */
const VERIFIER_GIT_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_ATTR_NOSYSTEM',
  'GIT_OPTIONAL_LOCKS',
  'GIT_TERMINAL_PROMPT',
  'GIT_TEMPLATE_DIR',
]);

export interface GitScaffoldIgnoreVerifierOptions {
  /** Trusted Git executable, for hosts whose PATH does not expose `git`. */
  readonly gitPath?: string;
  readonly timeoutMs?: number;
  /** Test seam: replaces process execution. Never set it from production code. */
  readonly runGit?: GitScaffoldRunner;
  /** Test seam: replaces temporary-repository removal. Never set it in production. */
  readonly removeTemporaryRoot?: (root: string) => Promise<void>;
  /** Test seam: creates the temporary repository; tests register it for cleanup. */
  readonly createTemporaryRoot?: () => Promise<string>;
}

/** A fully isolated Git invocation. The runner cannot add its own environment. */
export interface GitScaffoldRunnerCommand {
  readonly args: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

export type GitScaffoldRunner = (
  command: GitScaffoldRunnerCommand,
) => Promise<{ readonly stdout: string }>;

interface GitRule {
  readonly source: string;
  readonly line: number;
  readonly pattern: string;
}

type IgnoreFailureReason = Extract<ScaffoldIgnoreVerification, { ok: false }>['reason'];

interface ProofContext {
  readonly repository: string;
  readonly gitignorePath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly run: GitScaffoldRunner;
  readonly timeoutMs: number;
}

function failure(reason: IgnoreFailureReason, message: string): ScaffoldIgnoreVerification {
  return { ok: false, reason, message };
}

function errorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : null;
}

function canonicalRuleLines(text: string): Set<number> {
  const lines = text.split(/\r?\n/);
  const matches = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\s+$/, '');
    if (line === SCAFFOLD_BACKUP_IGNORE_RULE) matches.add(index + 1);
  }
  return matches;
}

/**
 * Parses one `git check-ignore -v` record. More than one record is ambiguous
 * for a single candidate path and fails closed rather than guessing.
 */
function parseRule(stdout: string): { readonly ok: true; readonly rule: GitRule } | { readonly ok: false; readonly message: string } {
  const lines = stdout.split(/\r?\n/).filter((entry) => entry.length > 0);
  if (lines.length === 0) return { ok: false, message: 'Git returned no ignore rule' };
  if (lines.length > 1) return { ok: false, message: 'Git returned an ambiguous ignore proof' };
  const line = lines[0];
  const tab = line.lastIndexOf('\t');
  if (tab < 0) return { ok: false, message: 'Git returned an unrecognized ignore proof' };
  const meta = line.slice(0, tab);
  const sourceEnd = meta.indexOf(':');
  if (sourceEnd <= 0) return { ok: false, message: 'Git returned an unrecognized ignore proof' };
  const source = meta.slice(0, sourceEnd);
  const rest = meta.slice(sourceEnd + 1);
  const lineEnd = rest.indexOf(':');
  if (lineEnd <= 0) return { ok: false, message: 'Git returned an unrecognized ignore proof' };
  const lineNumberText = rest.slice(0, lineEnd);
  if (!/^[1-9][0-9]*$/.test(lineNumberText)) {
    return { ok: false, message: 'Git returned an unrecognized ignore proof' };
  }
  const lineNumber = Number(lineNumberText);
  if (!Number.isSafeInteger(lineNumber)) {
    return { ok: false, message: 'Git returned an unrecognized ignore proof' };
  }
  const pattern = rest.slice(lineEnd + 1);
  if (pattern.length === 0) return { ok: false, message: 'Git returned an unrecognized ignore proof' };
  return { ok: true, rule: { source, line: lineNumber, pattern } };
}

/**
 * Builds the environment for the isolated Git process from scratch. Only
 * allowlisted operating-system variables are copied; then the private
 * configuration, home and template values are set explicitly.
 */
function isolatedEnvironment(root: string, emptyConfig: string, templateDir: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (!ALLOWED_HOST_ENVIRONMENT_KEYS.has(key.toUpperCase())) continue;
    environment[key] = value;
  }
  // Defense in depth: this loop can only remove leftovers, never inherit new
  // Git configuration. It keeps the invariant visible if the allowlist changes.
  for (const key of Object.keys(environment)) {
    if (key.toUpperCase().startsWith('GIT_') && !VERIFIER_GIT_ENVIRONMENT_KEYS.has(key.toUpperCase())) {
      delete environment[key];
    }
  }
  environment.HOME = root;
  environment.XDG_CONFIG_HOME = root;
  environment.GIT_CONFIG_NOSYSTEM = '1';
  environment.GIT_CONFIG_SYSTEM = emptyConfig;
  environment.GIT_CONFIG_GLOBAL = emptyConfig;
  environment.GIT_ATTR_NOSYSTEM = '1';
  environment.GIT_OPTIONAL_LOCKS = '0';
  environment.GIT_TERMINAL_PROMPT = '0';
  environment.GIT_TEMPLATE_DIR = templateDir;
  return environment;
}

async function checkIgnore(
  context: ProofContext,
): Promise<{ ok: true; rule: GitRule } | { ok: false; ignored: boolean; message: string }> {
  try {
    const { stdout } = await context.run({
      args: [
        '-C', context.repository,
        '-c', 'core.ignoreCase=false',
        '-c', 'core.excludesFile=',
        'check-ignore',
        '-v',
        '--no-index',
        '--',
        `${SCAFFOLD_BACKUP_DIRECTORY}/`,
      ],
      environment: context.environment,
      timeoutMs: context.timeoutMs,
    });
    const parsed = parseRule(stdout);
    if (!parsed.ok) return { ok: false, ignored: true, message: parsed.message };
    return { ok: true, rule: parsed.rule };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 1) return { ok: false, ignored: false, message: 'Git does not ignore backups/' };
    return { ok: false, ignored: true, message: 'Git ignore verification is unavailable' };
  }
}

/**
 * Runs the proof inside an already-created private repository. The caller owns
 * cleanup, so this function never reports success that outlives the temp root.
 */
async function proveInRepository(
  input: ScaffoldIgnoreVerificationRequest,
  projectRuleLines: ReadonlySet<number>,
  context: ProofContext,
): Promise<ScaffoldIgnoreVerification> {
  await context.run({
    args: ['-C', context.repository, 'init', '-q'],
    environment: context.environment,
    timeoutMs: context.timeoutMs,
  });
  await writeFile(context.gitignorePath, input.gitignoreText, 'utf8');
  const project = await checkIgnore(context);
  if (!project.ok) {
    return failure(project.ignored ? 'unsupported' : 'not-effective', project.message);
  }
  if (project.rule.source !== '.gitignore' ||
      !projectRuleLines.has(project.rule.line) ||
      project.rule.pattern !== SCAFFOLD_BACKUP_IGNORE_RULE) {
    return failure('unsupported', 'project .gitignore rule is not the proven winning rule');
  }
  if (input.overrides.length > 0) {
    await writeFile(
      context.gitignorePath,
      `${input.gitignoreText}\n${input.overrides.join('\n')}\n`,
      'utf8',
    );
    const combined = await checkIgnore(context);
    if (!combined.ok) {
      return failure(combined.ignored ? 'unsupported' : 'overridden', combined.message);
    }
    if (combined.rule.source !== '.gitignore' ||
        !projectRuleLines.has(combined.rule.line) ||
        combined.rule.pattern !== SCAFFOLD_BACKUP_IGNORE_RULE) {
      return failure('overridden', 'trusted ignore overrides change the backup ignore proof');
    }
  }
  return { ok: true, matchingRule: SCAFFOLD_BACKUP_IGNORE_RULE, verifier: GIT_SCAFFOLD_IGNORE_VERIFIER };
}

/**
 * Cleanup failure can never be turned into a successful proof. When the proof
 * had already failed, its reason and message are preserved in `original`.
 */
function cleanupFailure(original: ScaffoldIgnoreVerification, error: unknown): ScaffoldIgnoreVerification {
  const code = errorCode(error);
  const message = code === null
    ? 'temporary Git repository cleanup failed'
    : `temporary Git repository cleanup failed (${code})`;
  return cleanupMessage(original, message);
}

function cleanupMessage(original: ScaffoldIgnoreVerification, message: string): ScaffoldIgnoreVerification {
  if (original.ok) return failure('cleanup-failed', message);
  return {
    ok: false,
    reason: 'cleanup-failed',
    message,
    original: { reason: original.reason, message: original.message },
  };
}

/** Cleanup is only accepted when the private root is observably gone. */
async function confirmRemoved(root: string): Promise<string | null> {
  try {
    await lstat(root);
    return 'temporary Git repository still exists after cleanup';
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    return 'temporary Git repository removal could not be confirmed';
  }
}

function validateRequest(
  input: ScaffoldIgnoreVerificationRequest,
): { readonly ok: true; readonly projectRuleLines: Set<number> } | { readonly ok: false; readonly failure: ScaffoldIgnoreVerification } {
  if (!input || typeof input.gitignoreText !== 'string') {
    return { ok: false, failure: failure('unsupported', 'ignore proof input is missing') };
  }
  if (input.directory !== SCAFFOLD_BACKUP_DIRECTORY ||
      input.requiredRule !== SCAFFOLD_BACKUP_IGNORE_RULE) {
    return { ok: false, failure: failure('unsupported', 'ignore proof targets an unsupported rule') };
  }
  if (Buffer.byteLength(input.gitignoreText, 'utf8') > MAX_GITIGNORE_BYTES) {
    return { ok: false, failure: failure('unsupported', 'project .gitignore is too large to prove') };
  }
  if (input.gitignoreText.includes('\0')) {
    return { ok: false, failure: failure('unsupported', '.gitignore contains unsupported bytes') };
  }
  const overrides = input.overrides;
  if (!Array.isArray(overrides) || overrides.length > MAX_OVERRIDE_COUNT) {
    return { ok: false, failure: failure('unsupported', 'trusted ignore overrides are invalid') };
  }
  let overrideBytes = 0;
  for (const override of overrides) {
    if (typeof override !== 'string' || override.includes('\0') || /[\r\n]/.test(override)) {
      return { ok: false, failure: failure('unsupported', 'trusted ignore override syntax is unsupported') };
    }
    overrideBytes += Buffer.byteLength(override, 'utf8');
  }
  if (overrideBytes > MAX_OVERRIDE_BYTES) {
    return { ok: false, failure: failure('unsupported', 'trusted ignore overrides are too large to prove') };
  }
  const projectRuleLines = canonicalRuleLines(input.gitignoreText);
  if (projectRuleLines.size === 0) {
    return { ok: false, failure: failure('missing-required-rule', 'project .gitignore does not contain /backups/') };
  }
  return { ok: true, projectRuleLines };
}

/**
 * Verifies that the project's own `.gitignore` proves `/backups/` ignored under
 * case-sensitive, anchored Git semantics, and that trusted overrides cannot add
 * or cancel that proof. Every check runs in a private temporary repository with
 * an allowlisted environment; the repository is always removed before the
 * promise settles, and a removal failure is reported as a typed failure.
 */
export function createGitScaffoldIgnoreVerifier(
  options: GitScaffoldIgnoreVerifierOptions = {},
): ScaffoldIgnoreVerifier {
  const gitPath = options.gitPath ?? 'git';
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const run: GitScaffoldRunner = options.runGit ?? (async (command) => {
    const { stdout } = await execFileAsync(gitPath, [...command.args], {
      env: command.environment,
      timeout: command.timeoutMs,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    return { stdout };
  });
  const removeTemporaryRoot = options.removeTemporaryRoot ?? (async (root: string) => {
    await rm(root, { recursive: true, force: true });
  });

  return {
    id: GIT_SCAFFOLD_IGNORE_VERIFIER,
    async prove(input: ScaffoldIgnoreVerificationRequest): Promise<ScaffoldIgnoreVerification> {
      const validated = validateRequest(input);
      if (!validated.ok) return validated.failure;

      let root: string | null = null;
      let result: ScaffoldIgnoreVerification;
      try {
        root = options.createTemporaryRoot
          ? await options.createTemporaryRoot()
          : await mkdtemp(path.join(os.tmpdir(), 'orca-scaffold-ignore-'));
        const templateDir = path.join(root, 'template');
        const repository = path.join(root, 'repo');
        const emptyConfig = path.join(root, 'empty-gitconfig');
        await mkdir(templateDir);
        await mkdir(repository);
        await writeFile(emptyConfig, '', 'utf8');
        result = await proveInRepository(input, validated.projectRuleLines, {
          repository,
          gitignorePath: path.join(repository, '.gitignore'),
          environment: isolatedEnvironment(root, emptyConfig, templateDir),
          run,
          timeoutMs,
        });
      } catch {
        result = failure('unsupported', 'Git ignore verification is unavailable');
      }

      if (root !== null) {
        let cleanupError: unknown = null;
        try {
          await removeTemporaryRoot(root);
        } catch (error) {
          cleanupError = error;
        }
        if (cleanupError !== null) return cleanupFailure(result, cleanupError);
        const leftover = await confirmRemoved(root);
        if (leftover !== null) return cleanupMessage(result, leftover);
      }
      return result;
    },
  };
}

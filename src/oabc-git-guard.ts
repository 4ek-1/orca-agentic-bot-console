// OABC P1 structured Git-operation guard.
//
// The guard accepts a *structured* operation (tool + operation + cwd/root +
// pathspecs + flags) and never a shell command string. It exists specifically
// to protect OABC backup roots from `git clean -x` / `git clean -X` (and
// combined forms such as `-fdx`) when the resolved clean scope overlaps a
// default or configured backup root.
//
// Scope is resolved before any classification:
//   - cwd must be an existing local directory with exact on-disk spelling
//   - the worktree root must be explicitly resolvable (provided or found by
//     walking up to a directory that contains `.git`) and must contain cwd
//   - every pathspec must be a literal relative path that resolves to an
//     existing, contained, non-link path under the root
//   - every backup root must be a valid local absolute path; an empty or
//     unresolvable backup-root list fails closed
//
// Managed cleanup must additionally pass an explicit allowlist (operation and
// flags). The default managed policy cannot remove ignored files at all (`-x`
// and `-X` are not allowlisted), which is stricter than the overlap rule.
//
// This guard covers only processes the OABC broker/launcher spawns. Git run
// directly from a terminal, an IDE or another process is outside its control
// and remains under the repository's general Cleanup / Git rule.
//
// Nothing here is wired into routes, the broker or any live action.

import fs from 'node:fs';
import path from 'node:path';
import {
  checkContainedPath,
  inspectLocalPathSpelling,
  isLexicallyContained,
  lexicalPathsOverlap,
  resolveLocalRoot,
  type PathGuardFailure,
  type PathGuardReason,
} from './oabc-path-guard';

export const GIT_GUARD_MAX_PATHSPECS = 32;
export const GIT_GUARD_MAX_FLAGS = 16;

const SHELL_META_PATTERN = /[;&|<>`$(){}!\n\r\t"']/;
const GLOB_META_PATTERN = /[*?[\]]/;
const SHORT_CLEAN_FLAGS = new Set(['f', 'd', 'n', 'x', 'X']);
const LONG_CLEAN_FLAGS = new Set(['--force', '--dry-run']);

export type GitGuardReason =
  | 'invalid-request'
  | 'raw-command'
  | 'unsupported-operation'
  | 'unsupported-flag'
  | 'operation-not-allowlisted'
  | 'flag-not-allowlisted'
  | 'cwd-unresolved'
  | 'root-unresolved'
  | 'root-not-git-worktree'
  | 'cwd-not-in-root'
  | 'pathspec-unresolved'
  | 'pathspec-escapes-root'
  | 'unsafe-path'
  | 'backup-roots-unresolved'
  | 'protected-scope-overlap';

export interface GitGuardFailure {
  ok: false;
  reason: GitGuardReason;
  /** Optional sanitized detail: only path-guard reason codes, never paths. */
  detail: string | null;
  message: string;
}

export interface GitGuardExecution {
  /** Executable to spawn. Always the literal `git` that was validated. */
  file: 'git';
  /** Exact argument vector to pass: `clean` + flags + `--` + validated pathspecs. */
  args: readonly string[];
  /** Exact working directory to spawn in (the validated cwd). */
  cwd: string;
}

export interface GitGuardSuccess {
  ok: true;
  operation: 'clean';
  cwd: string;
  root: string;
  /** Resolved clean scope: the worktree root, or each pathspec resolved against `cwd`. */
  scope: readonly string[];
  /** Normalised pathspecs that were validated, resolved against `cwd`. */
  pathspecs: readonly string[];
  /** Normalised flags (`-fdx` becomes `-f -d -x`). */
  flags: readonly string[];
  dryRun: boolean;
  ignoredCleanup: boolean;
  /** Exact executable/arguments/cwd a guarded executor must use. */
  execution: GitGuardExecution;
}

export type GitGuardResult = GitGuardSuccess | GitGuardFailure;

export interface GitOperationRequest {
  tool: 'git';
  operation: string;
  cwd: string;
  root?: string;
  pathspecs?: readonly string[];
  flags?: readonly string[];
}

export interface ManagedCleanupPolicy {
  /** Operations the managed cleanup entrypoint may run. */
  operations: readonly string[];
  /** Flags the managed cleanup entrypoint may pass (long form preferred). */
  flags: readonly string[];
}

/**
 * Default managed cleanup policy: `clean` with force/dry-run only. `-x` and
 * `-X` are deliberately excluded, so managed cleanup can never remove ignored
 * files (including backups) even outside a protected scope.
 */
export const DEFAULT_MANAGED_CLEANUP_POLICY: ManagedCleanupPolicy = Object.freeze({
  operations: Object.freeze(['clean']),
  flags: Object.freeze(['-f', '-d', '-n', '--force', '--dry-run']),
});

export interface GitGuardOptions {
  /** Default or configured backup roots. Must be non-empty; missing list fails closed. */
  backupRoots: readonly string[];
  /** When provided, the request must also pass this managed cleanup allowlist. */
  managedPolicy?: ManagedCleanupPolicy;
}

export class GitGuardError extends Error {
  readonly reason: GitGuardReason;
  readonly detail: string | null;

  constructor(reason: GitGuardReason, message: string, detail: string | null = null) {
    super(message);
    this.name = 'GitGuardError';
    this.reason = reason;
    this.detail = detail;
  }
}

function fail(reason: GitGuardReason, message: string, detail: string | null = null): GitGuardFailure {
  return { ok: false, reason, detail, message };
}

const REQUEST_KEYS = new Set(['tool', 'operation', 'cwd', 'root', 'pathspecs', 'flags']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasUnsafeCommandText(value: string): boolean {
  return SHELL_META_PATTERN.test(value) || value.includes('\0') || /[\u0000-\u001f\u007f]/.test(value);
}

interface ParsedFlags {
  normalized: string[];
  ignoredCleanup: boolean;
  dryRun: boolean;
  force: boolean;
}

function parseCleanFlags(input: unknown): { ok: true; value: ParsedFlags } | GitGuardFailure {
  if (input !== undefined && !Array.isArray(input)) return fail('invalid-request', 'flags must be an array');
  const raw = (input ?? []) as readonly unknown[];
  if (raw.length > GIT_GUARD_MAX_FLAGS) return fail('invalid-request', 'too many flags');
  const normalized: string[] = [];
  let ignoredCleanup = false;
  let dryRun = false;
  let force = false;

  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0) return fail('invalid-request', 'flags must be non-empty strings');
    if (entry.includes(' ') || hasUnsafeCommandText(entry)) return fail('raw-command', 'raw command text is not accepted');
    if (entry.startsWith('--')) {
      if (!LONG_CLEAN_FLAGS.has(entry)) return fail('unsupported-flag', 'unsupported flag');
      if (entry === '--dry-run') dryRun = true;
      if (entry === '--force') force = true;
      normalized.push(entry);
      continue;
    }
    if (!entry.startsWith('-') || entry.length < 2) return fail('unsupported-flag', 'unsupported flag');
    for (const character of entry.slice(1)) {
      if (!SHORT_CLEAN_FLAGS.has(character)) return fail('unsupported-flag', 'unsupported flag');
      if (character === 'x' || character === 'X') ignoredCleanup = true;
      if (character === 'n') dryRun = true;
      if (character === 'f') force = true;
      const flag = `-${character}`;
      if (!normalized.includes(flag)) normalized.push(flag);
    }
  }

  return { ok: true, value: { normalized, ignoredCleanup, dryRun, force } };
}

function checkExactRoot(specced: string, mustExist: boolean): { ok: true; realPath: string; exists: boolean } | GitGuardFailure {
  const root = resolveLocalRoot(specced, { mustExist });
  if (!root.ok) {
    return fail(root.reason === 'link' ? 'unsafe-path' : 'root-unresolved', 'worktree root could not be resolved', root.reason);
  }
  if (root.exists) {
    const exact = inspectLocalPathSpelling(root.realPath);
    if (!exact.ok) return fail('root-unresolved', 'worktree root could not be resolved', exact.reason);
    const expectedBase = path.basename(exact.value.absolutePath);
    if (path.basename(root.realPath) !== expectedBase) {
      return fail('root-unresolved', 'worktree root leaf spelling is an alias', 'alias-collision');
    }
  }
  return { ok: true, realPath: root.realPath, exists: root.exists };
}

function findWorktreeRoot(cwd: string): { ok: true; root: string } | GitGuardFailure {
  let current = cwd;
  for (let depth = 0; depth < 64; depth += 1) {
    const dotGit = path.join(current, '.git');
    let stats: fs.Stats | undefined;
    try {
      stats = fs.lstatSync(dotGit);
    } catch {
      stats = undefined;
    }
    if (stats) {
      if (stats.isSymbolicLink()) return fail('unsafe-path', 'worktree .git entry must not be a link', 'link');
      if (stats.isDirectory() || stats.isFile()) return { ok: true, root: current };
      return fail('root-not-git-worktree', 'worktree root could not be resolved');
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fail('root-not-git-worktree', 'no git worktree root found for cwd');
}

function checkPathspec(
  cwd: string,
  root: string,
  spec: unknown,
): { ok: true; absolutePath: string; gitPathspec: string } | GitGuardFailure {
  if (typeof spec !== 'string' || !spec) return fail('pathspec-unresolved', 'pathspec must be a non-empty string');
  if (spec.includes('\0') || /[\u0000-\u001f\u007f]/.test(spec)) return fail('pathspec-unresolved', 'pathspec is invalid');
  if (SHELL_META_PATTERN.test(spec)) return fail('raw-command', 'raw command text is not accepted in pathspecs');
  if (GLOB_META_PATTERN.test(spec)) return fail('pathspec-unresolved', 'glob pathspecs are not supported', 'glob');
  if (spec.includes(':')) return fail('pathspec-unresolved', 'pathspec must be a literal relative path', 'ads-stream');
  const normalizedSeparators = process.platform === 'win32' ? spec.replace(/\//g, '\\') : spec;
  if (path.isAbsolute(normalizedSeparators) || /^[A-Za-z]:/.test(normalizedSeparators)) {
    return fail('pathspec-unresolved', 'pathspec must be relative');
  }
  if (normalizedSeparators === '..' || normalizedSeparators.startsWith(`..${path.sep}`)
    || normalizedSeparators.includes(`${path.sep}..${path.sep}`) || normalizedSeparators.endsWith(`${path.sep}..`)) {
    return fail('pathspec-escapes-root', 'pathspec escapes the worktree root', 'traversal');
  }
  if (normalizedSeparators === '.') return fail('pathspec-unresolved', 'pathspec must name a concrete path', 'aliased-spelling');

  // Git interprets an ordinary relative pathspec against the process cwd, not
  // the worktree root. Resolve exactly the same way the executor will.
  const absolutePath = path.resolve(cwd, normalizedSeparators);
  if (!isLexicallyContained(root, absolutePath)) {
    return fail('pathspec-escapes-root', 'pathspec escapes the worktree root');
  }
  const guarded = checkContainedPath(absolutePath, { approvedRoots: [root], allowMissingLeaf: false });
  if (!guarded.ok) {
    const reason = guarded.reason;
    if (reason === 'outside-approved-root' || reason === 'protected-scope-overlap') {
      return fail('pathspec-escapes-root', 'pathspec escapes the worktree root', reason);
    }
    return fail(
      reason === 'link' || reason === 'reparse-point' || reason === 'hardlink' || reason === 'alias-collision'
        ? 'unsafe-path'
        : 'pathspec-unresolved',
      'pathspec could not be resolved safely',
      reason,
    );
  }
  return { ok: true, absolutePath: guarded.realPath, gitPathspec: normalizedSeparators };
}

interface ResolvedBackupRoot {
  realPath: string;
}

function resolveBackupRoots(backupRoots: unknown): { ok: true; roots: ResolvedBackupRoot[] } | GitGuardFailure {
  if (!Array.isArray(backupRoots) || backupRoots.length === 0) {
    return fail('backup-roots-unresolved', 'backup roots are not configured');
  }
  const roots: ResolvedBackupRoot[] = [];
  const seen = new Set<string>();
  for (const candidate of backupRoots) {
    // Backup roots may not exist yet, but their spelling and existing ancestors
    // must be safe; a root hidden behind a link/reparse point is unresolved.
    const root = resolveLocalRoot(candidate, { rejectLinkInAncestors: true });
    if (!root.ok) return fail('backup-roots-unresolved', 'a backup root could not be resolved safely', root.reason);
    const key = process.platform === 'win32' ? root.realPath.toLowerCase() : root.realPath;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push({ realPath: root.realPath });
    }
  }
  return { ok: true, roots };
}

/**
 * Validates a structured Git request and classifies its destructive scope.
 * Never includes filesystem paths in failure messages.
 */
export function evaluateGitOperation(request: unknown, options: GitGuardOptions): GitGuardResult {
  if (!isPlainObject(request)) return fail('invalid-request', 'request must be a structured object');
  for (const key of Object.keys(request)) {
    if (!REQUEST_KEYS.has(key)) {
      return fail('invalid-request', 'unknown request field; raw commands are not accepted');
    }
  }
  if (request.tool !== 'git') return fail('invalid-request', 'tool must be "git"');
  if (typeof request.operation !== 'string' || !request.operation) {
    return fail('invalid-request', 'operation must be a non-empty string');
  }
  if (hasUnsafeCommandText(request.operation) || /\s/.test(request.operation)) {
    return fail('raw-command', 'raw command text is not accepted');
  }
  if (request.operation !== 'clean') return fail('unsupported-operation', 'unsupported managed git operation');
  if (typeof request.cwd !== 'string') return fail('invalid-request', 'cwd must be a string');

  // Managed cleanup allowlist is checked before touching the filesystem.
  if (options?.managedPolicy) {
    const policy = options.managedPolicy;
    if (!Array.isArray(policy.operations) || !Array.isArray(policy.flags)) {
      return fail('invalid-request', 'managed cleanup policy is invalid');
    }
    if (!policy.operations.includes(request.operation)) {
      return fail('operation-not-allowlisted', 'operation is not allowlisted for managed cleanup');
    }
  }

  const parsedFlags = parseCleanFlags(request.flags);
  if (!parsedFlags.ok) return parsedFlags;
  const flags = parsedFlags.value;

  if (options?.managedPolicy) {
    const allowed = new Set(options.managedPolicy.flags);
    for (const flag of flags.normalized) {
      if (!allowed.has(flag)) return fail('flag-not-allowlisted', 'flag is not allowlisted for managed cleanup');
    }
  }

  const cwdSpelling = inspectLocalPathSpelling(request.cwd);
  if (!cwdSpelling.ok) return fail('cwd-unresolved', 'cwd could not be resolved', cwdSpelling.reason);
  const cwdRoot = resolveLocalRoot(request.cwd, { mustExist: true });
  if (!cwdRoot.ok || !cwdRoot.isDirectory) {
    return fail('cwd-unresolved', 'cwd must be an existing local directory', cwdRoot.ok ? 'not-directory' : cwdRoot.reason);
  }
  if (path.basename(cwdRoot.realPath) !== path.basename(cwdSpelling.value.absolutePath)) {
    return fail('cwd-unresolved', 'cwd leaf spelling is an alias', 'alias-collision');
  }
  const cwd = cwdRoot.realPath;

  let root: string;
  if (request.root !== undefined) {
    if (typeof request.root !== 'string') return fail('root-unresolved', 'root must be a string');
    const checked = checkExactRoot(request.root, true);
    if (!checked.ok) return checked;
    if (!checked.exists) return fail('root-unresolved', 'worktree root does not exist');
    root = checked.realPath;
    if (!isLexicallyContained(root, cwd)) return fail('cwd-not-in-root', 'cwd is outside the declared worktree root');
    const dotGit = path.join(root, '.git');
    const dotGitStats = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (!dotGitStats) return fail('root-not-git-worktree', 'declared root is not a git worktree');
    if (dotGitStats.isSymbolicLink()) return fail('unsafe-path', 'worktree .git entry must not be a link', 'link');
  } else {
    const found = findWorktreeRoot(cwd);
    if (!found.ok) return found;
    root = found.root;
  }

  // Worktree root must not be hidden behind a link/junction.
  const rootStats = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rootStats || !rootStats.isDirectory()) return fail('root-unresolved', 'worktree root is not a directory');
  if (rootStats.isSymbolicLink()) return fail('root-unresolved', 'worktree root must not be a link', 'link');

  const pathspecInput = request.pathspecs;
  if (pathspecInput !== undefined && !Array.isArray(pathspecInput)) {
    return fail('invalid-request', 'pathspecs must be an array');
  }
  const pathspecs = (pathspecInput ?? []) as readonly unknown[];
  if (pathspecs.length > GIT_GUARD_MAX_PATHSPECS) return fail('invalid-request', 'too many pathspecs');

  const scope: string[] = [];
  const validatedPathspecs: string[] = [];
  if (pathspecs.length === 0) {
    scope.push(root);
  } else {
    for (const spec of pathspecs) {
      const checked = checkPathspec(cwd, root, spec);
      if (!checked.ok) return checked;
      scope.push(checked.absolutePath);
      validatedPathspecs.push(checked.gitPathspec);
    }
  }

  const backups = resolveBackupRoots(options?.backupRoots);
  if (!backups.ok) return backups;

  // A clean scoped inside a protected backup root is always refused; a clean
  // that would delete ignored files (which includes backups) is refused when
  // the backup root overlaps the scope in either direction.
  for (const backup of backups.roots) {
    for (const scopePath of scope) {
      const scopeInsideBackup = isLexicallyContained(backup.realPath, scopePath);
      if (scopeInsideBackup) {
        return fail('protected-scope-overlap', 'cleanup scope is inside a protected backup root');
      }
      if (flags.ignoredCleanup && lexicalPathsOverlap(backup.realPath, scopePath)) {
        return fail('protected-scope-overlap', 'destructive ignored-file cleanup overlaps a protected backup root');
      }
    }
  }

  // The executor must use exactly these arguments and this cwd. `--` terminates
  // option parsing so a validated pathspec can never be read as a flag.
  const args = validatedPathspecs.length > 0
    ? ['clean', ...flags.normalized, '--', ...validatedPathspecs]
    : ['clean', ...flags.normalized];

  return {
    ok: true,
    operation: 'clean',
    cwd,
    root,
    scope: Object.freeze(scope),
    pathspecs: Object.freeze(validatedPathspecs),
    flags: Object.freeze(flags.normalized),
    dryRun: flags.dryRun,
    ignoredCleanup: flags.ignoredCleanup,
    execution: Object.freeze({
      file: 'git' as const,
      args: Object.freeze(args),
      cwd,
    }),
  };
}

/** Throws `GitGuardError` unless the structured request is safe and allowlisted. */
export function assertGitOperation(request: unknown, options: GitGuardOptions): GitGuardSuccess {
  const result = evaluateGitOperation(request, options);
  if (!result.ok) throw new GitGuardError(result.reason, result.message, result.detail);
  return result;
}

/**
 * Managed cleanup entrypoint: applies the explicit allowlist on top of the
 * overlap guard. Never accepts raw shell, aliases or nested commands.
 */
export function assertManagedCleanup(
  request: unknown,
  options: Omit<GitGuardOptions, 'managedPolicy'> & { managedPolicy?: ManagedCleanupPolicy },
): GitGuardSuccess {
  return assertGitOperation(request, {
    backupRoots: options.backupRoots,
    managedPolicy: options.managedPolicy ?? DEFAULT_MANAGED_CLEANUP_POLICY,
  });
}

/** Re-exported for callers that need to classify a path-guard failure code. */
export type GitPathFailureReason = PathGuardReason;
export type GitPathFailure = PathGuardFailure;

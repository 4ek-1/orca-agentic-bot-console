// OABC P1 process/scheduler lock — INTERNAL core implementation.
//
// Not a public entry point: production callers use `oabc-locks.ts`, which binds
// this core to the real filesystem, platform, clock and process table. The
// runtime argument exists only so the isolated test-support module can inject
// deterministic I/O/clock/liveness behaviour in tests.
//
// A small, self-contained cross-process lock used by future backup/scheduler
// and maintenance entrypoints. It is deliberately separate from `Store` so a
// scheduler/CLI runner can use it without importing storage concerns.
//
// Safety rules:
//   - acquisition, stale recovery and release all happen under a short-lived
//     guard file created with O_EXCL, so two contenders cannot both reclaim
//   - guard records use the same schema as lock records, so a valid guard is
//     parsed consistently and its live owner is never reclaimed by age
//   - **every guard removal** (stale recovery and owner release) first acquires
//     an exclusive `<lock>.claim` interprocess exclusion with O_EXCL. The
//     candidate is re-read and must still be byte-identical to the record that
//     was classified, and the stable guard path is unlinked directly while the
//     claim is held. No process renames or unlinks a path it did not just
//     verify, and because guard creation requires the path to be absent, no
//     compliant process can install a replacement between that verification and
//     the unlink.
//   - a claim is never removed automatically. A dead or unreadable claim means
//     ownership cannot be proven (two recoverers could install competing
//     replacements), so the operation fails closed and leaves every candidate
//     untouched; see `docs/handbook/oabc-foundations.md` for the manual
//     recovery path.
//   - a lock is stale only when its owner PID is provably not alive (or the
//     record is unreadable/corrupt and older than `staleGraceMs`)
//   - a live owner is never reaped by age; `assertOwned`/`release` compare the
//     full owner record, so a process cannot delete another process's lock
//   - unreadable lock records are reclaimed only after the grace period, but
//     unreadable guard bytes fail closed: their ownership cannot be proven
//   - the process lock and scheduler lock share the same primitive; a cadence
//     key maps to one lock name so two scheduler entries cannot run the same
//     cadence concurrently
//
// Limitations: PID reuse can make a dead owner look alive (the lock then waits
// for the grace/timeout path instead of being reclaimed), and a process that is
// killed between creating the lock and registering cleanup leaves a stale file
// that is recovered by the next acquirer. A crash while holding the claim (or a
// corrupt claim) blocks automatic recovery for that lock name until an operator
// confirms no live holder and removes the claim file (fail-closed by design).
// Nothing here is wired into routes, the server or the scheduler yet.

import { promises as fsp, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { inspectLocalPathSpelling, resolveLocalRoot } from './oabc-path-guard';

export const OABC_LOCK_SCHEMA_VERSION = 1;
export const OABC_LOCK_DEFAULT_STALE_GRACE_MS = 5_000;
export const OABC_LOCK_MAX_NAME_LENGTH = 64;

const LOCK_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN_PATTERN = /^[a-f0-9]{16,64}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export type OabcLockKind = 'process' | 'scheduler';

export interface LockHolderInfo {
  pid: number;
  kind: OabcLockKind;
  label: string;
  createdAt: number;
}

/** Stable, path-free reasons for a fail-closed lock operation. */
export type LockUnsafeReason =
  | 'unreadable-guard'
  | 'unreadable-claim'
  | 'unreadable-lock'
  | 'stale-claim'
  | 'claim-release-failed';

/** Stable, path-free reasons why a release could not be completed. */
export type LockReleaseReason =
  | 'not-owner'
  | 'claim-contended'
  | 'claim-unprovable'
  | 'guard-unreadable'
  | 'lock-unreadable'
  | 'guard-mismatch'
  | 'guard-delete-failed'
  | 'claim-release-failed';

export type LockReleaseResult =
  | { ok: true }
  | {
    ok: false;
    code: 'NOT_OWNER' | 'RELEASE_FAILED';
    reason: LockReleaseReason;
    /** Never retry the guarded action automatically after a release failure. */
    retryable: false;
    /** Original task error when cleanup also failed after a throwing task. */
    cause?: unknown;
    message: string;
  };

export interface LockLease {
  readonly lockPath: string;
  readonly name: string;
  readonly kind: OabcLockKind;
  readonly label: string;
  readonly pid: number;
  readonly token: string;
  /** True only while the on-disk record is still this lease's exact record. */
  assertOwned(): Promise<boolean>;
  /**
   * Removes the lock record and then its guard, each only while ownership is
   * proven. A failure means cleanup was incomplete; `retryable` is always false
   * because the guarded action may already have run.
   */
  release(): Promise<LockReleaseResult>;
}

export type LockFailureCode =
  | 'INVALID_INPUT'
  | 'LOCKED'
  | 'LOCK_TIMEOUT'
  | 'WRITE_FAILED'
  /** Fail closed: an existing guard/claim could not be read or proven safe. */
  | 'LOCK_UNSAFE'
  /** The guarded action may have run, so this must not be retried automatically. */
  | 'RELEASE_FAILED';

/** Backwards-compatible alias for callers that imported the old name. */
export type AcquireLockFailureCode = LockFailureCode;

export interface AcquireLockFailure {
  ok: false;
  code: LockFailureCode;
  message: string;
  holder?: LockHolderInfo;
  /** Present for fail-closed/cleanup failures. */
  reason?: LockUnsafeReason | LockReleaseReason | 'timeout';
  /** Original task error when a throwing task also left cleanup incomplete. */
  cause?: unknown;
  /** True only when the guarded action may already have changed state. */
  actionMayHaveRun?: boolean;
  /** Always false for fail-closed/cleanup failures. */
  retryable?: false;
}

export type AcquireLockResult = { ok: true; lease: LockLease } | AcquireLockFailure;

type LockLstat = (path: string) => Promise<Stats>;
type LockReadFile = (path: string, encoding: BufferEncoding) => Promise<string>;
type LockWriteFile = (
  path: string,
  data: string,
  options: { flag: 'wx'; encoding: 'utf8'; mode: number },
) => Promise<void>;
type LockRm = (path: string, options: { force: boolean }) => Promise<void>;
type LockMkdir = (path: string, options: { recursive: true }) => Promise<string | undefined>;

/** Module-private binding to the real OS environment; never exported. */
interface LockIo {
  platform: NodeJS.Platform;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  lstat: LockLstat;
  readFile: LockReadFile;
  writeFile: LockWriteFile;
  rm: LockRm;
  mkdir: LockMkdir;
}

/** Public production options: no platform/clock/I/O/liveness overrides. */
export interface AcquireLockOptions {
  /** Directory that holds the lock file (created recursively). */
  root: string;
  /** Logical lock name, `[a-z0-9][a-z0-9._-]{0,63}`. */
  name: string;
  kind?: OabcLockKind;
  /** Human-readable label recorded on the lock (e.g. a cadence key). */
  label?: string;
  /** How long to wait for contention. Default 0 (fail fast). */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Grace for unreadable/corrupt records before they may be reclaimed. */
  staleGraceMs?: number;
}

const PUBLIC_LOCK_OPTION_KEYS = new Set([
  'root',
  'name',
  'kind',
  'label',
  'timeoutMs',
  'pollIntervalMs',
  'staleGraceMs',
]);

interface ResolvedOptions {
  root: string;
  name: string;
  kind: OabcLockKind;
  label: string;
  timeoutMs: number;
  pollIntervalMs: number;
  staleGraceMs: number;
  now: () => number;
  isProcessAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  io: LockIo;
}

interface LockRecord extends LockHolderInfo {
  schemaVersion: 1;
  token: string;
}

class GuardTimeoutError extends Error {}

/** Fail closed: a guard/claim exists but cannot be read or proven safe. */
class LockUnsafeError extends Error {
  readonly reason: LockUnsafeReason;

  constructor(reason: LockUnsafeReason) {
    super('lock state cannot be verified safely');
    this.name = 'LockUnsafeError';
    this.reason = reason;
  }
}

/** A guard was published but could not be cleaned up after use. */
class GuardReleaseError extends Error {
  readonly reason: LockReleaseReason;
  /** Original task error when the task threw before cleanup failed. */
  readonly taskError: unknown;

  constructor(reason: LockReleaseReason, taskError?: unknown) {
    super(
      taskError === undefined
        ? 'lock guard could not be released safely'
        : 'task failed and the lock guard could not be released safely',
      taskError === undefined ? undefined : { cause: taskError },
    );
    this.name = 'GuardReleaseError';
    this.reason = reason;
    this.taskError = taskError;
  }
}

type TextReadOutcome =
  | { kind: 'ok'; raw: string }
  | { kind: 'missing' }
  | { kind: 'unreadable'; code: string };

// Windows reports EPERM/EACCES/EBUSY while a file is delete-pending or being
// scanned, and the conflict usually clears within milliseconds. Only these
// Windows sharing/permission errors are retried. Retrying is safe for reads and
// own-file cleanup (idempotent); persistent errors still end as
// unreadable/fail-closed. The budget and attempt cap are fixed, so this cannot
// become an unbounded spin.
const WINDOWS_TRANSIENT_IO_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const TRANSIENT_IO_BUDGET_MS = 750;
const TRANSIENT_IO_MAX_ATTEMPTS = 100;

function isTransientIoError(error: unknown, io: Pick<LockIo, 'platform'>): boolean {
  if (io.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && WINDOWS_TRANSIENT_IO_CODES.has(code);
}

async function retryTransientIo<T>(
  action: () => Promise<T>,
  io: Pick<LockIo, 'platform' | 'now' | 'sleep'>,
  budgetMs = TRANSIENT_IO_BUDGET_MS,
): Promise<T> {
  const giveUpAt = io.now() + budgetMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (!isTransientIoError(error, io) || io.now() >= giveUpAt || attempt + 1 >= TRANSIENT_IO_MAX_ATTEMPTS) {
        throw error;
      }
      await io.sleep(Math.min(2 * (attempt + 1), 25));
    }
  }
}

/**
 * Reads a lock-side file while distinguishing "gone" from "cannot be read".
 * ENOENT (and a vanished parent) is a benign release race; a directory, a link
 * or a persistent Windows sharing/permission error is fail-closed evidence that
 * must not be deleted.
 */
async function readTextFile(pathname: string, io: LockIo): Promise<TextReadOutcome> {
  let stats: Stats;
  try {
    stats = await retryTransientIo(() => io.lstat(pathname), io);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', code };
  }
  if (stats.isSymbolicLink()) return { kind: 'unreadable', code: 'ELINK' };
  if (stats.isDirectory()) return { kind: 'unreadable', code: 'EISDIR' };
  try {
    return { kind: 'ok', raw: await retryTransientIo(() => io.readFile(pathname, 'utf8'), io) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', code };
  }
}

type StatOutcome =
  | { kind: 'ok'; mtimeMs: number }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

async function statTextFile(pathname: string, io: LockIo): Promise<StatOutcome> {
  try {
    const stats = await retryTransientIo(() => io.lstat(pathname), io);
    if (stats.isSymbolicLink() || stats.isDirectory()) return { kind: 'unreadable' };
    return { kind: 'ok', mtimeMs: stats.mtimeMs };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable' };
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Module-private binding to the real environment. Lookups happen at call time
 * so the operating system is the single source of truth; there is no exported
 * runtime parameter or override object.
 */
const REAL_IO: LockIo = {
  platform: process.platform,
  now: () => Date.now(),
  sleep: realSleep,
  lstat: (pathname) => fsp.lstat(pathname),
  readFile: (pathname, encoding) => fsp.readFile(pathname, encoding) as unknown as Promise<string>,
  writeFile: (pathname, data, options) => fsp.writeFile(pathname, data, options),
  rm: (pathname, options) => fsp.rm(pathname, options),
  mkdir: (pathname, options) => fsp.mkdir(pathname, options),
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseRecord(raw: string | null): LockRecord | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const { schemaVersion, pid, token, kind, label, createdAt } = parsed;
  if (schemaVersion !== OABC_LOCK_SCHEMA_VERSION) return null;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
  if (kind !== 'process' && kind !== 'scheduler') return null;
  if (typeof label !== 'string' || label.length > 256 || CONTROL_CHAR_PATTERN.test(label)) return null;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt < 0) return null;
  return { schemaVersion: OABC_LOCK_SCHEMA_VERSION, pid, token, kind, label, createdAt };
}

function recordBody(record: LockRecord): string {
  // Fixed key order: the exact bytes are the ownership proof.
  return JSON.stringify({
    schemaVersion: record.schemaVersion,
    pid: record.pid,
    token: record.token,
    kind: record.kind,
    label: record.label,
    createdAt: record.createdAt,
  });
}

function holderOf(record: LockRecord): LockHolderInfo {
  return { pid: record.pid, kind: record.kind, label: record.label, createdAt: record.createdAt };
}

function fail(code: AcquireLockFailureCode, message: string, holder?: LockHolderInfo): AcquireLockFailure {
  return holder ? { ok: false, code, message, holder } : { ok: false, code, message };
}

function resolveOptions(input: unknown): ResolvedOptions | AcquireLockFailure {
  if (!isPlainObject(input)) return fail('INVALID_INPUT', 'lock options are required');
  // Reject any caller-controlled runtime property before touching the
  // filesystem. Only the documented public options are accepted.
  for (const key of Object.keys(input)) {
    if (!PUBLIC_LOCK_OPTION_KEYS.has(key)) return fail('INVALID_INPUT', 'lock option is not supported');
  }
  const options = input as unknown as AcquireLockOptions;
  const { root, name } = options;
  if (typeof root !== 'string' || !root) return fail('INVALID_INPUT', 'lock root must be a non-empty path');
  if (typeof name !== 'string' || !LOCK_NAME_PATTERN.test(name) || name.length > OABC_LOCK_MAX_NAME_LENGTH) {
    return fail('INVALID_INPUT', 'lock name is invalid');
  }
  const kind = options.kind ?? 'process';
  if (kind !== 'process' && kind !== 'scheduler') return fail('INVALID_INPUT', 'lock kind is invalid');
  const label = options.label ?? '';
  if (typeof label !== 'string' || label.length > 256 || CONTROL_CHAR_PATTERN.test(label)) {
    return fail('INVALID_INPUT', 'lock label is invalid');
  }
  const timeoutMs = options.timeoutMs ?? 0;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 300_000) {
    return fail('INVALID_INPUT', 'lock timeout is invalid');
  }
  const pollIntervalMs = options.pollIntervalMs ?? 25;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 5_000) {
    return fail('INVALID_INPUT', 'lock poll interval is invalid');
  }
  const staleGraceMs = options.staleGraceMs ?? OABC_LOCK_DEFAULT_STALE_GRACE_MS;
  if (!Number.isSafeInteger(staleGraceMs) || staleGraceMs < 0 || staleGraceMs > 3_600_000) {
    return fail('INVALID_INPUT', 'lock stale grace is invalid');
  }
  return {
    root,
    name,
    kind,
    label,
    timeoutMs,
    pollIntervalMs,
    staleGraceMs,
    now: REAL_IO.now,
    isProcessAlive: defaultIsProcessAlive,
    sleep: REAL_IO.sleep,
    io: REAL_IO,
  };
}

async function ensureRoot(root: string, io: LockIo): Promise<string | null> {
  const spelling = inspectLocalPathSpelling(root);
  if (!spelling.ok) return null;
  try {
    await io.mkdir(spelling.value.absolutePath, { recursive: true });
  } catch {
    return null;
  }
  const resolved = resolveLocalRoot(spelling.value.absolutePath, { mustExist: true });
  if (!resolved.ok) return null;
  return resolved.realPath;
}

async function isContent(pathname: string, expected: string, io: LockIo): Promise<boolean> {
  const current = await readTextFile(pathname, io);
  return current.kind === 'ok' && current.raw === expected;
}

/** Removes a file only while its exact readable bytes are still ours. */
async function removeIfContent(pathname: string, expected: string, io: LockIo): Promise<boolean> {
  const current = await readTextFile(pathname, io);
  if (current.kind !== 'ok' || current.raw !== expected) return false;
  try {
    await retryTransientIo(() => io.rm(pathname, { force: true }), io);
    return true;
  } catch {
    return false;
  }
}

interface RecoveryClaim {
  readonly claimPath: string;
  readonly body: string;
}

type RecoveryClaimResult =
  | { ok: true; claim: RecoveryClaim }
  | { ok: false; reason: 'busy' | 'timeout' }
  | { ok: false; reason: 'unprovable'; cause: 'stale-claim' | 'unreadable-claim' };

/**
 * Acquires the exclusive interprocess exclusion that every guard removal needs.
 *
 * The claim is created with O_EXCL, so at most one compliant remover holds it.
 * Claims are deliberately **never removed automatically**: a dead or corrupt
 * claim cannot be replaced without a compare-and-swap that this platform does
 * not provide, and two recoverers that both "recovered" it could each install a
 * live claim while the other unlinks it. Instead the operation fails closed
 * (`unprovable`) and leaves the candidate untouched; an operator removes the
 * claim after confirming no live holder (documented recovery path).
 */
async function acquireRecoveryClaim(
  lockPath: string,
  options: ResolvedOptions,
  deadline: number,
): Promise<RecoveryClaimResult> {
  const claimPath = `${lockPath}.guard.claim`;
  const record: LockRecord = {
    schemaVersion: OABC_LOCK_SCHEMA_VERSION,
    pid: process.pid,
    token: randomBytes(12).toString('hex'),
    kind: options.kind,
    label: `guard-claim:${options.name}`.slice(0, 256),
    createdAt: options.now(),
  };
  const body = recordBody(record);
  let attempts = 0;

  for (;;) {
    if (attempts > 0 && options.now() >= deadline) return { ok: false, reason: 'timeout' };
    attempts += 1;

    try {
      await retryTransientIo(() => options.io.writeFile(claimPath, body, { flag: 'wx', encoding: 'utf8', mode: 0o600 }), options.io);
      return { ok: true, claim: { claimPath, body } };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        // A different error may still mean "the claim already exists" on
        // Windows (delete-pending / sharing violation). Only fail closed when
        // the path is genuinely absent; otherwise classify the existing claim.
        const probe = await statTextFile(claimPath, options.io);
        if (probe.kind === 'missing') {
          return { ok: false, reason: 'unprovable', cause: 'unreadable-claim' };
        }
      }
    }

    const read = await readTextFile(claimPath, options.io);
    if (read.kind === 'missing') continue; // Released between EEXIST and read.
    if (read.kind === 'unreadable') {
      return { ok: false, reason: 'unprovable', cause: 'unreadable-claim' };
    }
    const existing = parseRecord(read.raw);
    if (existing) {
      // Never reap a valid claim, even a dead owner's: another recoverer could
      // install a replacement that this process would then unlink.
      return options.isProcessAlive(existing.pid)
        ? { ok: false, reason: 'busy' }
        : { ok: false, reason: 'unprovable', cause: 'stale-claim' };
    }
    const stat = await statTextFile(claimPath, options.io);
    if (stat.kind === 'missing') continue;
    if (stat.kind === 'unreadable') {
      return { ok: false, reason: 'unprovable', cause: 'unreadable-claim' };
    }
    if (options.now() - stat.mtimeMs < options.staleGraceMs) {
      if (options.now() >= deadline) return { ok: false, reason: 'timeout' };
      await options.sleep(Math.min(options.pollIntervalMs, Math.max(1, deadline - options.now())));
      continue;
    }
    const again = await readTextFile(claimPath, options.io);
    if (again.kind === 'missing') continue;
    if (again.kind === 'unreadable') {
      return { ok: false, reason: 'unprovable', cause: 'unreadable-claim' };
    }
    if (again.raw !== read.raw) {
      if (options.now() >= deadline) return { ok: false, reason: 'timeout' };
      continue; // Still being written: not abandoned.
    }
    return { ok: false, reason: 'unprovable', cause: 'stale-claim' };
  }
}

async function releaseRecoveryClaim(claim: RecoveryClaim, io: LockIo): Promise<boolean> {
  // Only the holder removes its claim, and no compliant process creates a claim
  // while this path exists, so the checked bytes cannot be replaced in between.
  return removeIfContent(claim.claimPath, claim.body, io);
}

type GuardReleaseOutcome = { ok: true } | { ok: false; reason: LockReleaseReason };

/**
 * Releases a guard the caller owns. The guard is removed only while the caller
 * holds the recovery claim and its exact bytes are still present; failures are
 * reported (never silently ignored) and the guard is left in place.
 */
async function releaseOwnedGuard(
  lockPath: string,
  guardPath: string,
  guardBody: string,
  options: ResolvedOptions,
  deadline: number,
): Promise<GuardReleaseOutcome> {
  for (;;) {
    const claim = await acquireRecoveryClaim(lockPath, options, deadline);
    if (claim.ok) {
      const current = await readTextFile(guardPath, options.io);
      let outcome: GuardReleaseOutcome;
      if (current.kind === 'unreadable') {
        outcome = { ok: false, reason: 'guard-unreadable' };
      } else if (current.kind !== 'ok' || current.raw !== guardBody) {
        outcome = { ok: false, reason: 'guard-mismatch' };
      } else {
        try {
          await retryTransientIo(() => options.io.rm(guardPath, { force: true }), options.io);
          outcome = { ok: true };
        } catch {
          outcome = { ok: false, reason: 'guard-delete-failed' };
        }
      }
      if (!(await releaseRecoveryClaim(claim.claim, options.io))) {
        return { ok: false, reason: 'claim-release-failed' };
      }
      return outcome;
    }
    if (claim.reason === 'unprovable') return { ok: false, reason: 'claim-unprovable' };
    if (claim.reason === 'timeout') return { ok: false, reason: 'claim-contended' };
    if (options.now() >= deadline) return { ok: false, reason: 'claim-contended' };
    await options.sleep(Math.min(5, Math.max(1, deadline - options.now())));
  }
}

/**
 * Serializes a short critical section with an O_EXCL guard file. Guard records
 * use the same schema as lock records, so a valid guard is parsed consistently
 * and a live guard owner is never reclaimed by age.
 *
 * Stale recovery and release both acquire `<lock>.guard.claim` first, re-read
 * the stable guard path while holding it, and unlink only when the bytes are
 * exactly the record that was classified. Since guard creation requires the
 * path to be absent and no compliant process removes a guard without the claim,
 * nothing can replace the file between that verification and the unlink.
 */
async function withGuard<T>(
  lockPath: string,
  guardPath: string,
  options: ResolvedOptions,
  task: () => Promise<T>,
): Promise<T> {
  const deadline = options.now() + Math.max(options.timeoutMs, 1_000);
  const guardRecord: LockRecord = {
    schemaVersion: OABC_LOCK_SCHEMA_VERSION,
    pid: process.pid,
    token: randomBytes(12).toString('hex'),
    kind: options.kind,
    label: `guard:${options.name}`.slice(0, 256),
    createdAt: options.now(),
  };
  const guardBody = recordBody(guardRecord);
  let attempts = 0;

  for (;;) {
    if (attempts > 0 && options.now() >= deadline) {
      throw new GuardTimeoutError('timed out waiting for the lock guard');
    }
    attempts += 1;

    // Preflight the claim before publishing a guard. Releasing that guard will
    // require the same claim, so a dead/unreadable claim must refuse the
    // acquisition now instead of producing a lease whose guard cannot be freed.
    const preflight = await acquireRecoveryClaim(lockPath, options, deadline);
    if (!preflight.ok) {
      if (preflight.reason === 'unprovable') throw new LockUnsafeError(preflight.cause);
      if (preflight.reason === 'timeout' || options.now() >= deadline) {
        throw new GuardTimeoutError('timed out waiting for the lock guard');
      }
      await options.sleep(options.pollIntervalMs);
      continue;
    }
    if (!(await releaseRecoveryClaim(preflight.claim, options.io))) {
      throw new LockUnsafeError('claim-release-failed');
    }

    let acquired = false;
    try {
      await retryTransientIo(() => options.io.writeFile(guardPath, guardBody, { flag: 'wx', encoding: 'utf8', mode: 0o600 }), options.io);
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        const probe = await statTextFile(guardPath, options.io);
        // An existing guard is normal contention (even when Windows reports a
        // sharing violation instead of EEXIST): fall through to read/classify.
        if (probe.kind === 'missing') throw error;
      }
    }

    if (acquired) {
      let value: T | undefined;
      let taskError: unknown;
      let taskThrew = false;
      try {
        value = await task();
      } catch (error) {
        taskThrew = true;
        taskError = error;
      }
      const released = await releaseOwnedGuard(lockPath, guardPath, guardBody, options, deadline);
      // A cleanup failure wins: rethrowing only the task error would hide the
      // stranded lock and invite an unsafe retry. The task error is kept as the
      // structured cause.
      if (!released.ok) throw new GuardReleaseError(released.reason, taskThrew ? taskError : undefined);
      if (taskThrew) throw taskError;
      return value as T;
    }

    const read = await readTextFile(guardPath, options.io);
    if (read.kind === 'missing') {
      // Released between EEXIST and read: retry, but stay bounded by deadline.
      await options.sleep(options.pollIntervalMs);
      continue;
    }
    if (read.kind === 'unreadable') throw new LockUnsafeError('unreadable-guard');
    const raw = read.raw;
    const record = parseRecord(raw);
    let reclaim = false;
    if (record) {
      // A valid guard always names its live/dead owner: age is irrelevant.
      reclaim = !options.isProcessAlive(record.pid);
    } else {
      // Ownership of corrupt bytes cannot be proven, so they are never removed
      // automatically. Wait for a writer to finish within the grace period, then
      // fail closed (manual recovery path documented).
      const stat = await statTextFile(guardPath, options.io);
      if (stat.kind === 'missing') {
        await options.sleep(options.pollIntervalMs);
        continue;
      }
      if (stat.kind === 'unreadable') throw new LockUnsafeError('unreadable-guard');
      if (options.now() - stat.mtimeMs >= options.staleGraceMs) {
        const again = await readTextFile(guardPath, options.io);
        if (again.kind === 'unreadable') throw new LockUnsafeError('unreadable-guard');
        if (again.kind === 'ok' && again.raw === raw) throw new LockUnsafeError('unreadable-guard');
      }
      await options.sleep(options.pollIntervalMs);
      continue;
    }
    if (reclaim) {
      const claim = await acquireRecoveryClaim(lockPath, options, deadline);
      if (!claim.ok) {
        if (claim.reason === 'unprovable') throw new LockUnsafeError(claim.cause);
        if (claim.reason === 'timeout' || options.now() >= deadline) {
          throw new GuardTimeoutError('timed out waiting for the lock guard');
        }
        await options.sleep(options.pollIntervalMs);
        continue;
      }
      try {
        // Re-read under the exclusive claim: only the exact bytes classified as
        // stale may be unlinked, and a replacement is never moved or deleted.
        const current = await readTextFile(guardPath, options.io);
        if (current.kind === 'unreadable') throw new LockUnsafeError('unreadable-guard');
        if (current.kind === 'ok' && current.raw === raw) {
          const currentRecord = parseRecord(current.raw);
          const stillStale = currentRecord ? !options.isProcessAlive(currentRecord.pid) : false;
          // Direct unlink is safe here: the claim excludes every compliant
          // remover, and creators need the stable path to be absent, which it is
          // not until this unlink. Nothing can be swapped in between.
          if (stillStale) await retryTransientIo(() => options.io.rm(guardPath, { force: true }), options.io);
        }
      } finally {
        if (!(await releaseRecoveryClaim(claim.claim, options.io))) {
          throw new LockUnsafeError('claim-release-failed');
        }
      }
      continue;
    }
    await options.sleep(options.pollIntervalMs);
  }
}

async function inspectLock(
  lockPath: string,
  raw: string,
  options: ResolvedOptions,
): Promise<{ stale: boolean; holder?: LockHolderInfo }> {
  const record = parseRecord(raw);
  if (record) {
    if (options.isProcessAlive(record.pid)) return { stale: false, holder: holderOf(record) };
    return { stale: true, holder: holderOf(record) };
  }
  const stat = await statTextFile(lockPath, options.io);
  if (stat.kind === 'unreadable') throw new LockUnsafeError('unreadable-lock');
  return { stale: Boolean(stat.kind === 'ok' && options.now() - stat.mtimeMs >= options.staleGraceMs) };
}

async function tryAcquireOnce(lockPath: string, body: string, options: ResolvedOptions): Promise<{ acquired: true } | { acquired: false; holder?: LockHolderInfo }> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await retryTransientIo(() => options.io.writeFile(lockPath, body, { flag: 'wx', encoding: 'utf8', mode: 0o600 }), options.io);
      return { acquired: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const read = await readTextFile(lockPath, options.io);
    if (read.kind === 'missing') continue;
    if (read.kind === 'unreadable') throw new LockUnsafeError('unreadable-lock');
    const raw = read.raw;
    const state = await inspectLock(lockPath, raw, options);
    if (!state.stale) return { acquired: false, holder: state.holder };
    // Lock records are only removed while this process holds the guard, and
    // every compliant acquisition/release also runs under the guard, so the
    // bytes cannot be replaced between the check and the unlink.
    if (!(await isContent(lockPath, raw, options.io))) continue;
    await retryTransientIo(() => options.io.rm(lockPath, { force: true }), options.io);
    // Loop: the next `wx` create is atomic; a racing contender may win it.
  }
  return { acquired: false };
}

/**
 * Acquires a named cross-process lock. Returns `LOCKED` (with the holder
 * metadata) when a live owner keeps it past the timeout.
 */
export async function acquireProcessLock(options: AcquireLockOptions): Promise<AcquireLockResult> {
  const resolved = resolveOptions(options);
  if ('ok' in resolved) return resolved;

  const root = await ensureRoot(resolved.root, resolved.io);
  if (!root) return fail('INVALID_INPUT', 'lock root is not a usable local directory');
  const lockPath = path.join(root, `${resolved.name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const token = randomBytes(16).toString('hex');
  const record: LockRecord = {
    schemaVersion: OABC_LOCK_SCHEMA_VERSION,
    pid: process.pid,
    token,
    kind: resolved.kind,
    label: resolved.label,
    createdAt: resolved.now(),
  };
  const body = recordBody(record);
  const deadline = resolved.now() + resolved.timeoutMs;
  let lastHolder: LockHolderInfo | undefined;

  try {
    for (;;) {
      const attempt = await withGuard(lockPath, guardPath, resolved, () => tryAcquireOnce(lockPath, body, resolved));
      if (attempt.acquired) return { ok: true, lease: makeLease(lockPath, resolved, record, body) };
      lastHolder = attempt.holder;
      if (resolved.now() >= deadline) {
        return fail('LOCKED', 'lock is held by another process', lastHolder);
      }
      await resolved.sleep(Math.min(resolved.pollIntervalMs, Math.max(1, deadline - resolved.now())));
    }
  } catch (error) {
    if (error instanceof GuardTimeoutError) {
      return { ok: false, code: 'LOCK_TIMEOUT', reason: 'timeout', retryable: false, message: 'timed out waiting for the lock guard' };
    }
    if (error instanceof LockUnsafeError) {
      return {
        ok: false,
        code: 'LOCK_UNSAFE',
        reason: error.reason,
        retryable: false,
        message: 'lock state cannot be verified safely; manual recovery may be required',
      };
    }
    if (error instanceof GuardReleaseError) {
      // The lock record was published but its guard could not be released.
      // Remove only our exact record and never report a successful acquisition.
      if (await isContent(lockPath, body, resolved.io)) {
        await retryTransientIo(() => resolved.io.rm(lockPath, { force: true }), resolved.io).catch(() => undefined);
      }
      return {
        ok: false,
        code: 'RELEASE_FAILED',
        reason: error.reason,
        retryable: false,
        actionMayHaveRun: false,
        ...(error.taskError === undefined ? {} : { cause: error.taskError }),
        message: 'lock was not reported as acquired because guard cleanup failed',
      };
    }
    if ((error as NodeJS.ErrnoException).code === 'EPERM' || (error as NodeJS.ErrnoException).code === 'EACCES') {
      return fail('WRITE_FAILED', 'lock file could not be written');
    }
    return fail('WRITE_FAILED', 'lock could not be acquired');
  }
}

function makeLease(
  lockPath: string,
  options: ResolvedOptions,
  record: LockRecord,
  body: string,
): LockLease {
  let released = false;
  return {
    lockPath,
    name: options.name,
    kind: record.kind,
    label: record.label,
    pid: record.pid,
    token: record.token,
    async assertOwned(): Promise<boolean> {
      if (released) return false;
      return isContent(lockPath, body, options.io);
    },
    async release(): Promise<LockReleaseResult> {
      if (released) {
        return {
          ok: false,
          code: 'NOT_OWNER',
          reason: 'not-owner',
          retryable: false,
          message: 'lease has already been released',
        };
      }
      const guardPath = `${lockPath}.guard`;
      try {
        const removed = await withGuard(lockPath, guardPath, options, async () => {
          const current = await readTextFile(lockPath, options.io);
          if (current.kind === 'unreadable') {
            // A directory/link/denied record is evidence, not proof of lost
            // ownership: fail closed and leave it untouched.
            throw new LockUnsafeError('unreadable-lock');
          }
          if (current.kind === 'missing' || current.raw !== body) return false;
          try {
            await retryTransientIo(() => options.io.rm(lockPath, { force: true }), options.io);
            return true;
          } catch {
            throw new LockUnsafeError('unreadable-lock');
          }
        });
        // Either way this lease is finished: released or ownership was lost.
        released = true;
        if (!removed) {
          return {
            ok: false,
            code: 'NOT_OWNER',
            reason: 'not-owner',
            retryable: false,
            message: 'lock record is no longer owned by this lease',
          };
        }
        return { ok: true };
      } catch (error) {
        released = true;
        if (error instanceof GuardReleaseError) {
          return {
            ok: false,
            code: 'RELEASE_FAILED',
            reason: error.reason,
            retryable: false,
            ...(error.taskError === undefined ? {} : { cause: error.taskError }),
            message: error.taskError === undefined
              ? 'lock record released but guard cleanup failed; do not retry the action'
              : 'task failed and the lock guard could not be released; do not retry the action',
          };
        }
        if (error instanceof LockUnsafeError) {
          const reason: LockReleaseReason = error.reason === 'unreadable-claim' || error.reason === 'stale-claim'
            ? 'claim-unprovable'
            : error.reason === 'unreadable-lock'
              ? 'lock-unreadable'
              : error.reason === 'claim-release-failed'
                ? 'claim-release-failed'
                : 'guard-unreadable';
          return {
            ok: false,
            code: 'RELEASE_FAILED',
            reason,
            retryable: false,
            message: 'lock could not be released safely; manual recovery may be required',
          };
        }
        return {
          ok: false,
          code: 'RELEASE_FAILED',
          reason: 'claim-contended',
          retryable: false,
          message: 'lock could not be released before the timeout',
        };
      }
    },
  };
}

/** Convenience wrapper: acquire, run, always release. */
export async function withProcessLock<T>(
  options: AcquireLockOptions,
  task: (lease: LockLease) => Promise<T> | T,
): Promise<{ ok: true; value: T } | AcquireLockFailure> {
  const acquired = await acquireProcessLock(options);
  if (!acquired.ok) return acquired;
  let value: T | undefined;
  let taskError: unknown;
  let taskThrew = false;
  try {
    value = await task(acquired.lease);
  } catch (error) {
    taskThrew = true;
    taskError = error;
  }
  const released = await acquired.lease.release();
  if (!released.ok) {
    // Cleanup failure takes priority over the task error: returning (or
    // throwing) only the ordinary task error could invite a retry while a lock
    // is stranded. The original error is preserved as the structured cause.
    return {
      ok: false,
      code: 'RELEASE_FAILED',
      reason: released.reason,
      retryable: false,
      actionMayHaveRun: true,
      ...(taskThrew ? { cause: taskError } : {}),
      message: taskThrew
        ? 'task failed and the lock could not be fully released; do not retry the action automatically'
        : 'task completed but the lock could not be fully released; do not retry the action automatically',
    };
  }
  if (taskThrew) throw taskError;
  return { ok: true, value: value as T };
}

/** Cadence keys are also lock names, so two schedulers for one cadence contend. */
export function schedulerLockName(cadenceKey: unknown): string | null {
  if (typeof cadenceKey !== 'string' || !LOCK_NAME_PATTERN.test(cadenceKey)) return null;
  return `scheduler-${cadenceKey}`;
}

export interface AcquireSchedulerLockOptions extends Omit<AcquireLockOptions, 'name' | 'kind' | 'label'> {
  cadenceKey: string;
}

/**
 * Acquires the scheduler lock for one cadence. `cadenceKey` is the due key
 * (e.g. `daily`, `weekly`, `update-check`) so two entries for the same cadence
 * cannot run concurrently, while different cadences remain independent.
 */
export async function acquireSchedulerLock(options: AcquireSchedulerLockOptions): Promise<AcquireLockResult> {
  if (!isPlainObject(options)) return fail('INVALID_INPUT', 'scheduler lock options are required');
  const cadenceKey = options.cadenceKey;
  const name = schedulerLockName(cadenceKey);
  if (!name) return fail('INVALID_INPUT', 'scheduler cadence key is invalid');
  const { cadenceKey: _cadenceKey, ...rest } = options;
  return acquireProcessLock({ ...rest, name, kind: 'scheduler', label: cadenceKey as string });
}

export function defaultLockRoot(): string {
  return path.join(os.homedir(), '.orca', 'console-data', 'locks');
}

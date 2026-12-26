// OABC P2 local settings/tools persistence and gated Orca read core.
//
// This module is an isolated, unwired foundation slice for DESIGN.md §4, §7,
// §8 rows 214–228, §9, M02 and M04. Nothing here is imported by routes, the
// broker, the scheduler, the UI or the desktop shell yet.
//
// Safety rules:
//   - Every operation goes through an injected owner/session authorization
//     port. Orca-facing reads additionally need an injected local read
//     capability that is checked for machine, session, host, topic and expiry.
//     A caller-created boolean or a bare object is never enough.
//   - Orca sources are read-only. The interface exposes only `read`; this
//     module never dispatches a tool, runs a command, writes a live setting
//     upstream or reads a remote source.
//   - Successful Orca reads keep an in-memory last-good snapshot. A later
//     failure returns that snapshot with `status: 'stale'`, the original
//     source/time and an explicit reason. A denied capability never returns
//     cached data.
//   - Orca payloads are scrubbed through a JSON-only allow-by-shape sanitizer.
//     Credential, token, session, answer, free-text, log and other raw private
//     fields are dropped; secret-looking strings are replaced.
//   - Local settings are stored by one validated writer with a schema version,
//     revision CAS, atomic temp + replace and an explicit conflict response.
//     A stale base revision never overwrites a newer file; reload and merge
//     are explicit conflict resolutions.
//   - The writer lock is an exclusive create with no age/PID reaping. Release
//     claims the lock object by an atomic rename to a private path and deletes
//     only that claimed object, so a lock replaced after the ownership check is
//     never removed. A provider that cannot guarantee that atomic claim leaves
//     the lock untouched and reports LOCK_HELD / manual lock recovery.
//   - Portable import/restore never accepts credentials, secrets or execution
//     state, and it always keeps the destination machine values. No secret is
//     ever written to the canonical settings file.
//   - Events are generic, redacted envelopes. There is no telemetry, network
//     call, shell invocation or external side effect.

import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export const SETTINGS_TOOLS_FILE = 'settings-tools.json';
export const SETTINGS_TOOLS_LOCK_FILE = 'settings-tools.lock';
export const SETTINGS_SCHEMA_VERSION = 2;
export const SETTINGS_SCHEMA_VERSION_LEGACY = 1;
export const PORTABLE_SETTINGS_SCHEMA_VERSION = 1;
export const SETTINGS_MAX_FILE_BYTES = 256 * 1024;
export const SETTINGS_MAX_STRING = 4096;
export const SETTINGS_MAX_DEPTH = 8;
export const SETTINGS_MAX_ARRAY = 256;
export const SETTINGS_MAX_KEYS = 256;
export const SETTINGS_MAX_NODES = 4096;
export const SETTINGS_MAX_TOTAL_TEXT = 64 * 1024;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPAQUE_ID_PATTERN = /^[^\u0000-\u001f\u007f]+$/;
const SECRET_KEY_PATTERN = /pass(?:word|wd)?|secret|token|credential|cookie|authorization|session|api[_-]?key|private[_-]?key/i;
const ORCA_REDACT_KEYS = new Set([
  'password', 'passwd', 'secret', 'token', 'credential', 'credentials', 'cookie',
  'authorization', 'session', 'sessionid', 'sessiontoken', 'apikey', 'privatekey',
  'answer', 'answers', 'answertext', 'freetext', 'raw', 'rawlog', 'rawlogs', 'log',
  'logs', 'message', 'messages', 'messagetext', 'question', 'questions',
  'questiontext', 'option', 'options', 'optiontext', 'content', 'body', 'prompt',
  'soul', 'memory', 'diagnostic', 'diagnostics',
]);
const ORCA_COMPOSITE_SECRET_KEY_PATTERN = /(?:password|passwd|secret|token|credential|cookie|authorization|apikey|privatekey)/i;

function isRedactedOrcaKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return ORCA_REDACT_KEYS.has(normalized) || ORCA_COMPOSITE_SECRET_KEY_PATTERN.test(key);
}

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
  /\b(?:password|passwd|secret|token|api[_-]?key|credential)\b\s*[:=]\s*\S{6,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

// ---------------------------------------------------------------------------
// Injected interfaces
// ---------------------------------------------------------------------------

export interface SettingsClock {
  nowMs(): number;
}

export const systemSettingsClock: SettingsClock = Object.freeze({
  nowMs: () => Date.now(),
});

export type SettingsOperation =
  | 'settings-read'
  | 'settings-write'
  | 'settings-import'
  | 'settings-restore'
  | 'orca-read'
  | 'tool-state-read';

export type SettingsAuthorizationReason =
  | 'not-owner-pc'
  | 'missing-session'
  | 'missing-host'
  | 'missing-machine'
  | 'wrong-session'
  | 'wrong-host'
  | 'wrong-machine'
  | 'session-expired'
  | 'session-revoked'
  | 'capability-denied';

export interface SettingsAuthorizationContext {
  readonly ownerPc: boolean;
  readonly sessionId: string | null;
  readonly host: string | null;
  readonly machineId: string | null;
}

export interface SettingsAuthorizationInput {
  readonly operation: SettingsOperation;
  readonly context: SettingsAuthorizationContext;
  readonly nowMs: number;
}

export type SettingsAuthorizationDecision =
  | { readonly ok: true; readonly actorId: string }
  | { readonly ok: false; readonly reason: SettingsAuthorizationReason };

export interface SettingsAuthorizationPort {
  authorize(input: SettingsAuthorizationInput): SettingsAuthorizationDecision;
}

export const ORCA_READ_TOPICS = Object.freeze([
  'accounts',
  'quota',
  'bot-metadata',
  'projects',
  'tools',
  'scheduled-executions',
] as const);

export type OrcaReadTopic = (typeof ORCA_READ_TOPICS)[number];

export function isOrcaReadTopic(value: unknown): value is OrcaReadTopic {
  return typeof value === 'string' && (ORCA_READ_TOPICS as readonly string[]).includes(value);
}

export interface OrcaReadCapability {
  readonly schemaVersion: 1;
  readonly kind: 'orca-local-read';
  readonly machineId: string;
  readonly sessionId: string;
  readonly host: string;
  readonly topics: readonly OrcaReadTopic[];
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface OrcaCapabilityIssueInput {
  readonly context: SettingsAuthorizationContext;
  readonly topic: OrcaReadTopic;
  readonly nowMs: number;
}

export interface OrcaCapabilityCheckInput extends OrcaCapabilityIssueInput {
  readonly capability: unknown;
}

/**
 * Mints and checks opaque local read capabilities. Production integration must
 * bind this to the verified local owner-PC session; this module only accepts a
 * capability both when minted and when checked.
 */
export interface OrcaLocalReadCapabilityPort {
  issue(input: OrcaCapabilityIssueInput): OrcaReadCapability | null;
  check(input: OrcaCapabilityCheckInput): boolean;
}

export interface OrcaLocalReadSource {
  /** Read-only by contract. Never dispatch, run, write or fetch remotely. */
  read(input: {
    readonly topic: OrcaReadTopic;
    readonly capability: OrcaReadCapability;
    readonly nowMs: number;
  }): Promise<unknown>;
}

export type SettingsToolsEventKind =
  | 'settings-read'
  | 'settings-written'
  | 'settings-imported'
  | 'settings-restored'
  | 'settings-conflict'
  | 'orca-read'
  | 'tool-state-read';

export type SettingsToolsEventStatus = 'ok' | 'denied' | 'stale' | 'error' | 'conflict' | 'migrated';

export interface SettingsToolsEventEnvelope {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly kind: SettingsToolsEventKind;
  readonly status: SettingsToolsEventStatus;
  readonly at: string;
  readonly actor: string | null;
  readonly revision: number | null;
  readonly reason: string | null;
}

export interface SettingsToolsEventPort {
  publish(event: SettingsToolsEventEnvelope): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Canonical settings repository
// ---------------------------------------------------------------------------

export interface CanonicalSettingsFile {
  readonly schemaVersion: 2;
  readonly revision: number;
  readonly updatedAt: string;
  readonly settings: LocalSettingsV2;
}

export interface CanonicalSettingsRead {
  readonly exists: boolean;
  readonly corrupt: boolean;
  readonly raw: unknown;
  readonly error?: string;
}

export type CanonicalSettingsWriteFailureCode =
  | 'INVALID_INPUT'
  | 'REVISION_CONFLICT'
  | 'REVISION_OVERFLOW'
  | 'CORRUPT_STORE'
  | 'LOCK_HELD'
  | 'WRITE_FAILED';

/**
 * Outcome of releasing the writer lock after a write attempt.
 *
 * `foreign-lock-preserved` means the lock object at the stable path was no
 * longer this writer's and was left in place (the write itself may have
 * succeeded). `LOCK_HELD` is returned when release could not be proven at all.
 */
export type SettingsLockReleaseState =
  | 'released'
  | 'already-released'
  | 'foreign-lock-preserved';

export type CanonicalSettingsWriteResult =
  | {
      readonly ok: true;
      readonly revision: number;
      readonly updatedAt: string;
      readonly lockRelease: SettingsLockReleaseState;
    }
  | {
      readonly ok: false;
      readonly code: CanonicalSettingsWriteFailureCode;
      readonly message: string;
      readonly currentRevision?: number;
    };

/** Result of the locked transaction before the lock release outcome is known. */
type CanonicalSettingsWriteBody =
  | { readonly ok: true; readonly revision: number; readonly updatedAt: string }
  | {
      readonly ok: false;
      readonly code: CanonicalSettingsWriteFailureCode;
      readonly message: string;
      readonly currentRevision?: number;
    };

export interface CanonicalSettingsRepository {
  read(): Promise<CanonicalSettingsRead>;
  /**
   * Must re-read the current revision under an exclusive writer lock, reject a
   * mismatch, and publish with a same-directory temp file + atomic replace.
   */
  write(input: {
    readonly expectedRevision: number;
    readonly file: CanonicalSettingsFile;
  }): Promise<CanonicalSettingsWriteResult>;
}

export interface SettingsFileSystem {
  mkdir(directory: string): Promise<void>;
  readFile(file: string): Promise<string>;
  writeFile(file: string, data: string, options: { readonly encoding: 'utf8'; readonly flag: 'wx' }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
  /**
   * Optional identity-conditional release claim used by the writer lock.
   *
   * A conforming implementation must atomically move the exact object that is
   * currently at `file` to the caller-chosen `claimPath` in the same directory
   * (a plain rename), and report `'absent'` when `file` does not exist. The
   * caller then owns `claimPath` exclusively, so the bytes it reads there are
   * exactly the bytes that were moved and the object it later deletes cannot
   * have been replaced. A provider that cannot guarantee that atomic move must
   * omit this method: the repository then leaves the lock path untouched and
   * reports `LOCK_HELD` / manual recovery instead of guessing.
   *
   * This is a rename-based identity claim, not a native compare-and-delete
   * primitive; no Windows conditional-delete claim is made here.
   */
  claimForRelease?(file: string, claimPath: string): Promise<'claimed' | 'absent'>;
}

export function createNodeSettingsFileSystem(): SettingsFileSystem {
  return Object.freeze({
    mkdir: async (directory: string) => {
      await fsp.mkdir(directory, { recursive: true });
    },
    readFile: (file: string) => fsp.readFile(file, 'utf8'),
    writeFile: (file: string, data: string, options: { encoding: 'utf8'; flag: 'wx' }) =>
      fsp.writeFile(file, data, options),
    rename: (from: string, to: string) => fsp.rename(from, to),
    unlink: (file: string) => fsp.unlink(file),
    claimForRelease: async (file: string, claimPath: string) => {
      try {
        await fsp.rename(file, claimPath);
        return 'claimed' as const;
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return 'absent' as const;
        throw error;
      }
    },
  });
}

export interface FileSettingsRepositoryOptions {
  readonly fileSystem?: SettingsFileSystem;
}

export interface SettingsRepositoryPaths {
  readonly root: string;
  readonly file: string;
  readonly lock: string;
}

export function settingsRepositoryPaths(root: string): SettingsRepositoryPaths {
  if (typeof root !== 'string' || root.trim() === '' || !path.isAbsolute(root)) {
    throw new Error('settings repository root must be an absolute path');
  }
  const resolved = path.resolve(root);
  return Object.freeze({
    root: resolved,
    file: path.join(resolved, SETTINGS_TOOLS_FILE),
    lock: path.join(resolved, SETTINGS_TOOLS_LOCK_FILE),
  });
}

function errorCode(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

class SettingsLockHeldError extends Error {
  constructor() {
    super('settings writer lock is held');
    this.name = 'SettingsLockHeldError';
  }
}

type LockReleaseOutcome = SettingsLockReleaseState | 'unsupported' | 'unprovable';

function revisionFromRaw(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const revision = raw.revision;
  if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) return revision;
  // Schema 1 may predate the revision field; it is revision 0 until rewritten.
  if (raw.schemaVersion === SETTINGS_SCHEMA_VERSION_LEGACY && revision === undefined) return 0;
  return null;
}

export function createFileSettingsRepository(
  root: string,
  options: FileSettingsRepositoryOptions = {},
): CanonicalSettingsRepository {
  const paths = settingsRepositoryPaths(root);
  const fileSystem = options.fileSystem ?? createNodeSettingsFileSystem();

  // The lock is a single exclusive create. Any existing lock file is treated as
  // held and fails closed: there is no age- or PID-based reaping, because both
  // can delete the lock of a live slow writer or a replacement lock. A lock
  // left behind by a crashed writer therefore needs the explicit manual
  // lock-recovery path reported as LOCK_HELD.
  async function acquireLock(): Promise<string> {
    await fileSystem.mkdir(paths.root);
    const token = randomBytes(16).toString('hex');
    try {
      await fileSystem.writeFile(
        paths.lock,
        JSON.stringify({ schemaVersion: 1, token, pid: process.pid, createdAt: Date.now() }),
        { encoding: 'utf8', flag: 'wx' },
      );
      return token;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') throw new SettingsLockHeldError();
      throw error;
    }
  }

  function lockRecordOwnedBy(text: string, token: string): boolean {
    try {
      const parsed: unknown = JSON.parse(text);
      return isRecord(parsed) && parsed.token === token;
    } catch {
      return false;
    }
  }

  // A displaced foreign lock is put back at the stable path only with an
  // exclusive create, so a newer live lock is never overwritten. When the path
  // is already taken the foreign object stays at `claimPath` as evidence.
  async function restoreDisplacedLock(claimPath: string, text: string): Promise<boolean> {
    try {
      await fileSystem.writeFile(paths.lock, text, { encoding: 'utf8', flag: 'wx' });
    } catch {
      return false;
    }
    try {
      await fileSystem.unlink(claimPath);
    } catch {
      // Keep the claim file rather than deleting unproven evidence.
    }
    return true;
  }

  // Identity-safe release. A read-then-unlink sequence on the stable lock path
  // can delete a replacement installed between the check and the unlink, so
  // this never unlinks the stable path at all:
  //
  //   1. a non-authoritative read skips the work entirely when the lock is
  //      already foreign (nothing is moved);
  //   2. `claimForRelease` atomically renames the object that is at the stable
  //      path to a private release path. Only a provider that can guarantee
  //      that atomic move implements it; otherwise the lock is left untouched;
  //   3. the claimed bytes are read back from the private path, which no other
  //      writer can replace, and the object is deleted only when its token is
  //      still this writer's. A foreign object is restored exclusively and the
  //      stable path keeps whatever a newer writer may have installed.
  async function releaseLock(token: string): Promise<LockReleaseOutcome> {
    let current: string;
    try {
      current = await fileSystem.readFile(paths.lock);
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'already-released' : 'unprovable';
    }
    if (!lockRecordOwnedBy(current, token)) return 'foreign-lock-preserved';

    if (typeof fileSystem.claimForRelease !== 'function') return 'unsupported';

    const claimPath = `${paths.lock}.release-${token}-${randomBytes(8).toString('hex')}`;
    let claim: 'claimed' | 'absent';
    try {
      claim = await fileSystem.claimForRelease.call(fileSystem, paths.lock, claimPath);
    } catch {
      return 'unprovable';
    }
    if (claim === 'absent') return 'already-released';

    let moved: string;
    try {
      moved = await fileSystem.readFile(claimPath);
    } catch {
      // The claimed object is preserved; ownership cannot be proven.
      return 'unprovable';
    }
    if (!lockRecordOwnedBy(moved, token)) {
      return (await restoreDisplacedLock(claimPath, moved)) ? 'foreign-lock-preserved' : 'unprovable';
    }
    try {
      await fileSystem.unlink(claimPath);
      return 'released';
    } catch (error) {
      return errorCode(error) === 'ENOENT' ? 'released' : 'unprovable';
    }
  }

  async function withLock<T>(
    task: () => Promise<T>,
  ): Promise<{ readonly result: T; readonly release: LockReleaseOutcome }> {
    const token = await acquireLock();
    let result: T;
    try {
      result = await task();
    } catch (error) {
      await releaseLock(token);
      throw error;
    }
    return { result, release: await releaseLock(token) };
  }

  return Object.freeze({
    async read(): Promise<CanonicalSettingsRead> {
      let text: string;
      try {
        text = await fileSystem.readFile(paths.file);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') {
          return Object.freeze({ exists: false, corrupt: false, raw: null });
        }
        return Object.freeze({ exists: true, corrupt: true, raw: null, error: 'unreadable' });
      }
      if (Buffer.byteLength(text, 'utf8') > SETTINGS_MAX_FILE_BYTES) {
        return Object.freeze({ exists: true, corrupt: true, raw: null, error: 'too-large' });
      }
      try {
        return Object.freeze({ exists: true, corrupt: false, raw: JSON.parse(text) });
      } catch {
        return Object.freeze({ exists: true, corrupt: true, raw: null, error: 'invalid-json' });
      }
    },

    async write(input: {
      expectedRevision: number;
      file: CanonicalSettingsFile;
    }): Promise<CanonicalSettingsWriteResult> {
      if (
        !input
        || !Number.isSafeInteger(input.expectedRevision)
        || input.expectedRevision < 0
        || !isRecord(input.file)
        || input.file.schemaVersion !== SETTINGS_SCHEMA_VERSION
        || !Number.isSafeInteger(input.file.revision)
        || input.file.revision !== input.expectedRevision + 1
        || typeof input.file.updatedAt !== 'string'
        || !Number.isFinite(Date.parse(input.file.updatedAt))
      ) {
        return { ok: false, code: 'INVALID_INPUT', message: 'invalid settings write envelope' };
      }
      let text: string;
      try {
        text = JSON.stringify(input.file, null, 2);
      } catch {
        return { ok: false, code: 'INVALID_INPUT', message: 'settings are not serializable' };
      }
      if (Buffer.byteLength(text, 'utf8') > SETTINGS_MAX_FILE_BYTES) {
        return { ok: false, code: 'INVALID_INPUT', message: 'settings file exceeds the size limit' };
      }

      try {
        const outcome = await withLock<CanonicalSettingsWriteBody>(async () => {
          let exists = false;
          let currentRevision = 0;
          try {
            const currentText = await fileSystem.readFile(paths.file);
            exists = true;
            let parsed: unknown;
            try {
              parsed = JSON.parse(currentText);
            } catch {
              return { ok: false, code: 'CORRUPT_STORE', message: 'settings file is not valid JSON' };
            }
            const revision = revisionFromRaw(parsed);
            if (revision === null) {
              return { ok: false, code: 'CORRUPT_STORE', message: 'settings file has no valid revision' };
            }
            currentRevision = revision;
          } catch (error) {
            if (errorCode(error) !== 'ENOENT') {
              return { ok: false, code: 'WRITE_FAILED', message: 'settings file could not be read' };
            }
          }
          if (exists && currentRevision !== input.expectedRevision) {
            return {
              ok: false,
              code: 'REVISION_CONFLICT',
              message: 'settings changed after this revision was read',
              currentRevision,
            };
          }
          if (!exists && input.expectedRevision !== 0) {
            return {
              ok: false,
              code: 'REVISION_CONFLICT',
              message: 'settings file does not exist at this revision',
              currentRevision: 0,
            };
          }
          if (currentRevision >= Number.MAX_SAFE_INTEGER) {
            return {
              ok: false,
              code: 'REVISION_OVERFLOW',
              message: 'settings revision is exhausted',
              currentRevision,
            };
          }

          const temporary = `${paths.file}.${randomBytes(6).toString('hex')}.tmp`;
          try {
            await fileSystem.writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' });
            await fileSystem.rename(temporary, paths.file);
          } catch {
            try {
              await fileSystem.unlink(temporary);
            } catch {
              // Leave only the original file; a failed cleanup is reported as a write failure.
            }
            return { ok: false, code: 'WRITE_FAILED', message: 'settings could not be published atomically' };
          }
          try {
            const readBack = await fileSystem.readFile(paths.file);
            if (readBack !== text) {
              return { ok: false, code: 'WRITE_FAILED', message: 'settings read-back did not match' };
            }
          } catch {
            return { ok: false, code: 'WRITE_FAILED', message: 'settings read-back failed' };
          }
          return { ok: true, revision: input.file.revision, updatedAt: input.file.updatedAt };
        });

        if (!outcome.result.ok) return outcome.result;
        if (outcome.release === 'unsupported' || outcome.release === 'unprovable') {
          // The settings were published, but a release this provider cannot
          // prove is reported instead of pretending the lock is gone.
          return {
            ok: false,
            code: 'LOCK_HELD',
            message: outcome.release === 'unsupported'
              ? 'settings were published, but this file-system provider cannot prove a safe lock release; the writer lock was left in place and requires manual lock recovery'
              : 'settings were published, but the writer lock release could not be proven; the lock evidence was preserved and requires manual lock recovery',
            currentRevision: outcome.result.revision,
          };
        }
        return { ...outcome.result, lockRelease: outcome.release };
      } catch (error) {
        if (error instanceof SettingsLockHeldError) {
          return {
            ok: false,
            code: 'LOCK_HELD',
            message: 'settings writer lock is held; a leftover lock from a crashed writer requires manual lock recovery',
          };
        }
        return { ok: false, code: 'WRITE_FAILED', message: 'settings writer lock was unavailable' };
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Settings schema 2 and legacy schema 1 migration
// ---------------------------------------------------------------------------

export type SettingsLanguage = 'en' | 'th';
export type SettingsTheme = 'system' | 'light' | 'dark';

export interface GeneralSettings {
  readonly language: SettingsLanguage;
  readonly theme: SettingsTheme;
  readonly startWithWindows: boolean;
  readonly minimizeToTray: boolean;
  readonly checkForUpdates: boolean;
  readonly autoInstallUpdates: boolean;
}

export interface NotificationSettings {
  readonly backupFailure: boolean;
  readonly quotaStop: boolean;
  readonly updateAvailable: boolean;
  readonly conflict: boolean;
  readonly needsYou: boolean;
}

export interface ToolPreferenceSettings {
  readonly defaultTimeoutSeconds: number;
  readonly confirmDestructive: boolean;
  /** Execution is read-only in this phase; there is no dispatch state. */
  readonly scheduledExecution: 'read-only';
}

export interface MachineSettings {
  readonly machineId: string;
  readonly backupDir: string;
  readonly installFolder: string;
}

export interface LocalSettingsV2 {
  readonly general: GeneralSettings;
  readonly notifications: NotificationSettings;
  readonly tools: ToolPreferenceSettings;
  readonly machine?: MachineSettings;
}

export interface ParsedSettingsDocument {
  readonly schemaVersion: 2;
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly settings: LocalSettingsV2;
}

export type SettingsDocumentParseResult =
  | { readonly ok: true; readonly document: ParsedSettingsDocument; readonly migratedFrom: 1 | null }
  | { readonly ok: false; readonly reason: string };

export function defaultLocalSettings(): LocalSettingsV2 {
  return deepFreeze({
    general: {
      language: 'en',
      theme: 'system',
      startWithWindows: true,
      minimizeToTray: true,
      checkForUpdates: true,
      autoInstallUpdates: false,
    },
    notifications: {
      backupFailure: true,
      quotaStop: true,
      updateAvailable: false,
      conflict: false,
      needsYou: false,
    },
    tools: {
      defaultTimeoutSeconds: 300,
      confirmDestructive: true,
      scheduledExecution: 'read-only',
    },
  });
}

export function defaultSettingsDocument(): ParsedSettingsDocument {
  return deepFreeze({
    schemaVersion: 2 as const,
    revision: 0,
    updatedAt: null,
    settings: defaultLocalSettings(),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonBlankString(value: unknown, maxLength = SETTINGS_MAX_STRING): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value === value.trim()
    && !CONTROL_CHAR_PATTERN.test(value);
}

function hasSecretKey(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => SECRET_KEY_PATTERN.test(key));
}

function unknownField(record: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

function validateGeneral(raw: unknown): GeneralSettings | null {
  if (!isRecord(raw)) return null;
  if (unknownField(raw, new Set(['language', 'theme', 'startWithWindows', 'minimizeToTray', 'checkForUpdates', 'autoInstallUpdates']))) return null;
  if (raw.language !== 'en' && raw.language !== 'th') return null;
  if (raw.theme !== 'system' && raw.theme !== 'light' && raw.theme !== 'dark') return null;
  for (const key of ['startWithWindows', 'minimizeToTray', 'checkForUpdates', 'autoInstallUpdates']) {
    if (typeof raw[key] !== 'boolean') return null;
  }
  return deepFreeze({
    language: raw.language,
    theme: raw.theme,
    startWithWindows: raw.startWithWindows as boolean,
    minimizeToTray: raw.minimizeToTray as boolean,
    checkForUpdates: raw.checkForUpdates as boolean,
    autoInstallUpdates: raw.autoInstallUpdates as boolean,
  });
}

function validateNotifications(raw: unknown): NotificationSettings | null {
  if (!isRecord(raw)) return null;
  if (unknownField(raw, new Set(['backupFailure', 'quotaStop', 'updateAvailable', 'conflict', 'needsYou']))) return null;
  for (const key of ['backupFailure', 'quotaStop', 'updateAvailable', 'conflict', 'needsYou']) {
    if (typeof raw[key] !== 'boolean') return null;
  }
  return deepFreeze({
    backupFailure: raw.backupFailure as boolean,
    quotaStop: raw.quotaStop as boolean,
    updateAvailable: raw.updateAvailable as boolean,
    conflict: raw.conflict as boolean,
    needsYou: raw.needsYou as boolean,
  });
}

function validateTools(raw: unknown): ToolPreferenceSettings | null {
  if (!isRecord(raw)) return null;
  if (unknownField(raw, new Set(['defaultTimeoutSeconds', 'confirmDestructive', 'scheduledExecution']))) return null;
  const timeout = raw.defaultTimeoutSeconds;
  if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600) return null;
  if (typeof raw.confirmDestructive !== 'boolean') return null;
  // No value other than read-only is accepted: this core cannot store dispatch
  // or execution state.
  if (raw.scheduledExecution !== 'read-only') return null;
  return deepFreeze({
    defaultTimeoutSeconds: timeout,
    confirmDestructive: raw.confirmDestructive,
    scheduledExecution: 'read-only' as const,
  });
}

function validateMachineLocalPath(value: unknown): value is string {
  if (!isNonBlankString(value, 1024)) return false;
  if (!path.isAbsolute(value) && !path.win32.isAbsolute(value)) return false;
  if (/^[\\/]{2}/.test(value)) return false;
  if (/^\\\\[.?]\\/.test(value)) return false;
  if (value.split(/[\\/]+/).includes('..')) return false;
  return true;
}

function validateMachine(raw: unknown): MachineSettings | null {
  if (!isRecord(raw)) return null;
  if (unknownField(raw, new Set(['machineId', 'backupDir', 'installFolder']))) return null;
  const machineId = raw.machineId;
  if (typeof machineId !== 'string') return null;
  if (!UUID_PATTERN.test(machineId) && !isNonBlankString(machineId, 256)) return null;
  if (!validateMachineLocalPath(raw.backupDir) || !validateMachineLocalPath(raw.installFolder)) return null;
  for (const value of [machineId, raw.backupDir, raw.installFolder]) {
    if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return null;
  }
  return deepFreeze({
    machineId,
    backupDir: raw.backupDir,
    installFolder: raw.installFolder,
  });
}

export type SettingsBodyValidation =
  | { readonly ok: true; readonly settings: LocalSettingsV2 }
  | { readonly ok: false; readonly reason: string };

export function validateLocalSettings(raw: unknown): SettingsBodyValidation {
  if (!isRecord(raw)) return { ok: false, reason: 'settings-not-an-object' };
  if (hasSecretKey(raw)) return { ok: false, reason: 'secret-field' };
  const unknown = unknownField(raw, new Set(['general', 'notifications', 'tools', 'machine']));
  if (unknown) return { ok: false, reason: `unknown-field:${unknown}` };
  if (!Object.prototype.hasOwnProperty.call(raw, 'general')) return { ok: false, reason: 'missing-general' };
  if (!Object.prototype.hasOwnProperty.call(raw, 'notifications')) return { ok: false, reason: 'missing-notifications' };
  if (!Object.prototype.hasOwnProperty.call(raw, 'tools')) return { ok: false, reason: 'missing-tools' };
  for (const section of ['general', 'notifications', 'tools', 'machine'] as const) {
    const value = raw[section];
    if (value !== undefined && isRecord(value) && hasSecretKey(value)) {
      return { ok: false, reason: `secret-field:${section}` };
    }
  }
  const general = validateGeneral(raw.general);
  if (!general) return { ok: false, reason: 'invalid-general' };
  const notifications = validateNotifications(raw.notifications);
  if (!notifications) return { ok: false, reason: 'invalid-notifications' };
  const tools = validateTools(raw.tools);
  if (!tools) return { ok: false, reason: 'invalid-tools' };
  if (raw.machine !== undefined) {
    const machine = validateMachine(raw.machine);
    if (!machine) return { ok: false, reason: 'invalid-machine' };
    return { ok: true, settings: deepFreeze({ general, notifications, tools, machine }) };
  }
  return { ok: true, settings: deepFreeze({ general, notifications, tools }) };
}

function parseV2Envelope(raw: Record<string, unknown>): SettingsDocumentParseResult {
  const unknown = unknownField(raw, new Set(['schemaVersion', 'revision', 'updatedAt', 'settings']));
  if (unknown) return { ok: false, reason: `unknown-field:${unknown}` };
  if (raw.schemaVersion !== SETTINGS_SCHEMA_VERSION) return { ok: false, reason: 'bad-schema-version' };
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    return { ok: false, reason: 'bad-revision' };
  }
  if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) {
    return { ok: false, reason: 'bad-updated-at' };
  }
  const validated = validateLocalSettings(raw.settings);
  if (!validated.ok) return { ok: false, reason: `invalid-settings:${validated.reason}` };
  return {
    ok: true,
    migratedFrom: null,
    document: {
      schemaVersion: 2,
      revision: raw.revision,
      updatedAt: raw.updatedAt,
      settings: validated.settings,
    },
  };
}

const LEGACY_FIELDS = new Set([
  'schemaVersion',
  'revision',
  'updatedAt',
  'language',
  'theme',
  'startWithWindows',
  'minimizeToTray',
  'checkForUpdates',
  'autoInstallUpdates',
  'notifications',
  'tools',
  'machine',
]);

function parseLegacyEnvelope(raw: Record<string, unknown>): SettingsDocumentParseResult {
  if (hasSecretKey(raw)) return { ok: false, reason: 'secret-field' };
  for (const section of ['notifications', 'tools', 'machine'] as const) {
    const value = raw[section];
    if (value !== undefined && isRecord(value) && hasSecretKey(value)) return { ok: false, reason: 'secret-field' };
  }
  const unknown = unknownField(raw, LEGACY_FIELDS);
  if (unknown) return { ok: false, reason: `unknown-field:${unknown}` };
  if (raw.revision !== undefined && (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0)) {
    return { ok: false, reason: 'bad-revision' };
  }
  if (raw.updatedAt !== undefined && (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt)))) {
    return { ok: false, reason: 'bad-updated-at' };
  }

  const defaults = defaultLocalSettings();
  let general = defaults.general;

  const legacyLanguage = raw.language;
  const legacyTheme = raw.theme;
  for (const key of ['startWithWindows', 'minimizeToTray', 'checkForUpdates', 'autoInstallUpdates']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') return { ok: false, reason: `invalid-${key}` };
  }
  if (legacyLanguage !== undefined && legacyLanguage !== 'en' && legacyLanguage !== 'th') {
    return { ok: false, reason: 'invalid-language' };
  }
  if (legacyTheme !== undefined && legacyTheme !== 'system' && legacyTheme !== 'light' && legacyTheme !== 'dark') {
    return { ok: false, reason: 'invalid-theme' };
  }
  const generalCandidate: Record<string, unknown> = {
    ...general,
    ...(legacyLanguage !== undefined ? { language: legacyLanguage } : {}),
    ...(legacyTheme !== undefined ? { theme: legacyTheme } : {}),
    startWithWindows: raw.startWithWindows ?? general.startWithWindows,
    minimizeToTray: raw.minimizeToTray ?? general.minimizeToTray,
    checkForUpdates: raw.checkForUpdates ?? general.checkForUpdates,
    autoInstallUpdates: raw.autoInstallUpdates ?? general.autoInstallUpdates,
  };
  const validatedGeneral = validateGeneral(generalCandidate);
  if (!validatedGeneral) return { ok: false, reason: 'invalid-general' };
  general = validatedGeneral;

  let notifications = defaults.notifications;
  if (raw.notifications !== undefined) {
    if (!isRecord(raw.notifications)) return { ok: false, reason: 'invalid-notifications' };
    const notificationCandidate: Record<string, unknown> = { ...notifications };
    for (const key of ['backupFailure', 'quotaStop', 'updateAvailable', 'conflict', 'needsYou']) {
      const value = raw.notifications[key];
      if (value !== undefined) {
        if (typeof value !== 'boolean') return { ok: false, reason: `invalid-notification:${key}` };
        notificationCandidate[key] = value;
      }
    }
    if (unknownField(raw.notifications, new Set(['backupFailure', 'quotaStop', 'updateAvailable', 'conflict', 'needsYou']))) {
      return { ok: false, reason: 'unknown-notification-field' };
    }
    const validatedNotifications = validateNotifications(notificationCandidate);
    if (!validatedNotifications) return { ok: false, reason: 'invalid-notifications' };
    notifications = validatedNotifications;
  }

  let tools = defaults.tools;
  if (raw.tools !== undefined) {
    if (!isRecord(raw.tools)) return { ok: false, reason: 'invalid-tools' };
    if (unknownField(raw.tools, new Set(['defaultTimeoutSeconds', 'confirmDestructive', 'scheduledExecution']))) {
      return { ok: false, reason: 'unknown-tool-field' };
    }
    const toolCandidate: Record<string, unknown> = { ...tools };
    if (raw.tools.defaultTimeoutSeconds !== undefined) toolCandidate.defaultTimeoutSeconds = raw.tools.defaultTimeoutSeconds;
    if (raw.tools.confirmDestructive !== undefined) toolCandidate.confirmDestructive = raw.tools.confirmDestructive;
    if (raw.tools.scheduledExecution !== undefined) toolCandidate.scheduledExecution = raw.tools.scheduledExecution;
    const validatedTools = validateTools(toolCandidate);
    if (!validatedTools) return { ok: false, reason: 'invalid-tools' };
    tools = validatedTools;
  }

  let machine: MachineSettings | undefined;
  if (raw.machine !== undefined) {
    const validated = validateMachine(raw.machine);
    if (!validated) return { ok: false, reason: 'invalid-machine' };
    machine = validated;
  }

  return {
    ok: true,
    migratedFrom: 1,
    document: {
      schemaVersion: 2,
      revision: typeof raw.revision === 'number' ? raw.revision : 0,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      settings: deepFreeze({ general, notifications, tools, ...(machine ? { machine } : {}) }),
    },
  };
}

export function parseSettingsDocument(raw: unknown): SettingsDocumentParseResult {
  if (!isRecord(raw)) return { ok: false, reason: 'not-an-object' };
  if (raw.schemaVersion === SETTINGS_SCHEMA_VERSION) return parseV2Envelope(raw);
  if (raw.schemaVersion === SETTINGS_SCHEMA_VERSION_LEGACY) return parseLegacyEnvelope(raw);
  return { ok: false, reason: 'bad-schema-version' };
}

// ---------------------------------------------------------------------------
// Portable import/restore
// ---------------------------------------------------------------------------

export interface PortableSettingsSections {
  readonly general?: GeneralSettings;
  readonly notifications?: NotificationSettings;
  readonly tools?: ToolPreferenceSettings;
}

export interface PortableSettingsExport {
  readonly schemaVersion: 1;
  readonly sections: PortableSettingsSections;
}

export interface SettingsBackup {
  readonly schemaVersion: 1;
  readonly savedAt: string;
  readonly sections: PortableSettingsSections & { readonly machine?: MachineSettings };
}

function parsePortableSections(
  raw: unknown,
  allowed: ReadonlySet<string>,
): { ok: true; sections: PortableSettingsSections & { machine?: MachineSettings } } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: 'sections-not-an-object' };
  if (hasSecretKey(raw)) return { ok: false, reason: 'secret-field' };
  for (const section of ['general', 'notifications', 'tools', 'machine'] as const) {
    const value = raw[section];
    if (value !== undefined && isRecord(value) && hasSecretKey(value)) return { ok: false, reason: 'secret-field' };
  }
  const unknown = unknownField(raw, allowed);
  if (unknown) return { ok: false, reason: `unknown-field:${unknown}` };
  const sections: {
    general?: GeneralSettings;
    notifications?: NotificationSettings;
    tools?: ToolPreferenceSettings;
    machine?: MachineSettings;
  } = {};
  if (raw.general !== undefined) {
    const general = validateGeneral(raw.general);
    if (!general) return { ok: false, reason: 'invalid-general' };
    sections.general = general;
  }
  if (raw.notifications !== undefined) {
    const notifications = validateNotifications(raw.notifications);
    if (!notifications) return { ok: false, reason: 'invalid-notifications' };
    sections.notifications = notifications;
  }
  if (raw.tools !== undefined) {
    const tools = validateTools(raw.tools);
    if (!tools) return { ok: false, reason: 'invalid-tools' };
    sections.tools = tools;
  }
  if (raw.machine !== undefined) {
    const machine = validateMachine(raw.machine);
    if (!machine) return { ok: false, reason: 'invalid-machine' };
    sections.machine = machine;
  }
  if (Object.keys(sections).length === 0) return { ok: false, reason: 'empty-sections' };
  return { ok: true, sections };
}

export function parsePortableSettingsExport(raw: unknown): { ok: true; sections: PortableSettingsSections } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: 'not-an-object' };
  if (unknownField(raw, new Set(['schemaVersion', 'sections']))) {
    return { ok: false, reason: 'unknown-field' };
  }
  if (raw.schemaVersion !== PORTABLE_SETTINGS_SCHEMA_VERSION) return { ok: false, reason: 'bad-schema-version' };
  const parsed = parsePortableSections(raw.sections, new Set(['general', 'notifications', 'tools']));
  if (!parsed.ok) return parsed;
  const { machine: _machine, ...sections } = parsed.sections;
  return { ok: true, sections };
}

export function parseSettingsBackup(raw: unknown): { ok: true; backup: SettingsBackup } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: 'not-an-object' };
  if (unknownField(raw, new Set(['schemaVersion', 'savedAt', 'sections']))) {
    return { ok: false, reason: 'unknown-field' };
  }
  if (raw.schemaVersion !== PORTABLE_SETTINGS_SCHEMA_VERSION) return { ok: false, reason: 'bad-schema-version' };
  if (typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))) {
    return { ok: false, reason: 'bad-saved-at' };
  }
  const parsed = parsePortableSections(raw.sections, new Set(['general', 'notifications', 'tools', 'machine']));
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    backup: deepFreeze({
      schemaVersion: 1 as const,
      savedAt: raw.savedAt,
      sections: parsed.sections,
    }),
  };
}

export function exportPortableSettings(settings: LocalSettingsV2): PortableSettingsExport {
  return deepFreeze({
    schemaVersion: 1 as const,
    sections: {
      general: settings.general,
      notifications: settings.notifications,
      tools: settings.tools,
    },
  });
}

export function createSettingsBackup(settings: LocalSettingsV2, savedAt: string): SettingsBackup {
  if (!Number.isFinite(Date.parse(savedAt))) throw new Error('savedAt must be an ISO timestamp');
  return deepFreeze({
    schemaVersion: 1 as const,
    savedAt,
    sections: {
      general: settings.general,
      notifications: settings.notifications,
      tools: settings.tools,
      ...(settings.machine ? { machine: settings.machine } : {}),
    },
  });
}

function applySections(
  current: LocalSettingsV2,
  sections: PortableSettingsSections,
): LocalSettingsV2 {
  // `machine` is intentionally never taken from portable input: destination
  // machine values survive import/restore.
  const combined: LocalSettingsV2 = {
    general: sections.general ?? current.general,
    notifications: sections.notifications ?? current.notifications,
    tools: sections.tools ?? current.tools,
    ...(current.machine ? { machine: current.machine } : {}),
  };
  return deepFreeze(combined);
}

// ---------------------------------------------------------------------------
// Explicit conflict merge
// ---------------------------------------------------------------------------

export const SETTINGS_MERGE_PATHS = Object.freeze([
  'general.language',
  'general.theme',
  'general.startWithWindows',
  'general.minimizeToTray',
  'general.checkForUpdates',
  'general.autoInstallUpdates',
  'notifications.backupFailure',
  'notifications.quotaStop',
  'notifications.updateAvailable',
  'notifications.conflict',
  'notifications.needsYou',
  'tools.defaultTimeoutSeconds',
  'tools.confirmDestructive',
  'machine.machineId',
  'machine.backupDir',
  'machine.installFolder',
] as const);

export type SettingsMergePath = (typeof SETTINGS_MERGE_PATHS)[number];

function getMergePath(settings: LocalSettingsV2, key: SettingsMergePath): unknown {
  const [section, field] = key.split('.') as [keyof LocalSettingsV2, string];
  if (section === 'machine') {
    const machine = settings.machine as unknown as Record<string, unknown> | undefined;
    return machine?.[field];
  }
  const record = settings[section] as unknown as Record<string, unknown>;
  return record[field];
}

function setMergePath(target: Record<string, unknown>, key: SettingsMergePath, value: unknown): boolean {
  const [section, field] = key.split('.');
  if (section === 'machine' && !isRecord(target.machine)) target.machine = {};
  const record = target[section];
  if (!isRecord(record)) return false;
  record[field] = value;
  return true;
}

export type SettingsMergeResult =
  | { readonly ok: true; readonly settings: LocalSettingsV2 }
  | { readonly ok: false; readonly reason: string };

export function mergeSettingsForConflict(
  current: LocalSettingsV2,
  incoming: LocalSettingsV2,
  dirtyPaths: readonly unknown[],
): SettingsMergeResult {
  if (!Array.isArray(dirtyPaths) || dirtyPaths.length === 0) {
    return { ok: false, reason: 'dirty-paths-required' };
  }
  const unique = new Set<string>();
  for (const entry of dirtyPaths) {
    if (typeof entry !== 'string' || !(SETTINGS_MERGE_PATHS as readonly string[]).includes(entry)) {
      return { ok: false, reason: 'invalid-dirty-path' };
    }
    if (unique.has(entry)) return { ok: false, reason: 'duplicate-dirty-path' };
    unique.add(entry);
  }
  const clone = JSON.parse(JSON.stringify(current)) as Record<string, unknown>;
  for (const entry of unique) {
    const key = entry as SettingsMergePath;
    const value = getMergePath(incoming, key);
    if (value === undefined) return { ok: false, reason: `missing-dirty-value:${entry}` };
    if (!setMergePath(clone, key, value)) return { ok: false, reason: `unmergeable-dirty-path:${entry}` };
  }
  const validated = validateLocalSettings(clone);
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, settings: validated.settings };
}

// ---------------------------------------------------------------------------
// Orca payload sanitizer
// ---------------------------------------------------------------------------

export type OrcaSanitizeResult =
  | { readonly ok: true; readonly value: unknown; readonly redactedKeys: number }
  | { readonly ok: false; readonly reason: 'too-large' | 'unsupported-type' };

export function sanitizeOrcaReadData(raw: unknown): OrcaSanitizeResult {
  let nodes = 0;
  let textBytes = 0;
  let redactedKeys = 0;

  function fail(): never {
    throw new Error('sanitize-failed');
  }

  function visit(value: unknown, depth: number): unknown {
    nodes += 1;
    if (nodes > SETTINGS_MAX_NODES) fail();
    if (depth > SETTINGS_MAX_DEPTH) fail();
    if (value === null) return null;
    if (typeof value === 'string') {
      if (value.length > SETTINGS_MAX_STRING) fail();
      textBytes += value.length;
      if (textBytes > SETTINGS_MAX_TOTAL_TEXT) fail();
      return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value)) ? '[redacted]' : value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail();
      return value;
    }
    if (typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
      if (value.length > SETTINGS_MAX_ARRAY) fail();
      return value.map((entry) => visit(entry, depth + 1));
    }
    if (!isRecord(value)) fail();
    const keys = Object.keys(value);
    if (keys.length > SETTINGS_MAX_KEYS) fail();
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        redactedKeys += 1;
        continue;
      }
      if (!OPAQUE_ID_PATTERN.test(key)) fail();
      if (isRedactedOrcaKey(key)) {
        redactedKeys += 1;
        continue;
      }
      result[key] = visit(value[key], depth + 1);
    }
    return result;
  }

  try {
    return { ok: true, value: deepFreeze(visit(raw, 0)), redactedKeys };
  } catch {
    return { ok: false, reason: 'too-large' };
  }
}

export interface OrcaSnapshot {
  readonly schemaVersion: 1;
  readonly topic: OrcaReadTopic;
  readonly status: 'fresh' | 'stale';
  readonly source: 'orca-local-read';
  readonly observedAt: string;
  readonly attemptedAt: string;
  readonly staleReason: string | null;
  readonly data: unknown;
}

export type OrcaReadFailureCode = 'DENIED' | 'SOURCE_UNAVAILABLE' | 'SOURCE_INVALID' | 'INVALID_INPUT';

export type OrcaReadResult =
  | { readonly ok: true; readonly snapshot: OrcaSnapshot }
  | {
      readonly ok: false;
      readonly code: OrcaReadFailureCode;
      readonly status: 'denied' | 'error';
      readonly reason: string;
      readonly data: null;
      readonly attemptedAt: string;
    };

// ---------------------------------------------------------------------------
// Settings result types
// ---------------------------------------------------------------------------

export type SettingsConflictAction = 'fail' | 'reload' | 'merge';

export interface SettingsConflictDetails {
  readonly baseRevision: number;
  readonly currentRevision: number;
  readonly currentUpdatedAt: string | null;
  readonly currentSettings: LocalSettingsV2;
  readonly allowedActions: readonly ('reload' | 'merge')[];
  readonly resolution: 'required' | 'reload';
}

export type SettingsReadFailureCode = 'DENIED' | 'CORRUPT_STORE' | 'READ_FAILED';

export type SettingsReadResult =
  | {
      readonly ok: true;
      readonly exists: boolean;
      readonly revision: number;
      readonly updatedAt: string | null;
      readonly settings: LocalSettingsV2;
      readonly migratedFrom: 1 | null;
      readonly needsMigration: boolean;
    }
  | {
      readonly ok: false;
      readonly code: SettingsReadFailureCode;
      readonly reason: string;
      readonly message: string;
    };

export interface SettingsWriteSuccess {
  readonly ok: true;
  readonly revision: number;
  readonly updatedAt: string;
  readonly settings: LocalSettingsV2;
  readonly operation: SettingsOperation;
  readonly conflictResolved: 'merge' | null;
  readonly preserved: readonly string[];
  readonly lockRelease: SettingsLockReleaseState;
}

export type SettingsWriteFailureCode =
  | 'DENIED'
  | 'INVALID_INPUT'
  | 'REVISION_CONFLICT'
  | 'REVISION_OVERFLOW'
  | 'CORRUPT_STORE'
  | 'READ_FAILED'
  | 'LOCK_HELD'
  | 'WRITE_FAILED';

export interface SettingsWriteFailure {
  readonly ok: false;
  readonly code: SettingsWriteFailureCode;
  readonly reason: string;
  readonly message: string;
  readonly currentRevision?: number;
  readonly conflict?: SettingsConflictDetails;
}

export type SettingsWriteResult = SettingsWriteSuccess | SettingsWriteFailure;

export interface ToolExecutionSafety {
  readonly mode: 'read-only';
  readonly dispatch: false;
  readonly run: false;
  readonly destructive: false;
  readonly remote: false;
}

export const TOOL_EXECUTION_SAFETY: ToolExecutionSafety = Object.freeze({
  mode: 'read-only' as const,
  dispatch: false as const,
  run: false as const,
  destructive: false as const,
  remote: false as const,
});

export interface ToolStateResult {
  readonly safety: ToolExecutionSafety;
  readonly read: OrcaReadResult;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface SettingsToolsServiceDeps {
  readonly authorization: SettingsAuthorizationPort;
  readonly orcaCapability: OrcaLocalReadCapabilityPort;
  readonly orcaSource: OrcaLocalReadSource;
  readonly repository: CanonicalSettingsRepository;
  readonly clock: SettingsClock;
  readonly events: SettingsToolsEventPort;
}

export interface AuthorizedContext {
  readonly context: SettingsAuthorizationContext;
  readonly actorId: string;
}

export interface SettingsSaveInput {
  readonly context: SettingsAuthorizationContext;
  readonly expectedRevision: number;
  readonly settings: unknown;
  readonly conflictAction?: SettingsConflictAction;
  readonly dirtyPaths?: readonly string[];
}

export interface SettingsImportInput {
  readonly context: SettingsAuthorizationContext;
  readonly expectedRevision: number;
  readonly portable: unknown;
  readonly conflictAction?: SettingsConflictAction;
}

export interface SettingsRestoreInput {
  readonly context: SettingsAuthorizationContext;
  readonly expectedRevision: number;
  readonly backup: unknown;
  readonly conflictAction?: SettingsConflictAction;
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  return value;
}

function baselineContextFailure(context: SettingsAuthorizationContext): SettingsAuthorizationReason | null {
  if (!context || context.ownerPc !== true) return 'not-owner-pc';
  if (typeof context.sessionId !== 'string' || context.sessionId.length === 0) return 'missing-session';
  if (typeof context.host !== 'string' || context.host.length === 0) return 'missing-host';
  if (typeof context.machineId !== 'string' || context.machineId.length === 0) return 'missing-machine';
  return null;
}

function capabilityMatches(
  capability: unknown,
  context: SettingsAuthorizationContext,
  topic: OrcaReadTopic,
  nowMs: number,
): capability is OrcaReadCapability {
  if (!isRecord(capability)) return false;
  if (capability.schemaVersion !== 1 || capability.kind !== 'orca-local-read') return false;
  if (capability.machineId !== context.machineId) return false;
  if (capability.sessionId !== context.sessionId) return false;
  if (capability.host !== context.host) return false;
  if (!Array.isArray(capability.topics) || !capability.topics.every(isOrcaReadTopic)) return false;
  if (!capability.topics.includes(topic)) return false;
  if (typeof capability.issuedAtMs !== 'number' || typeof capability.expiresAtMs !== 'number') return false;
  return nowMs <= capability.expiresAtMs;
}

function conflictFailure(
  baseRevision: number,
  current: ParsedSettingsDocument,
  resolution: 'required' | 'reload',
): SettingsWriteFailure {
  const allowedActions: readonly ('reload' | 'merge')[] = ['reload', 'merge'];
  return {
    ok: false,
    code: 'REVISION_CONFLICT',
    reason: 'revision-conflict',
    message: 'settings changed after the draft base revision',
    currentRevision: current.revision,
    conflict: {
      baseRevision,
      currentRevision: current.revision,
      currentUpdatedAt: current.updatedAt,
      currentSettings: current.settings,
      allowedActions,
      resolution,
    },
  };
}

export class SettingsToolsService {
  private readonly deps: SettingsToolsServiceDeps;
  private readonly lastGood = new Map<string, OrcaSnapshot>();
  private eventSequence = 0;

  constructor(deps: SettingsToolsServiceDeps) {
    this.deps = deps;
  }

  private nowMs(): number {
    const value = this.deps.clock.nowMs();
    return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  }

  private iso(nowMs: number): string {
    return new Date(nowMs).toISOString();
  }

  private authorize(
    operation: SettingsOperation,
    context: SettingsAuthorizationContext,
  ): { ok: true; actorId: string } | { ok: false; reason: SettingsAuthorizationReason } {
    const baseline = baselineContextFailure(context);
    if (baseline) return { ok: false, reason: baseline };
    const nowMs = this.nowMs();
    let decision: SettingsAuthorizationDecision;
    try {
      decision = this.deps.authorization.authorize({ operation, context, nowMs });
    } catch {
      return { ok: false, reason: 'session-revoked' };
    }
    if (!decision || decision.ok !== true) {
      return { ok: false, reason: decision && decision.ok === false ? decision.reason : 'session-revoked' };
    }
    if (typeof decision.actorId !== 'string' || decision.actorId.length === 0) {
      return { ok: false, reason: 'session-revoked' };
    }
    return { ok: true, actorId: decision.actorId };
  }

  private emit(
    kind: SettingsToolsEventKind,
    status: SettingsToolsEventStatus,
    nowMs: number,
    actor: string | null,
    revision: number | null,
    reason: string | null,
  ): void {
    this.eventSequence += 1;
    const event: SettingsToolsEventEnvelope = Object.freeze({
      schemaVersion: 1 as const,
      eventId: `evt-${nowMs}-${this.eventSequence}-${randomBytes(4).toString('hex')}`,
      kind,
      status,
      at: this.iso(nowMs),
      actor,
      revision,
      reason,
    });
    try {
      const published = this.deps.events.publish(event);
      if (published && typeof (published as Promise<void>).catch === 'function') {
        (published as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Local notifications must never break a read or a saved setting.
    }
  }

  private deniedRead(code: 'DENIED', reason: string, nowMs: number, kind: SettingsToolsEventKind): SettingsReadResult {
    this.emit(kind, 'denied', nowMs, null, null, reason);
    return {
      ok: false,
      code,
      reason,
      message: 'owner local session is not authorized',
    };
  }

  private deniedOrca(reason: string, nowMs: number, kind: SettingsToolsEventKind): OrcaReadResult {
    this.emit(kind, 'denied', nowMs, null, null, reason);
    return {
      ok: false,
      code: 'DENIED',
      status: 'denied',
      reason,
      data: null,
      attemptedAt: this.iso(nowMs),
    };
  }

  private async loadCurrent(): Promise<
    | { ok: true; document: ParsedSettingsDocument; exists: boolean; migratedFrom: 1 | null }
    | { ok: false; code: 'CORRUPT_STORE' | 'READ_FAILED'; reason: string; message: string }
  > {
    let read: CanonicalSettingsRead;
    try {
      read = await this.deps.repository.read();
    } catch {
      return { ok: false, code: 'READ_FAILED', reason: 'read-failed', message: 'settings store could not be read' };
    }
    if (read.corrupt) {
      return {
        ok: false,
        code: 'CORRUPT_STORE',
        reason: read.error ?? 'corrupt-store',
        message: 'settings store is not valid',
      };
    }
    if (!read.exists) {
      return { ok: true, document: defaultSettingsDocument(), exists: false, migratedFrom: null };
    }
    const parsed = parseSettingsDocument(read.raw);
    if (!parsed.ok) {
      return {
        ok: false,
        code: 'CORRUPT_STORE',
        reason: parsed.reason,
        message: 'settings store is not valid',
      };
    }
    return {
      ok: true,
      document: parsed.document,
      exists: true,
      migratedFrom: parsed.migratedFrom,
    };
  }

  private async commit(input: {
    readonly authorized: AuthorizedContext;
    readonly operation: SettingsOperation;
    readonly kind: SettingsToolsEventKind;
    readonly expectedRevision: number;
    readonly conflictAction: SettingsConflictAction;
    readonly resolve: (current: LocalSettingsV2) => { ok: true; settings: LocalSettingsV2 } | { ok: false; reason: string };
    readonly preserved: readonly string[];
  }): Promise<SettingsWriteResult> {
    const nowMs = this.nowMs();
    const current = await this.loadCurrent();
    if (!current.ok) {
      this.emit(input.kind, 'error', nowMs, input.authorized.actorId, null, current.reason);
      return {
        ok: false,
        code: current.code,
        reason: current.reason,
        message: current.message,
      };
    }

    const conflict = current.document.revision !== input.expectedRevision;
    if (conflict && input.conflictAction === 'fail') {
      this.emit(input.kind, 'conflict', nowMs, input.authorized.actorId, current.document.revision, 'revision-conflict');
      return conflictFailure(input.expectedRevision, current.document, 'required');
    }
    if (conflict && input.conflictAction === 'reload') {
      this.emit(input.kind, 'conflict', nowMs, input.authorized.actorId, current.document.revision, 'reload-required');
      return conflictFailure(input.expectedRevision, current.document, 'reload');
    }

    const resolved = input.resolve(current.document.settings);
    if (!resolved.ok) {
      this.emit(input.kind, 'error', nowMs, input.authorized.actorId, current.document.revision, resolved.reason);
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: resolved.reason,
        message: 'settings conflict resolution is invalid',
      };
    }
    if (current.document.revision >= Number.MAX_SAFE_INTEGER) {
      this.emit(input.kind, 'error', nowMs, input.authorized.actorId, current.document.revision, 'revision-overflow');
      return {
        ok: false,
        code: 'REVISION_OVERFLOW',
        reason: 'revision-overflow',
        message: 'settings revision is exhausted',
        currentRevision: current.document.revision,
      };
    }

    const revision = current.document.revision + 1;
    const updatedAt = this.iso(nowMs);
    let written: CanonicalSettingsWriteResult;
    try {
      written = await this.deps.repository.write({
        expectedRevision: current.document.revision,
        file: {
          schemaVersion: 2,
          revision,
          updatedAt,
          settings: resolved.settings,
        },
      });
    } catch {
      written = { ok: false, code: 'WRITE_FAILED', message: 'settings writer failed' };
    }

    if (!written.ok) {
      const currentRevision = typeof written.currentRevision === 'number' ? written.currentRevision : current.document.revision;
      if (written.code === 'REVISION_CONFLICT') {
        this.emit(input.kind, 'conflict', nowMs, input.authorized.actorId, currentRevision, 'revision-conflict');
        const latest = await this.loadCurrent();
        if (latest.ok) {
          return conflictFailure(input.expectedRevision, latest.document, 'required');
        }
        return {
          ok: false,
          code: 'REVISION_CONFLICT',
          reason: 'revision-conflict',
          message: written.message,
          currentRevision,
        };
      }
      this.emit(input.kind, 'error', nowMs, input.authorized.actorId, currentRevision, written.code.toLowerCase());
      return {
        ok: false,
        code: written.code,
        reason: written.code.toLowerCase(),
        message: written.message,
        currentRevision,
      };
    }

    const conflictResolved = input.conflictAction === 'merge' && conflict ? 'merge' : null;
    this.emit(
      input.kind,
      'ok',
      nowMs,
      input.authorized.actorId,
      written.revision,
      conflictResolved ?? (input.preserved.length > 0 ? 'destination-preserved' : null),
    );
    return {
      ok: true,
      revision: written.revision,
      updatedAt: written.updatedAt,
      settings: resolved.settings,
      operation: input.operation,
      conflictResolved,
      preserved: input.preserved,
      lockRelease: written.lockRelease ?? 'released',
    };
  }

  async readSettings(context: SettingsAuthorizationContext): Promise<SettingsReadResult> {
    const nowMs = this.nowMs();
    const auth = this.authorize('settings-read', context);
    if (!auth.ok) return this.deniedRead('DENIED', auth.reason, nowMs, 'settings-read');
    const current = await this.loadCurrent();
    if (!current.ok) {
      this.emit('settings-read', 'error', nowMs, auth.actorId, null, current.reason);
      return {
        ok: false,
        code: current.code,
        reason: current.reason,
        message: current.message,
      };
    }
    this.emit(
      'settings-read',
      current.migratedFrom ? 'migrated' : 'ok',
      nowMs,
      auth.actorId,
      current.document.revision,
      current.migratedFrom ? 'schema-1-migrated' : null,
    );
    return {
      ok: true,
      exists: current.exists,
      revision: current.document.revision,
      updatedAt: current.document.updatedAt,
      settings: current.document.settings,
      migratedFrom: current.migratedFrom,
      needsMigration: current.migratedFrom !== null,
    };
  }

  async saveSettings(input: SettingsSaveInput): Promise<SettingsWriteResult> {
    const nowMs = this.nowMs();
    const auth = this.authorize('settings-write', input.context);
    if (!auth.ok) {
      this.emit('settings-written', 'denied', nowMs, null, null, auth.reason);
      return {
        ok: false,
        code: 'DENIED',
        reason: auth.reason,
        message: 'owner local session is not authorized',
      };
    }
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      this.emit('settings-written', 'error', nowMs, auth.actorId, null, 'invalid-expected-revision');
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'invalid-expected-revision',
        message: 'expectedRevision must be a safe non-negative integer',
      };
    }
    const validated = validateLocalSettings(input.settings);
    if (!validated.ok) {
      this.emit('settings-written', 'error', nowMs, auth.actorId, null, validated.reason);
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: validated.reason,
        message: 'settings input is not valid',
      };
    }
    const conflictAction = input.conflictAction ?? 'fail';
    if (!['fail', 'reload', 'merge'].includes(conflictAction)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'invalid-conflict-action',
        message: 'conflictAction must be fail, reload or merge',
      };
    }
    if (conflictAction === 'merge' && (!Array.isArray(input.dirtyPaths) || input.dirtyPaths.length === 0)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'dirty-paths-required',
        message: 'explicit merge requires dirtyPaths',
      };
    }
    const incoming = validated.settings;
    return this.commit({
      authorized: { context: input.context, actorId: auth.actorId },
      operation: 'settings-write',
      kind: 'settings-written',
      expectedRevision: input.expectedRevision,
      conflictAction,
      preserved: [],
      resolve: (current) => {
        if (conflictAction !== 'merge') return { ok: true, settings: incoming };
        const merged = mergeSettingsForConflict(current, incoming, input.dirtyPaths ?? []);
        return merged.ok ? merged : { ok: false, reason: merged.reason };
      },
    });
  }

  async importSettings(input: SettingsImportInput): Promise<SettingsWriteResult> {
    const nowMs = this.nowMs();
    const auth = this.authorize('settings-import', input.context);
    if (!auth.ok) {
      this.emit('settings-imported', 'denied', nowMs, null, null, auth.reason);
      return {
        ok: false,
        code: 'DENIED',
        reason: auth.reason,
        message: 'owner local session is not authorized',
      };
    }
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'invalid-expected-revision',
        message: 'expectedRevision must be a safe non-negative integer',
      };
    }
    const parsed = parsePortableSettingsExport(input.portable);
    if (!parsed.ok) {
      this.emit('settings-imported', 'error', nowMs, auth.actorId, null, parsed.reason);
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: parsed.reason,
        message: 'portable settings are not valid',
      };
    }
    const conflictAction = input.conflictAction ?? 'fail';
    if (!['fail', 'reload', 'merge'].includes(conflictAction)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'invalid-conflict-action',
        message: 'conflictAction must be fail, reload or merge',
      };
    }
    return this.commit({
      authorized: { context: input.context, actorId: auth.actorId },
      operation: 'settings-import',
      kind: 'settings-imported',
      expectedRevision: input.expectedRevision,
      conflictAction,
      preserved: ['machine'],
      resolve: (current) => ({ ok: true, settings: applySections(current, parsed.sections) }),
    });
  }

  async restoreSettings(input: SettingsRestoreInput): Promise<SettingsWriteResult> {
    const nowMs = this.nowMs();
    const auth = this.authorize('settings-restore', input.context);
    if (!auth.ok) {
      this.emit('settings-restored', 'denied', nowMs, null, null, auth.reason);
      return {
        ok: false,
        code: 'DENIED',
        reason: auth.reason,
        message: 'owner local session is not authorized',
      };
    }
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'invalid-expected-revision',
        message: 'expectedRevision must be a safe non-negative integer',
      };
    }
    const parsed = parseSettingsBackup(input.backup);
    if (!parsed.ok) {
      this.emit('settings-restored', 'error', nowMs, auth.actorId, null, parsed.reason);
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: parsed.reason,
        message: 'settings backup is not valid',
      };
    }
    const conflictAction = input.conflictAction ?? 'fail';
    if (!['fail', 'reload', 'merge'].includes(conflictAction)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        reason: 'invalid-conflict-action',
        message: 'conflictAction must be fail, reload or merge',
      };
    }
    // `parsed.backup.sections.machine` is validated but deliberately ignored:
    // destination machine values win.
    const { machine: _machine, ...sections } = parsed.backup.sections;
    return this.commit({
      authorized: { context: input.context, actorId: auth.actorId },
      operation: 'settings-restore',
      kind: 'settings-restored',
      expectedRevision: input.expectedRevision,
      conflictAction,
      preserved: ['machine'],
      resolve: (current) => ({ ok: true, settings: applySections(current, sections) }),
    });
  }

  private async readOrcaTopic(
    topic: OrcaReadTopic,
    context: SettingsAuthorizationContext,
    operation: SettingsOperation,
    kind: SettingsToolsEventKind,
  ): Promise<OrcaReadResult> {
    const nowMs = this.nowMs();
    const auth = this.authorize(operation, context);
    if (!auth.ok) return this.deniedOrca(auth.reason, nowMs, kind);

    let capability: OrcaReadCapability | null;
    try {
      capability = this.deps.orcaCapability.issue({ context, topic, nowMs });
    } catch {
      capability = null;
    }
    if (!capability || !capabilityMatches(capability, context, topic, nowMs)) {
      return this.deniedOrca('capability-denied', nowMs, kind);
    }
    let checked = false;
    try {
      checked = this.deps.orcaCapability.check({ capability, context, topic, nowMs });
    } catch {
      checked = false;
    }
    if (!checked) return this.deniedOrca('capability-denied', nowMs, kind);

    const cacheKey = `${context.machineId}:${topic}`;
    try {
      const raw = await this.deps.orcaSource.read({ topic, capability, nowMs });
      const sanitized = sanitizeOrcaReadData(raw);
      if (!sanitized.ok) {
        return this.staleOrError(topic, cacheKey, sanitized.reason, nowMs, auth.actorId, kind);
      }
      const snapshot: OrcaSnapshot = deepFreeze({
        schemaVersion: 1 as const,
        topic,
        status: 'fresh' as const,
        source: 'orca-local-read' as const,
        observedAt: this.iso(nowMs),
        attemptedAt: this.iso(nowMs),
        staleReason: null,
        data: sanitized.value,
      });
      this.lastGood.set(cacheKey, snapshot);
      this.emit(kind, 'ok', nowMs, auth.actorId, null, null);
      return { ok: true, snapshot };
    } catch {
      return this.staleOrError(topic, cacheKey, 'source-unavailable', nowMs, auth.actorId, kind);
    }
  }

  private staleOrError(
    topic: OrcaReadTopic,
    cacheKey: string,
    reason: string,
    nowMs: number,
    actorId: string,
    kind: SettingsToolsEventKind,
  ): OrcaReadResult {
    const lastGood = this.lastGood.get(cacheKey);
    if (lastGood) {
      const stale: OrcaSnapshot = deepFreeze({
        ...lastGood,
        status: 'stale' as const,
        attemptedAt: this.iso(nowMs),
        staleReason: reason,
      });
      this.emit(kind, 'stale', nowMs, actorId, null, reason);
      return { ok: true, snapshot: stale };
    }
    this.emit(kind, 'error', nowMs, actorId, null, reason);
    return {
      ok: false,
      code: reason === 'too-large' ? 'SOURCE_INVALID' : 'SOURCE_UNAVAILABLE',
      status: 'error',
      reason,
      data: null,
      attemptedAt: this.iso(nowMs),
    };
  }

  async readOrca(topic: unknown, context: SettingsAuthorizationContext): Promise<OrcaReadResult> {
    if (!isOrcaReadTopic(topic)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        status: 'error',
        reason: 'invalid-topic',
        data: null,
        attemptedAt: this.iso(this.nowMs()),
      };
    }
    return this.readOrcaTopic(topic, context, 'orca-read', 'orca-read');
  }

  async readToolState(context: SettingsAuthorizationContext): Promise<ToolStateResult> {
    return {
      safety: TOOL_EXECUTION_SAFETY,
      read: await this.readOrcaTopic('scheduled-executions', context, 'tool-state-read', 'tool-state-read'),
    };
  }
}

export function createSettingsToolsService(deps: SettingsToolsServiceDeps): SettingsToolsService {
  return new SettingsToolsService(deps);
}

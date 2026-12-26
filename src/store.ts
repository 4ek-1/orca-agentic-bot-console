import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import {
  DEVICE_LAST_USED_THROTTLE_MS,
  PAIRING_CODE_MAX_INPUT_LEN,
  PAIRING_CODE_TTL_MS,
  PASSWORD_MAX_LEN,
  PASSWORD_MIN_LEN,
  RESET_COOLDOWN_MS,
  RESET_MAX_PER_WINDOW,
  RESET_WINDOW_MS,
  SECURITY_AUDIT_MAX_ENTRIES,
  SESSION_REMEMBER_MS,
  SESSION_WEB_MS,
  SOURCE_PATH_FIELDS,
  SettingsCorruptError,
  SetupConflictError,
  type ActiveDepartmentProfile,
  type ActiveProfile,
  type ActiveProfileMeta,
  type DevicesFile,
  type DepartmentMeta,
  type PairedDevicePublic,
  type PairedDeviceRecord,
  type PairingCreateResult,
  type PairingRedeemResult,
  type Profile,
  type ResetPasswordOptions,
  type ResetPasswordResult,
  type SecurityAuditEntry,
  type SessionRecord,
  type SessionsFile,
  type Settings,
  type BackupSettings,
  type OptionsPayload,
  type OwnerCredentialProof,
  type WarningItem,
  type ChangePasswordOptions,
  type ChangePasswordResult,
  type ChangePasswordRollbackStatus,
} from './types';
import {
  assertExplicitSundayThresholdsPatch,
  defaultProfile as buildDefaultProfile,
  isV2Profile,
  isV2Settings,
  migrateProfile,
  migrateSettings,
  defaultSettings,
  validateStoredCredentials,
} from './migration';
import {
  BackupSettingsMigrationError, BackupSettingsStaleError, backupFolderView, backupReceiptMatchesBase,
  decideSettingsUpdate, isBackupEnablementAccepted, rejectBackupFolderFailure,
  resolveLiveBackupProtectedRoots, validateAndAcceptBackupFolder, validateBackupSettings,
  type BackupFolderView, type BackupSettingsPatch, type BackupSettingsRejection,
  type SettingsUpdateDecision, type SettingsUpdateRequest,
} from './oabc-backup-settings';
import type { BackupProtectedRoots, BackupSameDiskProbe } from './oabc-backup-folder';
import {
  evaluateWarnings,
  getAllowedReadRoots,
  resolveModelSlug,
  sanitizeOptionsPayload,
  validateAllowedReadPath,
  validateProfile,
  validateProfileInput,
} from './policy';
import {
  assertContainedPath,
  isContainedPath,
  listContainedDirectory,
  listContainedDirectoryStrict,
  PathContainmentError,
  readContainedFile,
  readContainedFileBuffer,
  readContainedFileSync,
} from './path-containment';
import type { QuotaPolicyV1 } from './quota-policy';
import {
  PROJECT_BINDINGS_FILE,
  PROJECT_BINDINGS_LOCK_FILE,
  PROJECT_BINDINGS_SCHEMA_VERSION,
  QUOTA_POLICY_FILE,
  QUOTA_POLICY_LOCK_FILE,
  QUOTA_POLICY_QUARANTINE_PREFIX,
  defaultQuotaPolicySnapshot,
  deepFreeze,
  deriveReserveProviderDisplay,
  isValidBindingId,
  normalizeProjectBinding,
  parseProjectBindingsFile,
  parseQuotaPolicyFile,
  projectBindingKey,
  validateQuotaPolicyForWrite,
  type EffectiveProfileBlockedReason,
  type EffectiveProfileResolution,
  type ProjectBinding,
  type ProjectBindingsMutationResult,
  type ProjectBindingsSnapshot,
  type QuotaPolicySnapshot,
  type QuotaPolicyWriteInput,
  type QuotaPolicyWriteResult,
} from './oabc-store';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_CONFUSABLE: Record<string, string> = { O: '0', I: '1', L: '1' };
const SECURITY_AUDIT_FILE = 'security-audit.jsonl';
const SETTINGS_LOCK_FILE = 'settings.lock';
const SERVER_LOCK_FILE = 'server.lock';

type ServerLockFailureReason = 'already-running' | 'lock-corrupt' | 'lock-unavailable';
type ManagedLockAttempt =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ServerLockFailureReason };
type PipeManagedLockAttempt =
  | { readonly ok: true; readonly pipe: net.Server; readonly release: () => Promise<void> }
  | { readonly ok: false; readonly reason: ServerLockFailureReason };
export type AcquireServerOwnershipResult =
  | { readonly ok: true; readonly release: () => Promise<void> }
  | { readonly ok: false; readonly reason: ServerLockFailureReason };
const PENDING_PAIRING_FILE = 'pending-pairing.json';
const UNREADABLE_LOCK_STALE_MS = 5_000;
const MANAGED_LOCK_VERSION = 1;
const LEGACY_PROCESS_QUERY_TIMEOUT_MS = 3_000;

export function isUnsupportedLockHardLinkError(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'EOPNOTSUPP' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'EISDIR';
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

class SettingsLockTimeoutError extends Error {
  constructor(lockName = SETTINGS_LOCK_FILE, recordDamaged = false) {
    super(recordDamaged
      ? `${lockName} มีระเบียนเสียหายหรืออ่าน/ตรวจสอบไม่ได้ จึงปฏิเสธการเขียน; ปิด Orca Console และ backend ทุกตัวก่อน แล้วลบเฉพาะไฟล์ ${lockName} หลังยืนยันว่าไม่มี writer ทำงาน`
      : lockName === SETTINGS_LOCK_FILE
        ? 'หมดเวลารอ settings.lock (อาจมีการบันทึกตามปกติ); ลองใหม่ภายหลัง หากยังยืนยัน lock ไม่ได้ ให้ปิด Orca Console และ backend ทุกตัว แล้วตรวจว่าไฟล์ settings.lock เสียหายหรือไม่ก่อนลบเฉพาะไฟล์นี้'
        // L4: the record may be intact and still unusable (an old record whose
        // owner cannot be proved, a reused PID, or a process query that returned
        // nothing), so the recovery covers both that case and a damaged record.
        : `หมดเวลารอ ${lockName}; ตรวจว่ามี writer ทำงานหรือไม่ หากไม่มี ให้ปิด Orca Console และ backend ทุกตัวก่อนลบเฉพาะไฟล์ ${lockName} — ระเบียนอาจเสียหาย หรือระเบียนยังสมบูรณ์แต่พิสูจน์เจ้าของไม่ได้ (เช่น PID ถูกใช้ซ้ำ หรือตรวจเวลาเริ่มโปรเซสไม่ได้)`);
    this.name = 'SettingsLockTimeoutError';
  }
}

interface ManagedLockAcquisition {
  deadline: number;
  queriedLegacyRecords: Set<string>;
}

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function scryptAsync(password: string, salt: string, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey as Buffer);
    });
  });
}

function assertPasswordLength(password: string): void {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LEN || password.length > PASSWORD_MAX_LEN) {
    throw new Error(`รหัสผ่านต้องมี ${PASSWORD_MIN_LEN}..${PASSWORD_MAX_LEN} ตัวอักษร`);
  }
}

function changePasswordFailure(
  code: Exclude<ChangePasswordResult, { ok: true }>['code'],
  message: string,
): ChangePasswordResult {
  return { ok: false, code, message };
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** scrypt แบบ async + ตรวจความยาว 8..128 (ไม่บล็อก event loop) */
export async function hashPasswordAsync(password: string, saltHex?: string): Promise<{ hash: string; salt: string }> {
  assertPasswordLength(password);
  const salt = saltHex ?? randomBytes(16).toString('hex');
  if (!/^[a-f0-9]{32}$/i.test(salt)) throw new Error('ค่า salt ของรหัสผ่านไม่ถูกต้อง');
  const derived = await scryptAsync(password, salt, 64);
  return { hash: derived.toString('hex'), salt };
}

export async function verifyPasswordAsync(password: string, hashHex: string, saltHex: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof hashHex !== 'string' || typeof saltHex !== 'string') return false;
  // ตรวจขอบเขตรหัสผ่านก่อนเรียก scrypt ทุกครั้ง (architecture §1.1.1 ข้อ 4)
  if (password.length < PASSWORD_MIN_LEN || password.length > PASSWORD_MAX_LEN) return false;
  if (!/^[a-f0-9]{128}$/i.test(hashHex) || !/^[a-f0-9]{32}$/i.test(saltHex)) return false;
  const derived = await scryptAsync(password, saltHex, 64);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === derived.length && timingSafeEqual(derived, expected);
}

export function encodeCrockford(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

/** ตัดขีด/ช่องว่าง, ทำเป็นตัวพิมพ์ใหญ่ และแทนตัวอักษรสับสน (O→0, I/L→1) */
export function normalizePairingCode(input: string): string {
  return String(input || '')
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .split('')
    .map((char) => CROCKFORD_CONFUSABLE[char] ?? char)
    .join('');
}

export function formatPairingCode(raw: string): string {
  return raw.match(/.{1,4}/g)?.join('-') ?? raw;
}

/**
 * Windows can report EPERM/EACCES/EBUSY for a rename while an antivirus,
 * indexer or a previous atomic replace still holds the destination handle.
 * Those are transient sharing violations, not policy failures: retry briefly
 * so an atomic quota-policy save never surfaces as an intermittent 500.
 */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function renameWithTransientRetry(
  source: string,
  destination: string,
  rename: (from: string, to: string) => Promise<void> = (from, to) => fsp.rename(from, to),
  attempts = 20,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= attempts || !code || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

function atomicWriteSync(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temp, data, { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temp, file);
}

/** Linux/ext4 component limit used by the portable filename model. */
const MAX_ATOMIC_COMPONENT_BYTES = 255;
const MAX_ATOMIC_TEMP_ATTEMPTS = 8;

/** Longest code-point prefix of `value` whose UTF-8 encoding fits `maxBytes`. */
function utf8Prefix(value: string, maxBytes: number): string {
  let used = 0;
  let prefix = '';
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (used + size > maxBytes) break;
    prefix += character;
    used += size;
  }
  return prefix;
}

/**
 * R14-M1 FIX5 follow-up: an atomic temp basename must obey the same 255-byte
 * component limit as the destination. The plain `<file>.<hex>.tmp` spelling is
 * kept whenever it fits (so ordinary names are unchanged). A long
 * `.rollback-recovery` sidecar — up to 252 bytes on the full-ID fallback — would
 * otherwise produce a 269-byte temp basename. The fallback truncates the base
 * by code point, never splitting a UTF-8 sequence, and appends a digest of the
 * full base plus the random suffix; the temp stays in the destination
 * directory, so the final rename remains an atomic same-directory publication.
 */
function atomicTempPath(file: string): string {
  const directory = path.dirname(file);
  const base = path.basename(file);
  const suffix = `.${randomBytes(6).toString('hex')}.tmp`;
  const direct = `${base}${suffix}`;
  if (Buffer.byteLength(direct, 'utf8') <= MAX_ATOMIC_COMPONENT_BYTES) {
    return path.join(directory, direct);
  }
  const fingerprint = createHash('sha256').update(base, 'utf8').digest('hex').slice(0, 16);
  const tail = `-${fingerprint}${suffix}`;
  const budget = MAX_ATOMIC_COMPONENT_BYTES - Buffer.byteLength(tail, 'utf8');
  // Drop trailing dots/spaces (Windows reinterprets them) and keep a non-empty
  // stem; trimming only shrinks the already bounded prefix.
  const prefix = utf8Prefix(base, budget).replace(/[. ]+$/u, '') || 'tmp';
  return path.join(directory, `${prefix}${tail}`);
}

function readJsonSync(file: string): unknown | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function publicDevice(record: PairedDeviceRecord, currentDeviceId?: string): PairedDevicePublic {
  const device: PairedDevicePublic = {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
    userAgentSummary: record.userAgentSummary,
  };
  if (currentDeviceId) device.isCurrent = record.id === currentDeviceId;
  return device;
}

function validDeviceRecord(raw: unknown): raw is PairedDeviceRecord {
  return isObject(raw)
    && typeof raw.id === 'string' && Boolean(raw.id)
    && typeof raw.name === 'string'
    && typeof raw.tokenHash === 'string' && /^[a-f0-9]{64}$/i.test(raw.tokenHash)
    && typeof raw.createdAt === 'string'
    && typeof raw.lastUsedAt === 'string'
    && typeof raw.userAgentSummary === 'string';
}

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const dataDir = env.DATA_DIR?.trim();
  if (dataDir) return dataDir;
  const orcaDir = env.ORCA_CONSOLE_DATA_DIR?.trim();
  if (orcaDir) return orcaDir;
  return path.resolve('data');
}

function timestampSlug(date: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

function profileSlug(profile: Profile): string {
  return profile.name
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'profile';
}

function profileFileName(profile: Profile): string {
  return `${profileSlug(profile)}-${profile.id.slice(0, 8)}.json`;
}

function normalizedProfileName(name: string): string {
  return name.normalize('NFKC').trim().toLocaleLowerCase();
}

const PROFILE_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** L-Ab: one canonical lower-case UUID form for every comparison and file name. */
export function canonicalProfileId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return PROFILE_ID_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

/** One validation contract: only a canonical UUID layout is a valid profile id. */
export function isValidProfileId(value: unknown): boolean {
  return canonicalProfileId(value) !== '';
}

/**
 * M-2a: canonical persisted content of a profile, excluding activation
 * metadata (`coordinatorProvider`, `sources`, `globalBlocked`, `activatedAt`)
 * and values derived during activation (`resolvedSlug`, `effectiveStrategy`,
 * department `label`/`botName`/`bot`). A saved profile and the active snapshot
 * of the same id must produce the same projection.
 */
function canonicalProfileRevision(raw: unknown): string {
  const profile = migrateProfile(raw);
  const departments: Record<string, unknown> = {};
  for (const key of Object.keys(profile.departments).sort()) {
    const department = profile.departments[key];
    const stripSlug = (choice: any) => {
      if (!isObject(choice)) return choice;
      const { resolvedSlug: _resolvedSlug, ...rest } = choice;
      return rest;
    };
    departments[key] = {
      workers: department.workers.map(stripSlug),
      reviewersEnabled: department.reviewersEnabled,
      reviewers: department.reviewers.map(stripSlug),
      escalation: {
        ...department.escalation,
        escalationWorkers: department.escalation.escalationWorkers.map(stripSlug),
      },
      coordinatorFallback: department.coordinatorFallback,
      swarm: department.swarm,
      autoPick: department.autoPick,
      blocked: department.blocked,
    };
  }
  return JSON.stringify({
    id: profile.id,
    name: profile.name,
    savedAt: typeof profile.savedAt === 'string' && profile.savedAt ? profile.savedAt : null,
    blocked: profile.blocked,
    departments,
  });
}

/** The explicit create marker a Save uses for a profile that does not exist yet. */
export const PROFILE_CREATE_REVISION = 'create';

/**
 * Item 283 G1 review M1: the HMAC material stays server-side. Exported only so
 * tests can prove the content-derived revision is keyed (an unkeyed SHA-256 of
 * this material would reproduce the old name oracle).
 */
export function profileRevisionMaterial(raw: unknown): string {
  return canonicalProfileRevision(raw);
}

/**
 * Item 283 G1: the opaque per-profile revision string returned by profile reads
 * and echoed by Save/Activate/Delete as `expectedRevision`. It is an HMAC-SHA-256
 * over the canonical persisted profile fields (`savedAt` included) with an
 * in-memory server-only key, so a client that sees only an opaque profile name
 * cannot confirm a guessed real name by hashing content. The key is random per
 * Store start: a restart invalidates every open editor once (G2 keeps the draft).
 */
export type ProfileWriteRevision = { expectedRevision: string } | { fixture: true };
/** Activate/Delete also prove the active-selection revision (M2). */
export type ProfileSelectionRevision =
  | { expectedRevision: string; expectedActiveRevision: string }
  | { fixture: true };
/** M3: an Activate reports the selection token committed inside its queue. */
export type ProfileActivationResult = { found: boolean; activated: boolean; activeRevision?: string };

/** An in-memory generation cannot realistically wrap; still stay a safe integer. */
const ACTIVE_SELECTION_MAX_GENERATION = Number.MAX_SAFE_INTEGER - 1;

/**
 * Item 283 G1: a Save/Activate/Delete proved a revision that is no longer
 * current (or a create marker for an id that now exists). Raised under the same
 * per-root profile queue as the write, before any forward mutation.
 */
export class ProfileRevisionConflictError extends Error {
  readonly code = 'PROFILE_REVISION_CONFLICT';
  constructor(readonly currentRevision: string | null, readonly currentActiveRevision?: string) {
    super('PROFILE_REVISION_CONFLICT');
    this.name = 'ProfileRevisionConflictError';
  }
}

/**
 * M-2a: a saved profile and the active snapshot of the same id are one
 * revision only when both carry a real timestamp and their persisted fields
 * match. Two missing timestamps are not equal, and a different blocklist or
 * department choice under the same name/stamp is rejected.
 */
function sameProfileRevision(saved: unknown, active: unknown): boolean {
  const savedAt = isObject(saved) && typeof saved.savedAt === 'string' ? saved.savedAt : '';
  const activeAt = isObject(active) && typeof active.savedAt === 'string' ? active.savedAt : '';
  if (!savedAt || !activeAt || savedAt !== activeAt) return false;
  return canonicalProfileRevision(saved) === canonicalProfileRevision(active);
}

/**
 * M-2b: remove a staged temp file, retrying transient Windows sharing errors.
 * A removal that still fails is surfaced to the caller instead of being
 * swallowed, so an incomplete cleanup is never reported as a clean failure.
 */
export class TempFileCleanupError extends Error {
  readonly code = 'TEMP_CLEANUP_FAILED';
  constructor(readonly originalError: unknown, readonly cleanupError: unknown) {
    super('TEMP_CLEANUP_FAILED');
    this.name = 'TempFileCleanupError';
  }
}

/**
 * R14 startup containment: a legacy pre-v2 migration needs the native
 * handle-relative stager, and the current process has none. This is a bounded
 * startup refusal (fixed message, no path or profile data) raised before any
 * backup directory is created or any live legacy record is rewritten.
 */
export class NativeStagerUnavailableError extends Error {
  readonly code = 'NATIVE_STAGER_UNAVAILABLE';
  constructor() {
    super('NATIVE_STAGER_UNAVAILABLE');
    this.name = 'NativeStagerUnavailableError';
  }
}

/** The configured native stager could not complete the backup publication. */
export class NativeStagingFailedError extends Error {
  readonly code = 'NATIVE_STAGING_FAILED';
  constructor() {
    super('NATIVE_STAGING_FAILED');
    this.name = 'NativeStagingFailedError';
  }
}

/**
 * The stager child was spawned but could not be confirmed dead within the
 * bounded termination wait (for example `kill()` reported EPERM). The startup
 * reports the same bounded `NATIVE_STAGING_FAILED` code, but `settings.lock`
 * must stay held until `exited` settles: releasing it earlier would let another
 * writer run beside a child that may still be writing.
 */
export class NativeStagerUnreapedError extends NativeStagingFailedError {
  constructor(readonly exited: Promise<void>, readonly terminationFailures: number) {
    super();
    this.name = 'NativeStagerUnreapedError';
  }
}

async function unlinkWithTransientRetry(file: string, attempts = 20): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsp.unlink(file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (attempt >= attempts || !code || !TRANSIENT_RENAME_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

/** L-A: the exact display projection the read routes use for a profile name. */
const OPAQUE_PROFILE_NAME_RE = /^Profile \(prof_[a-f0-9]{8}\)/i;

/** M-2: save failed and at least one rollback step failed too. */
export class ProfileRollbackError extends Error {
  constructor(readonly originalError: unknown, message = 'PROFILE_ROLLBACK_FAILED') {
    super(message);
    this.name = 'ProfileRollbackError';
  }
}

/**
 * L-2 (Save stopped before any write): the Save could not establish its exact
 * before-image recovery copy, so it aborted before its first forward mutation.
 * Every live profile/active byte is still the original; unlike
 * `ProfileRollbackError` the caller must not tell the owner that the profile may
 * have been partly changed. The bounded message stays `PROFILE_ROLLBACK_FAILED`
 * for the existing fixed store diagnostic; the class and `code` are what
 * distinguish this outcome.
 */
export class ProfileSaveNotStartedError extends ProfileRollbackError {
  readonly code = 'PROFILE_SAVE_NOT_STARTED';
  constructor(originalError: unknown) {
    super(originalError, 'PROFILE_ROLLBACK_FAILED');
    this.name = 'ProfileSaveNotStartedError';
  }
}

/**
 * R14-M1 FIX4: the Save was refused before publication because an earlier
 * partial rollback still owns an unresolved `<original>.rollback-recovery`
 * snapshot for its target or the active entry. The pending exact before-image
 * is never replaced. The diagnostic is fixed and carries no path or name.
 */
export class ProfileRollbackRecoveryPendingError extends ProfileRollbackError {
  constructor() {
    super({ code: 'ROLLBACK_PENDING' }, 'PROFILE_ROLLBACK_RECOVERY_PENDING');
    this.name = 'ProfileRollbackRecoveryPendingError';
  }
}

/** M-2a: an import failed and at least one restore step failed too. */
export class ImportRollbackError extends Error {
  constructor(readonly originalError: unknown) {
    super('IMPORT_ROLLBACK_FAILED');
    this.name = 'ImportRollbackError';
  }
}

/**
 * A source update could not safely publish the active-profile projection
 * because the existing active record could not be read or validated. Both
 * files are preserved for recovery.
 */
export class ActiveProfileSourceSyncError extends Error {
  readonly code = 'ACTIVE_PROFILE_SOURCE_SYNC_FAILED';
  constructor(readonly originalError?: unknown) {
    super('ACTIVE_PROFILE_SOURCE_SYNC_FAILED');
    this.name = 'ActiveProfileSourceSyncError';
  }
}

function isV2ActiveProfile(raw: unknown): boolean {
  if (!isObject(raw) || raw.schemaVersion !== 2) return false;
  // The snapshot exposes `activeProfile.id` / `.name`; a nested object or a
  // non-string must never serialize into the API response.
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') return false;
  if (typeof raw.coordinatorProvider !== 'string') return false;
  if (!Array.isArray(raw.globalBlocked) || !isObject(raw.departments)) return false;
  return Object.values(raw.departments).every((dept) => isObject(dept)
    && isObject(dept.escalation)
    && (dept.escalation.effectiveStrategy === 'increase_effort' || dept.escalation.effectiveStrategy === 'fallback_list'));
}

/**
 * คิว mutation ของ sessions.json ใช้ร่วมกันทั้งโปรเซสต่อ "โฟลเดอร์จริง" ของ DATA_DIR
 * (ไม่ใช่ต่อ Store instance และไม่ใช่ต่อ spelling ของ path) เพื่อให้หลาย Store ที่ชี้โฟลเดอร์
 * เดียวกัน — เช่น W3 สร้าง Store ในหลาย route หรือผู้ใช้ส่ง path ผ่าน Windows junction/
 * symlink alias — ไม่แย่งกัน read-modify-write แล้วทำให้ token ที่ล็อกอินสำเร็จหายไป
 */
const sessionMutationQueues = new Map<string, Promise<unknown>>();

/**
 * คิว mutation ของ settings.json ใช้ร่วมกันทั้งโปรเซสต่อ "โฟลเดอร์จริง" ของ DATA_DIR
 * (เหมือน sessionMutationQueues) เพื่อให้ read-modify-write ของ settings — โดยเฉพาะ
 * `remoteAccess.mode` — ไม่แย่งกัน: importBackup กับ saveSettings (สลับโหมดระยะไกล)
 * ต้องอ่านค่าโหมด ณ ขณะเขียน ไม่ใช่ค่าที่อ่านไว้ก่อนแล้วถูกสลับแทรกกลางทาง
 */
const settingsMutationQueues = new Map<string, Promise<unknown>>();
/**
 * Fix-1: a profile save must choose and claim its filename inside one critical
 * section per real DATA_DIR. Without this, two concurrent saves can both see the
 * same absent short filename and the later rename replaces the other profile.
 */
const profileMutationQueues = new Map<string, Promise<unknown>>();

/**
 * คีย์คิวจาก realpath ของ DATA_DIR ( junction/symlink alias และตัวพิมพ์ต่างกันต้องได้คีย์เดียว )
 * Exported so the test-only entry point can take the same lock guard a
 * production caller takes without duplicating this rule.
 */
export async function canonicalDataRootKey(root: string): Promise<string> {
  const resolved = path.resolve(root);
  await fsp.mkdir(resolved, { recursive: true });
  const canonical = await fsp.realpath(resolved);
  if (process.platform !== 'win32') return canonical;
  const normalized = path.win32.normalize(canonical).replace(/[\\/]+$/, (tail) => {
    const root = path.win32.parse(canonical).root;
    return tail.length && canonical.length > root.length ? '' : tail;
  });
  if (/^(?:\\\\|\\\\\?\\UNC\\)/i.test(normalized)) {
    throw new Error('UNC data folders cannot use local lock ownership');
  }
  return normalized.toLowerCase();
}

async function getWindowsProcessStartTimeMs(pid: number, timeoutMs: number): Promise<number | null> {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return Date.now() - process.uptime() * 1000 - 1_000;
  const script = `$p=Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Write($p.StartTime.ToUniversalTime().ToFileTimeUtc())`;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length + chunk.length > 1024) {
        child.kill();
        finish(null);
      } else stdout += chunk.toString('utf8');
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (code !== 0 || !/^\d{18,19}$/.test(stdout.trim())) return finish(null);
      try {
        finish(Number(BigInt(stdout.trim()) / 10_000n - 11_644_473_600_000n));
      } catch { finish(null); }
    });
  });
}

function managedOwnerPipePath(canonicalRoot: string, lockName: string): string {
  const hash = sha256Hex(`${canonicalRoot}::managed-owner::${lockName}`).slice(0, 32);
  return `\\\\.\\pipe\\orca-console-owner-${hash}`;
}

async function listenExclusivePipe(pipePath: string): Promise<net.Server | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.unref();
    server.once('error', (error: NodeJS.ErrnoException) => {
      server.close();
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(null);
      else reject(error);
    });
    server.listen({ path: pipePath, exclusive: true }, () => resolve(server));
  });
}

async function closePipe(server: net.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export type SaveSettingsWithOwnerProofResult =
  | { ok: true; settings: Settings }
  | { ok: false; code: 'OWNER_REAUTH_REQUIRED' | 'OWNER_REAUTH_STALE' };

/** Helpers available while `Store.withSettingsMutationGuard` holds the settings lock. */
export interface SettingsMutationGuard {
  /** Read settings inside the guard (same snapshot the commit will build on). */
  read(): Promise<Settings>;
  /** Proof-checked settings commit; does not re-enter the settings queue. */
  commit(
    patch: Partial<Settings>,
    proof: OwnerCredentialProof | null,
    proofRequired: (next: Settings, current: Settings) => boolean,
  ): Promise<SaveSettingsWithOwnerProofResult>;
}

export interface StoreOptions {
  /** บังคับเลือกกลไก lock guard สำหรับทดสอบข้ามแพลตฟอร์มบน Windows CI ('auto' = เลือกตาม OS) */
  lockGuardStrategy?: 'auto' | 'win32-pipe' | 'directory';
  /** กำหนด timeout ของ lock guard (มิลลิวินาที) */
  lockGuardTimeoutMs?: number;
  /**
   * Native handle-relative stager. `undefined` reads `ORCA_CONSOLE_NATIVE_STAGER`;
   * `null` forces "unavailable" for tests. There is no pathname fallback: a
   * startup that needs a pre-v2 backup fails closed without a stager.
   */
  nativeStager?: NativeStagerConfig | null;
  /**
   * Upper bound for one native stager invocation, in milliseconds. The child is
   * killed and reaped before startup reports `NATIVE_STAGING_FAILED`, so a
   * stager that never exits (for example an older executable that does not know
   * `--stage-pre-v2-backup`) cannot hold `settings.lock` forever. Injectable so
   * tests can use a short bound.
   */
  nativeStagerTimeoutMs?: number;
  /**
   * How long a timed-out stager child gets to really exit after the kill
   * attempt(s), in milliseconds. When it is still alive after this bound the
   * startup fails closed and keeps `settings.lock` until the child exits.
   * Injectable so tests can use a short bound.
   */
  nativeStagerKillWaitMs?: number;
  /**
   * Delay between kill attempts during the termination wait, in milliseconds.
   * Injectable so tests do not depend on real process timing.
   */
  nativeStagerKillRetryMs?: number;
  /** Internal test seam: replaces `spawn` for the native stager child. */
  spawnNativeStager?: typeof spawn;
}

/** Default bound for one native stager invocation (startup and backup staging). */
const NATIVE_STAGER_TIMEOUT_MS = 60_000;
/** Default bound for a timed-out stager child to really exit after a kill. */
const NATIVE_STAGER_KILL_WAIT_MS = 5_000;
const NATIVE_STAGER_KILL_RETRY_MS = 100;

/**
 * The Tauri shell points `ORCA_CONSOLE_NATIVE_STAGER` at its own executable,
 * whose `--stage-pre-v2-backup` entry point performs handle-relative creates and
 * publications. A standalone `npm start` must set the same variable to a built
 * Orca Console executable before it can migrate legacy data; otherwise startup
 * fails closed before writing anything.
 */
export interface NativeStagerConfig {
  command: string;
  args: string[];
}

const NATIVE_STAGER_ENV = 'ORCA_CONSOLE_NATIVE_STAGER';

function nativeStagerFromEnv(env: NodeJS.ProcessEnv = process.env): NativeStagerConfig | null {
  const command = env[NATIVE_STAGER_ENV]?.trim();
  if (!command) return null;
  return { command, args: ['--stage-pre-v2-backup'] };
}

/**
 * Stable node identity for a directory that must still be the exact directory
 * checked before staging a pre-v2 backup copy. Size and timestamps are not an
 * identity; a filesystem that does not expose `dev + ino` fails closed. Both
 * values stay decimal text from a bigint stat so values above 2^53 are not
 * narrowed through a JavaScript number or f64 on the native side.
 */
type DirectoryNodeIdentity = { dev: string; ino: string };

function directoryNodeIdentity(stats: fs.BigIntStats): DirectoryNodeIdentity | null {
  if (stats.dev < 0n || stats.ino <= 0n) return null;
  return { dev: stats.dev.toString(), ino: stats.ino.toString() };
}

function sameFilesystemSpelling(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

/**
 * Re-captures a backup directory's identity: containment (canonical path plus
 * no link/reparse component), a real non-link directory, a usable `dev + ino`
 * and a final path that still canonicalises to its own spelling. Any failure
 * throws `PathContainmentError`.
 */
async function stableDirectoryIdentity(root: string, dir: string): Promise<DirectoryNodeIdentity> {
  const resolved = path.resolve(dir);
  if (!(await isContainedPath(root, resolved))) throw new PathContainmentError();
  let stats: fs.BigIntStats;
  try {
    stats = await fsp.lstat(resolved, { bigint: true });
  } catch {
    throw new PathContainmentError();
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new PathContainmentError();
  const identity = directoryNodeIdentity(stats);
  if (!identity) throw new PathContainmentError();
  const canonical = await fsp.realpath(resolved).catch(() => '');
  if (!canonical || !sameFilesystemSpelling(canonical, resolved)) throw new PathContainmentError();
  return identity;
}
export interface UpdateBackupSettingsOptions {
  readonly proof: OwnerCredentialProof | null;
  readonly preflightBase?: BackupSettings;
  readonly resolveProtectedRoots?: (
    candidate: BackupSettings,
  ) => Promise<BackupProtectedRoots | null> | BackupProtectedRoots | null;
  readonly sameDiskProbe?: BackupSameDiskProbe;
}

export type StoreBackupSettingsUpdateResult =
  | { readonly ok: true; readonly settings: BackupSettings; readonly folder: BackupFolderView }
  | ({ readonly ok: false } & BackupSettingsRejection);

function sameBackupFolder(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sameBackupRoots(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((root, index) => root === right[index]);
}

function deriveBackupPatchFromFullObject(
  current: BackupSettings, requested: BackupSettings,
): BackupSettingsPatch {
  const patch: BackupSettingsPatch = {};
  if (requested.enabled !== current.enabled) patch.enabled = requested.enabled;
  if (requested.time !== current.time) patch.time = requested.time;
  if (requested.cadence !== current.cadence) patch.cadence = requested.cadence;
  if (requested.retentionDays !== current.retentionDays) patch.retentionDays = requested.retentionDays;
  if (!sameBackupFolder(requested.folder, current.folder)) patch.folder = requested.folder;
  if (!sameBackupRoots(requested.extraSharedRoots, current.extraSharedRoots)) {
    patch.extraSharedRoots = requested.extraSharedRoots;
  }
  if ((requested.notifyWindowsOnFailure === true) !== (current.notifyWindowsOnFailure === true)) {
    patch.notifyWindowsOnFailure = requested.notifyWindowsOnFailure === true;
  }
  return patch;
}

function backupRejectionFromDecision(
  decision: Extract<SettingsUpdateDecision, { kind: 'reject' }>,
): StoreBackupSettingsUpdateResult {
  return {
    ok: false,
    status: decision.status,
    code: decision.code,
    error: decision.error,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    ...(decision.warnings !== undefined ? { warnings: [...decision.warnings] } : {}),
  };
}

function ownerRejection(code: 'OWNER_REAUTH_REQUIRED' | 'OWNER_REAUTH_STALE'): StoreBackupSettingsUpdateResult {
  return {
    ok: false,
    status: code === 'OWNER_REAUTH_STALE' ? 409 : 403,
    code,
    error: 'owner credential changed; try again',
  };
}

export class Store {
  readonly root: string;
  private settingsCorrupt = false;
  /**
   * Item 283 G1: server-only HMAC key generated in memory when the Store starts.
   * It is never written, logged or returned; a restart therefore invalidates
   * every outstanding profile/selection token (each open editor gets one 409).
   */
  private readonly profileRevisionKey: Buffer = randomBytes(32);
  /**
   * Item 283 G1 M2: in-memory generation of the active selection. It advances
   * under the profile queue on every Activate (even the same id) and on a Delete
   * that clears the selection, so an older token can never match a later state.
   */
  private activeSelectionGeneration = 0;
  private readonly lockGuardStrategy: 'auto' | 'win32-pipe' | 'directory';
  private readonly lockGuardTimeoutMs: number;
  private readonly nativeStager: NativeStagerConfig | null;
  private readonly nativeStagerTimeoutMs: number;
  private readonly nativeStagerKillWaitMs: number;
  private readonly nativeStagerKillRetryMs: number;
  private readonly spawnNativeStager: typeof spawn;
  /**
   * สถานะธุรกรรม changePassword ที่กำลังเพิกถอนอุปกรณ์แบบ bulk อยู่ (null = ไม่มี)
   * ใช้บันทึก id ที่ถูกเพิกถอนรายเครื่องแทรกระหว่างทาง เพื่อไม่ให้ rollback คืนชีพอุปกรณ์นั้น
   */
  private activePasswordChangeRevocation: { snapshot: PairedDeviceRecord[]; tombstoneIds: Set<string> } | null = null;

  constructor(root: string = defaultDataDir(), options: StoreOptions = {}) {
    this.root = path.resolve(root);
    this.lockGuardStrategy = options.lockGuardStrategy ?? 'auto';
    this.lockGuardTimeoutMs = options.lockGuardTimeoutMs ?? 3_000;
    this.nativeStager = options.nativeStager === undefined
      ? nativeStagerFromEnv()
      : options.nativeStager;
    const stagerTimeout = options.nativeStagerTimeoutMs;
    this.nativeStagerTimeoutMs = typeof stagerTimeout === 'number'
      && Number.isFinite(stagerTimeout)
      && stagerTimeout > 0
      ? stagerTimeout
      : NATIVE_STAGER_TIMEOUT_MS;
    const killWait = options.nativeStagerKillWaitMs;
    this.nativeStagerKillWaitMs = typeof killWait === 'number'
      && Number.isFinite(killWait)
      && killWait >= 0
      ? killWait
      : NATIVE_STAGER_KILL_WAIT_MS;
    const killRetry = options.nativeStagerKillRetryMs;
    this.nativeStagerKillRetryMs = typeof killRetry === 'number'
      && Number.isFinite(killRetry)
      && killRetry > 0
      ? killRetry
      : NATIVE_STAGER_KILL_RETRY_MS;
    this.spawnNativeStager = options.spawnNativeStager ?? spawn;
  }

  private file(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  private allowedRoots(): string[] {
    return getAllowedReadRoots(this.root);
  }

  /** M1: keyed opaque revision for one stored profile. */
  profileRevision(raw: unknown): string {
    return `rev-${createHmac('sha256', this.profileRevisionKey)
      .update('profile\n')
      .update(canonicalProfileRevision(raw))
      .digest('hex')
      .slice(0, 32)}`;
  }

  /**
   * M2: advance the in-memory selection generation. Callers hold the profile
   * queue. It is advanced *before* the active-profile write/removal, so a write
   * that fails without proving the old state intact leaves the older token stale
   * (an extra 409) instead of silently accepting it against a changed state.
   */
  private advanceActiveSelectionGeneration(): number {
    this.activeSelectionGeneration = this.activeSelectionGeneration >= ACTIVE_SELECTION_MAX_GENERATION
      ? 1
      : this.activeSelectionGeneration + 1;
    return this.activeSelectionGeneration;
  }

  /**
   * M2: revision of the active *selection*: the active profile id plus the
   * in-memory generation. Profile content changes do not move it, but every
   * Activate (even of the same id), every Delete that clears the selection and
   * every backup import does, so A -> B -> A makes the first A token stale.
   * Missing/corrupt `active-profile.json` reads as "no active id" and never
   * reproduces a token captured for a later selection.
   */
  async activeSelectionRevision(activeId: string | null): Promise<string> {
    return `rev-${createHmac('sha256', this.profileRevisionKey)
      .update('active\n')
      .update(activeId ?? '')
      .update('\n')
      .update(String(this.activeSelectionGeneration))
      .digest('hex')
      .slice(0, 32)}`;
  }

  /** Current active-selection revision (stable when no profile is active). */
  async activeRevision(): Promise<string> {
    const active = await this.activeProfile();
    return this.activeSelectionRevision(active?.id ?? null);
  }

  private async atomicWrite(file: string, data: string): Promise<void> {
    await this.atomicWriteBytes(file, Buffer.from(data, 'utf8'));
  }

  /**
   * M-2b: byte-exact atomic write used by every rollback path. The staged temp
   * file is removed on every failure path, including `writeFile` and the final
   * rename, so a failed save never leaves a `.tmp` behind.
   */
  private async atomicWriteBytes(file: string, data: Buffer): Promise<void> {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    let temp: string | null = null;
    let collisionError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATOMIC_TEMP_ATTEMPTS; attempt += 1) {
      const candidate = atomicTempPath(file);
      try {
        // `wx` keeps creation exclusive: an existing temp belongs to another
        // writer and is never opened, truncated, reused or removed here.
        await fsp.writeFile(candidate, data, { flag: 'wx' });
        temp = candidate;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
          collisionError = error;
          continue; // choose a fresh bounded name instead of failing the save
        }
        try {
          await unlinkWithTransientRetry(candidate);
        } catch (cleanupError) {
          throw new TempFileCleanupError(error, cleanupError);
        }
        throw error;
      }
    }
    if (temp === null) throw collisionError ?? new Error('ATOMIC_TEMP_NAME_UNAVAILABLE');
    try {
      await renameWithTransientRetry(temp, file);
    } catch (error) {
      try {
        await unlinkWithTransientRetry(temp);
      } catch (cleanupError) {
        throw new TempFileCleanupError(error, cleanupError);
      }
      throw error;
    }
  }

  /**
   * Atomic write that keeps the destination inside DATA_DIR. The destination
   * and the freshly created (`wx`) temp file are both re-checked with
   * `isContainedPath` (canonical `realpath` + per-component link/reparse
   * rejection) before the rename. The final `rename(temp, dest)` still goes
   * through a pathname, which is the documented Node.js OS-API boundary; see
   * `docs/handbook/known-issues.md`.
   */
  private async atomicWriteContained(file: string, data: string): Promise<void> {
    const resolvedRoot = path.resolve(this.root);
    const resolvedFile = path.resolve(file);
    if (!(await isContainedPath(resolvedRoot, resolvedFile))) throw new PathContainmentError();
    await fsp.mkdir(path.dirname(resolvedFile), { recursive: true });
    const temp = `${resolvedFile}.${randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(temp, data, { encoding: 'utf8', flag: 'wx' });
    try {
      if (!(await isContainedPath(resolvedRoot, temp))) throw new PathContainmentError();
      if (!(await isContainedPath(resolvedRoot, resolvedFile))) throw new PathContainmentError();
      await renameWithTransientRetry(temp, resolvedFile);
    } catch (error) {
      await fsp.unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Stages every legacy pre-v2 backup copy through the native helper the Tauri
   * shell provides. The helper opens the data root, `backups`, the dated
   * directory and `profiles` once, verifies their identity, then creates each
   * temp file, writes the exact bytes supplied by the verified contained
   * reader, and publishes it relative to those handles. A swap of any path
   * component after anchoring therefore cannot redirect a create or a
   * publication. Publication is per file (no whole-batch rollback): a failure
   * leaves the copies already published in the dated directory and the startup
   * fails closed with every live legacy file untouched.
   */
  private async stageLegacyBackupsNative(
    root: string,
    datedName: string,
    plan: Array<{ source: string; directory: 'root' | 'profiles'; fileName: string }>,
  ): Promise<void> {
    const stager = this.nativeStager;
    if (!stager) throw new NativeStagerUnavailableError();
    const rootIdentity = await stableDirectoryIdentity(root, root);
    const entries: Array<{
      directory: 'root' | 'profiles';
      fileName: string;
      tempName: string;
      contentsHex: string;
    }> = [];
    for (const item of plan) {
      const bytes = await readContainedFileBuffer(root, item.source);
      const destination = path.join(
        root,
        'backups',
        datedName,
        item.directory === 'profiles' ? 'profiles' : '',
        item.fileName,
      );
      entries.push({
        directory: item.directory,
        fileName: item.fileName,
        tempName: path.basename(atomicTempPath(destination)),
        contentsHex: bytes.toString('hex'),
      });
    }
    const manifest = {
      dataDir: path.resolve(root),
      rootDev: rootIdentity.dev,
      rootIno: rootIdentity.ino,
      datedDir: datedName,
      entries,
    };
    await this.runNativeStager(stager, Buffer.from(JSON.stringify(manifest), 'utf8'));
  }

  private async runNativeStager(stager: NativeStagerConfig, manifest: Buffer): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = this.spawnNativeStager(stager.command, stager.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch {
        reject(new NativeStagingFailedError());
        return;
      }
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let captured = 0;
      const capture = (target: Buffer[], chunk: Buffer): void => {
        if (captured >= 64 * 1024) return;
        const room = 64 * 1024 - captured;
        const part = chunk.subarray(0, room);
        target.push(part);
        captured += part.length;
      };
      child.stdout?.on('data', (chunk: Buffer) => capture(stdout, chunk));
      child.stderr?.on('data', (chunk: Buffer) => capture(stderr, chunk));
      // A child that never emitted `spawn` was never created: an `error` event is
      // then a spawn failure. A child that did spawn can report `error` for a
      // signal-delivery failure (for example EPERM); that is not an exit, so it
      // must never be treated as one.
      let spawned = false;
      child.once('spawn', () => { spawned = true; });
      let settled = false;
      let timedOut = false;
      let exited = false;
      let terminationFailures = 0;
      let resolveExit: () => void = () => undefined;
      const exitObserved = new Promise<void>((done) => { resolveExit = done; });
      const markExited = (): void => {
        if (exited) return;
        exited = true;
        resolveExit();
      };
      let timer: NodeJS.Timeout | undefined;
      const finish = (outcome: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        outcome();
      };
      const attemptKill = (): void => {
        try {
          const signalled = child.kill('SIGKILL');
          if (signalled === false && child.exitCode === null && child.signalCode === null) {
            terminationFailures += 1;
          }
        } catch (error) {
          // ESRCH means the OS process is already gone and only the exit event is
          // still pending; any other failure leaves the child possibly running.
          if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') terminationFailures += 1;
        }
      };
      // A stager that never exits must not hold the settings lock forever. Kill
      // it and wait for a real `exit`/`close`; only then report the bounded
      // failure. The timer flips `timedOut` synchronously, so a `close` that
      // races the deadline still reports `NATIVE_STAGING_FAILED`.
      timer = setTimeout(() => {
        timedOut = true;
        void (async () => {
          const deadline = Date.now() + this.nativeStagerKillWaitMs;
          attemptKill();
          while (!exited && Date.now() < deadline) {
            await Promise.race([exitObserved, delay(this.nativeStagerKillRetryMs)]);
            if (!exited) attemptKill();
          }
          if (exited) {
            finish(() => reject(new NativeStagingFailedError()));
            return;
          }
          // The child is still alive after the bounded termination wait. Fail
          // closed: report the failure but keep `settings.lock` held until the
          // child really exits, so a late write never races a released lock.
          finish(() => reject(new NativeStagerUnreapedError(exitObserved, terminationFailures)));
        })();
      }, this.nativeStagerTimeoutMs);
      child.once('exit', markExited);
      child.on('error', () => {
        if (!spawned) {
          // Spawn failure: no OS process exists to wait for.
          markExited();
          finish(() => reject(new NativeStagingFailedError()));
        }
        // A termination error for a spawned child is handled by the retry loop.
      });
      child.on('close', (code) => {
        markExited();
        if (timedOut) {
          finish(() => reject(new NativeStagingFailedError()));
          return;
        }
        let parsed: { ok?: unknown; error?: unknown } | null = null;
        try {
          parsed = JSON.parse(Buffer.concat(stdout).toString('utf8')) as { ok?: unknown; error?: unknown };
        } catch {
          parsed = null;
        }
        if (code === 0 && parsed?.ok === true) {
          finish(resolve);
          return;
        }
        if (parsed?.error === 'PATH_CONTAINMENT') {
          finish(() => reject(new PathContainmentError()));
          return;
        }
        finish(() => reject(new NativeStagingFailedError()));
      });
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(manifest);
    });
  }

  /** สร้างโฟลเดอร์ข้อมูล + migrate v1→v2 โดยสำรองของเดิมลง backups/pre-v2-* ก่อนเขียนทับ (ใต้ settings.lock) */
  async init(): Promise<void> {
    await fsp.mkdir(this.file('profiles'), { recursive: true });
    await this.serializeProfileMutation(() => this.serializeSettingsMutation(async () => {
      const settingsFile = this.file('settings.json');
      let rawSettings: unknown = null;
      let settingsExists = false;
      try {
        rawSettings = JSON.parse(await readContainedFile(this.root, settingsFile));
        settingsExists = true;
      } catch (error) {
        if (error instanceof SettingsCorruptError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          settingsExists = false;
        } else {
          this.settingsCorrupt = true;
          throw new SettingsCorruptError();
        }
      }
      if (settingsExists && !isObject(rawSettings)) {
        this.settingsCorrupt = true;
        throw new SettingsCorruptError();
      }
      if (settingsExists) {
        try {
          validateStoredCredentials(rawSettings);
        } catch {
          this.settingsCorrupt = true;
          throw new SettingsCorruptError();
        }
      }

      const profilesDir = this.file('profiles');
      const profileNames = (await listContainedDirectory(this.root, profilesDir))
        .filter((name) => name.toLowerCase().endsWith('.json'));
      const profileEntries: Array<{ name: string; raw: unknown }> = [];
      for (const name of profileNames) {
        try {
          profileEntries.push({ name, raw: JSON.parse(await readContainedFile(this.root, this.file('profiles', name))) });
        } catch {
          // ไฟล์โปรไฟล์ที่เสียหายไม่บล็อกการเริ่มระบบ — เก็บไว้ให้ผู้ใช้ตรวจเอง
        }
      }

      const activeFile = this.file('active-profile.json');
      let rawActive: unknown = null;
      try {
        rawActive = JSON.parse(await readContainedFile(this.root, activeFile));
      } catch {
        rawActive = null;
      }

      const settingsNeedsMigration = settingsExists && !isV2Settings(rawSettings);
      const profilesNeedMigration = profileEntries.filter((entry) => !isV2Profile(entry.raw));
      const activeNeedsMigration = Boolean(rawActive) && !isV2ActiveProfile(rawActive);
      // Validate every legacy candidate before writing anything. A malformed
      // profile/active ID is skipped with bounded diagnostics and left on disk
      // byte-identical; other valid legacy files still migrate.
      const preparedProfiles: Array<{ name: string; profile: Profile }> = [];
      for (const entry of profilesNeedMigration) {
        try {
          preparedProfiles.push({ name: entry.name, profile: migrateProfile(entry.raw) });
        } catch {
          console.error('legacy_profile_migration_skipped', 'invalid_profile');
        }
      }
      let preparedActive: Profile | null = null;
      if (activeNeedsMigration && isObject(rawActive)) {
        try {
          preparedActive = migrateProfile(rawActive);
        } catch {
          console.error('legacy_active_migration_skipped', 'invalid_profile');
        }
      }

      if (settingsNeedsMigration || preparedProfiles.length || preparedActive) {
        // No pathname fallback exists: without the native handle-relative
        // stager this startup refuses before creating a backup directory or
        // rewriting any live legacy record.
        if (!this.nativeStager) throw new NativeStagerUnavailableError();
        const backupRoot = this.file('backups');
        const datedName = `pre-v2-${timestampSlug(new Date())}`;
        const backupDir = path.join(backupRoot, datedName);
        // Fail closed before creating anything: a symlink/junction/reparse point
        // at the backup root (or at the dated directory) would otherwise let the
        // native helper's create below write outside the approved destination.
        await assertContainedPath(this.root, backupRoot);
        await assertContainedPath(this.root, backupDir);
        const plan: Array<{ source: string; directory: 'root' | 'profiles'; fileName: string }> = [];
        if (settingsNeedsMigration) {
          plan.push({ source: settingsFile, directory: 'root', fileName: 'settings.json' });
        }
        for (const entry of preparedProfiles) {
          plan.push({ source: this.file('profiles', entry.name), directory: 'profiles', fileName: entry.name });
        }
        if (preparedActive) {
          plan.push({ source: activeFile, directory: 'root', fileName: 'active-profile.json' });
        }
        // The Tauri executable creates and publishes every copy relative to
        // verified directory handles: on Windows with handle-relative
        // create/rename/delete, on Linux/Android from an unnamed temp inode.
        // Other POSIX targets fail closed rather than publish through a name.
        // Publication is per file, so a failure can leave the dated directory
        // empty or partially populated; this startup still fails closed.
        await this.stageLegacyBackupsNative(this.root, datedName, plan);
      }

      if (settingsNeedsMigration) {
        await this.atomicWrite(settingsFile, JSON.stringify(migrateSettings(rawSettings), null, 2));
      }
      for (const entry of preparedProfiles) {
        await this.atomicWrite(this.file('profiles', entry.name), JSON.stringify(entry.profile, null, 2));
      }
      if (preparedActive) {
        await this.setActive(preparedActive);
      }
      await this.reconcileActiveThresholdsOnStartup();
    }));
  }

  /**
   * Contained startup reconciliation: when a valid active record carries a
   * missing or stale published source pointer (`optionsPath` or Sunday
   * thresholds; upgrade/interrupted publication), re-render it from validated
   * local settings. Missing or corrupt active files are left for the existing
   * recovery flow. After a validated active record is confirmed consistent (or
   * rewritten), stale source-update recovery sidecars from an interrupted
   * commit or rollback are removed so they cannot refuse the next source update
   * forever.
   */
  private async reconcileActiveThresholdsOnStartup(): Promise<void> {
    try {
      const settings = await this.getSettings();
      const activeFile = this.file('active-profile.json');
      let activeText: string | null = null;
      try {
        activeText = await readContainedFile(this.root, activeFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return;
      }
      if (activeText === null) {
        // Settings were validated and no active projection exists. A stale
        // source-update sidecar cannot protect a missing record; clear it so
        // the next source update is not refused forever.
        await this.clearStartupRecoverySidecars(true);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(activeText);
      } catch {
        return;
      }
      if (!isObject(raw) || !isV2ActiveProfile(raw)) return;
      if (!canonicalProfileId(raw.id)) return;
      const publishedOptionsPath = isObject(raw.sources) && typeof raw.sources.optionsPath === 'string'
        ? raw.sources.optionsPath
        : undefined;
      const publishedThresholdsPath = isObject(raw.sources) && typeof raw.sources.sundayThresholdsPath === 'string'
        ? raw.sources.sundayThresholdsPath
        : undefined;
      // Validate the raw stored record before migration can coerce an
      // out-of-range/invalid field into a default and overwrite the corrupt
      // bytes as if they had been valid. Validation also gates sidecar cleanup
      // even when the published pointers already match settings, so malformed
      // active data never has its recovery sidecars cleared.
      validateProfileInput(raw);
      const profile = migrateProfile(raw);
      validateProfileInput(profile);
      validateProfile(profile);
      const optionsMismatch = publishedOptionsPath !== settings.optionsPath;
      const thresholdsMismatch = publishedThresholdsPath !== settings.sundayThresholdsPath;
      if (optionsMismatch || thresholdsMismatch) {
        // Only an interrupted settings/active publication (its recovery
        // sidecars are still present) owns the stale source pointers and should
        // re-render them from settings. Without sidecars, carried source paths
        // such as those from an active-only import are intentional metadata:
        // preserve them while letting setActive repair a stale thresholds
        // projection. An options-only mismatch without sidecars is not a repair
        // at all, so leave the record byte-for-byte untouched (including
        // activatedAt).
        const hasRecoverySidecars = await this.pendingRollbackRecovery(
          await this.startupRecoveryCandidates(true),
        );
        if (thresholdsMismatch || (optionsMismatch && hasRecoverySidecars)) {
          const meta = this.activeMetadata(raw);
          if (hasRecoverySidecars) delete meta.sources;
          await this.setActive(profile, meta);
        }
      }
      await this.clearStartupRecoverySidecars(true);
    } catch {
      // Contained: leave missing/corrupt active files for their recovery flow.
    }
  }

  /**
   * Remove stale `<file>.rollback-recovery` sidecars for the settings/active
   * source-update pair once startup has validated their live state. Cleanup is
   * best-effort: a refused removal leaves the sidecar for the existing pending
   * guard to report truthfully on the next update.
   */
  private async startupRecoveryCandidates(includeActive: boolean): Promise<string[]> {
    const files = [this.file('settings.json')];
    if (includeActive) files.push(this.file('active-profile.json'));
    const candidates: string[] = [];
    for (const file of files) {
      candidates.push(file);
      try {
        const original = await this.originalSpelling(file);
        if (original !== file) candidates.push(original);
      } catch {
        // Keep the canonical candidate; cleanup remains best-effort.
      }
    }
    return candidates;
  }

  private async clearStartupRecoverySidecars(includeActive: boolean): Promise<void> {
    const recoveries = (await this.startupRecoveryCandidates(includeActive))
      .map((file) => `${file}.rollback-recovery`);
    await this.removeSaveRecoveries(recoveries);
  }

  hasCorruptSettings(): boolean {
    return this.settingsCorrupt;
  }

  /**
   * Reads only the stored owner credential proof (strict, fail-closed on
   * unreadable/corrupt files or malformed credentials) without validating the
   * machine-local backup section. Re-auth and sensitive OABC reads use this so
   * a malformed stored backup config still reaches its typed path-free error
   * instead of failing during credential verification.
   */
  async getOwnerCredentialProof(): Promise<{ passwordHash?: string; passwordSalt?: string }> {
    const text = await readContainedFile(this.root, this.file('settings.json')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    });
    if (text === null) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    }
    if (!isObject(parsed)) {
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    }
    try {
      validateStoredCredentials(parsed);
    } catch {
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    }
    return {
      ...(typeof parsed.passwordHash === 'string' ? { passwordHash: parsed.passwordHash } : {}),
      ...(typeof parsed.passwordSalt === 'string' ? { passwordSalt: parsed.passwordSalt } : {}),
    };
  }

  /** Fail-closed: ไฟล์มีอยู่แต่อ่าน/parse ไม่ได้ → โยน SettingsCorruptError (ห้าม fallback เป็นไร้รหัส) */
  async getSettings(): Promise<Settings> {
    const text = await readContainedFile(this.root, this.file('settings.json')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    });
    if (text === null) return defaultSettings();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    }
    if (!isObject(parsed)) {
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    }
    try {
      validateStoredCredentials(parsed);
    } catch {
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    }
    return migrateSettings(parsed);
  }

  /** ประกอบ Settings ถัดไปจากของเดิม + patch (ใช้ร่วมกันระหว่าง saveSettings และ preflight ของ changePassword) */
  private composeSettings(current: Settings, patch: Partial<Settings>): Settings {
    assertExplicitSundayThresholdsPatch(patch);
    let effectivePatch: Partial<Settings> = patch;
    if (Object.prototype.hasOwnProperty.call(patch, 'backup') && patch.backup !== undefined) {
      const validated = validateBackupSettings(patch.backup);
      if (!validated.ok) throw new Error('backup settings are invalid');
      const acceptedReceipt = isBackupEnablementAccepted(patch.backup);
      if (acceptedReceipt && !backupReceiptMatchesBase(patch.backup, current.backup)) {
        throw new BackupSettingsStaleError();
      }
      const derivedPatch = deriveBackupPatchFromFullObject(current.backup, validated.settings);
      const request: SettingsUpdateRequest = {
        patch: derivedPatch,
        verified: acceptedReceipt ? patch.backup : undefined,
      };
      const decision = decideSettingsUpdate(current.backup, request);
      if (decision.kind === 'reject') throw new Error('backup settings are invalid');
      if (decision.kind === 'require-a1') {
        throw new Error('backup folder has not been accepted by the backup validator');
      }
      effectivePatch = { ...patch, backup: decision.settings };
    }
    return migrateSettings({
      ...current,
      ...effectivePatch,
      auth: { ...current.auth, ...(effectivePatch.auth || {}) },
      server: { ...current.server, ...(effectivePatch.server || {}) },
      remoteAccess: {
        ...current.remoteAccess,
        ...(effectivePatch.remoteAccess || {}),
        tailscaleFunnel: {
          ...current.remoteAccess.tailscaleFunnel,
          ...(effectivePatch.remoteAccess?.tailscaleFunnel || {}),
        },
        tailscaleServe: {
          ...current.remoteAccess.tailscaleServe,
          ...(effectivePatch.remoteAccess?.tailscaleServe || {}),
        },
        cloudflareTunnel: {
          ...current.remoteAccess.cloudflareTunnel,
          ...(effectivePatch.remoteAccess?.cloudflareTunnel || {}),
        },
      },
      desktop: { ...current.desktop, ...(effectivePatch.desktop || {}) },
      globalBlocked: effectivePatch.globalBlocked ?? current.globalBlocked,
    });
  }

  /**
   * ย้ายไดเรกทอรีอย่างปลอดภัยโดย retry เฉพาะ transient EPERM/EACCES/EBUSY บน Windows NTFS
   * เมื่อโปรเซสอื่นเพิ่งเปิดไฟล์ภายในเพื่ออ่านชั่วคราว (ไม่ retry หาก ENOENT)
   */
  private async renameDirectorySafe(src: string, dst: string): Promise<boolean> {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await fsp.rename(src, dst);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return false;
        if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          await new Promise((resolve) => setTimeout(resolve, 10));
          continue;
        }
        return false;
      }
    }
    return false;
  }

  /**
   * จองสิทธิ์ reaper ด้วยไฟล์ claim แบบ monotonic generation (`<pathPrefix>.g<gen>.claim`, `flag: 'wx'`):
   * - สำหรับ published dead owner: `pathPrefix` อยู่ภายใน `guardDir` (`<guardDir>/reap.<instanceId>`)
   * - สำหรับ legacy/ownerless guardDir: `pathPrefix` อยู่นอก `guardDir` (`<lockPath>.guard.uninit`)
   *   เพื่อไม่ให้การสร้าง claim ไปเปลี่ยน `mtime`/`ino` ของ `guardDir` ระหว่างตรวจซ้ำ
   */
  private async claimDirectoryGuardReapAt(
    pathPrefix: string,
    targetKey: string,
  ): Promise<{ claimPath: string; claimBody: string } | null> {
    for (let gen = 1; gen <= 8; gen += 1) {
      const claimPath = `${pathPrefix}.g${gen}.claim`;
      const claimBody = JSON.stringify({
        reaperPid: process.pid,
        reaperToken: randomBytes(8).toString('hex'),
        targetKey,
        gen,
      });
      try {
        await fsp.writeFile(claimPath, claimBody, { flag: 'wx', encoding: 'utf8' });
        return { claimPath, claimBody };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return null;
        if (code !== 'EEXIST') return null;
        const existingRaw = await fsp.readFile(claimPath, 'utf8').catch(() => null);
        if (existingRaw === null) return null;
        try {
          const parsed = JSON.parse(existingRaw);
          if (isObject(parsed) && typeof parsed.reaperPid === 'number') {
            if (isProcessAlive(parsed.reaperPid)) return null;
            continue;
          }
        } catch {
          // ไฟล์ claim อาจกำลังถูกเขียน — ตรวจ grace period ก่อนข้ามไป generation ถัดไป
        }
        const stat = await fsp.stat(claimPath).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > UNREADABLE_LOCK_STALE_MS) continue;
        return null;
      }
    }
    return null;
  }

  private async cleanupOwnReapClaim(claimPath: string, claimBody: string): Promise<void> {
    const current = await fsp.readFile(claimPath, 'utf8').catch(() => null);
    if (current === claimBody) {
      await fsp.rm(claimPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * กู้คืน fallback guard directory ที่ค้างอย่างปลอดภัย:
   * - หากมี owner.json ที่สมบูรณ์ (`{ pid, instanceId }`): ถือว่าค้างเฉพาะเมื่อ `!isProcessAlive(pid)` เท่านั้น
   *   (ห้ามใช้อายุ/mtime ลบ guard ของโปรเซสที่ยังมีชีวิตอยู่เด็ดขาด)
   * - ผูกการลบกับ instanceId เดิมผ่าน `<guardDir>/reap.<instanceId>.g<gen>.claim` แล้วอ่าน owner.json ซ้ำหลังได้ claim
   *   หาก guardDir ถูกแทนที่ด้วย owner ใหม่แล้ว ให้ลบเฉพาะ claim ของตนเองและยกเลิกโดยไม่แตะ guardDir
   * - กรณี legacy/ownerless guardDir (ไม่มี owner.json หรือเสียหาย): รอเกิน UNREADABLE_LOCK_STALE_MS
   *   แล้ววาง claim นอก guardDir (`<lockPath>.guard.uninit.g<gen>.claim`) เพื่อไม่ให้ mtime/ino เปลี่ยน
   *   จากนั้นตรวจซ้ำว่ายังไม่มี valid owner และ mtime/ino เดิมไม่เปลี่ยนก่อนย้ายลบ
   */
  private async tryReapStaleGuardDir(guardDir: string, lockPath: string): Promise<boolean> {
    const ownerPath = path.join(guardDir, 'owner.json');
    const rawOwner = await fsp.readFile(ownerPath, 'utf8').catch(() => null);

    let parsedOwner: { pid: number; instanceId: string } | null = null;
    if (rawOwner !== null) {
      try {
        const parsed = JSON.parse(rawOwner);
        if (
          isObject(parsed)
          && typeof parsed.pid === 'number'
          && typeof parsed.instanceId === 'string'
          && /^[a-z0-9_-]{4,64}$/i.test(parsed.instanceId)
        ) {
          parsedOwner = { pid: parsed.pid, instanceId: parsed.instanceId };
        }
      } catch {
        parsedOwner = null;
      }
    }

    if (parsedOwner) {
      // เจ้าของยังมีชีวิตอยู่: ห้ามลบไม่ว่า guard จะเปิดมานานเท่าไร
      if (isProcessAlive(parsedOwner.pid)) return false;

      await this.beforeStaleGuardReclaim();

      const claim = await this.claimDirectoryGuardReapAt(
        path.join(guardDir, `reap.${parsedOwner.instanceId}`),
        parsedOwner.instanceId,
      );
      if (!claim) return false;

      // ตรวจซ้ำหลังได้ claim ว่า guardDir ยังเป็น instance เดิมที่ตายแล้วจริง (ไม่ถูกแทนที่ด้วย owner ใหม่)
      const recheckRaw = await fsp.readFile(ownerPath, 'utf8').catch(() => null);
      let stillSameDeadInstance = false;
      if (recheckRaw === rawOwner && recheckRaw !== null) {
        stillSameDeadInstance = !isProcessAlive(parsedOwner.pid);
      } else if (recheckRaw !== null) {
        try {
          const recheck = JSON.parse(recheckRaw);
          stillSameDeadInstance = isObject(recheck)
            && recheck.instanceId === parsedOwner.instanceId
            && typeof recheck.pid === 'number'
            && !isProcessAlive(recheck.pid);
        } catch {
          stillSameDeadInstance = false;
        }
      }

      if (!stillSameDeadInstance) {
        await this.cleanupOwnReapClaim(claim.claimPath, claim.claimBody);
        return false;
      }

      const staleDir = `${lockPath}.guard.stale.${randomBytes(4).toString('hex')}`;
      const moved = await this.renameDirectorySafe(guardDir, staleDir);
      if (moved) {
        await fsp.rm(staleDir, { recursive: true, force: true }).catch(() => undefined);
        return true;
      }
      await this.cleanupOwnReapClaim(claim.claimPath, claim.claimBody);
      return false;
    }

    // กรณี legacy/ownerless guardDir (ไม่มี owner.json หรือเสียหาย): ต้องรอพ้น grace period เสมอ
    // และวางไฟล์ claim นอก guardDir เพื่อไม่ให้ mtime/ino ของ guardDir เปลี่ยนแปลงระหว่างตรวจซ้ำ
    const stat = await fsp.stat(guardDir).catch(() => null);
    if (!stat || Date.now() - stat.mtimeMs <= UNREADABLE_LOCK_STALE_MS) return false;
    const observedMtimeMs = stat.mtimeMs;
    const observedIno = stat.ino;

    await this.beforeStaleGuardReclaim();

    const claim = await this.claimDirectoryGuardReapAt(`${lockPath}.guard.uninit`, 'uninit');
    if (!claim) return false;

    try {
      const recheckOwner = await fsp.readFile(ownerPath, 'utf8').catch(() => null);
      let recheckValidOwner = false;
      if (recheckOwner !== null) {
        try {
          const parsed = JSON.parse(recheckOwner);
          recheckValidOwner = isObject(parsed) && typeof parsed.pid === 'number' && typeof parsed.instanceId === 'string';
        } catch {
          recheckValidOwner = false;
        }
      }
      const recheckStat = await fsp.stat(guardDir).catch(() => null);
      if (
        recheckValidOwner
        || !recheckStat
        || recheckStat.mtimeMs !== observedMtimeMs
        || recheckStat.ino !== observedIno
      ) {
        return false;
      }

      const staleDir = `${lockPath}.guard.stale.${randomBytes(4).toString('hex')}`;
      const moved = await this.renameDirectorySafe(guardDir, staleDir);
      if (moved) {
        await fsp.rm(staleDir, { recursive: true, force: true }).catch(() => undefined);
        return true;
      }
      return false;
    } finally {
      await this.cleanupOwnReapClaim(claim.claimPath, claim.claimBody);
    }
  }

  /**
   * รัน critical section ของการตรวจสอบ/ยึด/กู้คืน/ปล่อย lockfile ใต้ guard เดียวกัน:
   * - บน Windows: ใช้ kernel named pipe (`exclusive: true`) ซึ่ง OS จะปลดให้อัตโนมัติทันทีหากโปรเซสตาย
   * - บนแพลตฟอร์มอื่น (fallback directory guard): เตรียม temp dir + `owner.json` (`{ pid, instanceId, createdAt }`)
   *   ให้สมบูรณ์ก่อนแล้ว `rename(stagingDir, guardDir)` แบบ atomic เพื่อไม่ให้สร้าง guardDir ว่างไร้ owner;
   *   ถือว่า published owner ค้างเฉพาะเมื่อ `!isProcessAlive(pid)` และผูก stale recovery กับ `instanceId` เดิม
   *   ส่วน legacy ownerless guardDir วาง claim นอก guardDir เพื่อไม่เปลี่ยน mtime/ino ระหว่างตรวจซ้ำ
   * ทุก contender (ทั้ง acquire, stale recovery และ release) ต้องผ่าน guard เดียวกันเพื่อไม่ให้เกิด TOCTOU
   */
  private async withLockGuard<T>(canonicalRoot: string, lockPath: string, task: () => Promise<T>): Promise<T> {
    const lockName = path.basename(lockPath);
    const deadline = Date.now() + this.lockGuardTimeoutMs;
    const useWin32Pipe = this.lockGuardStrategy === 'win32-pipe'
      || (this.lockGuardStrategy === 'auto' && process.platform === 'win32');

    if (useWin32Pipe) {
      const hash = sha256Hex(`${canonicalRoot}::${lockName}`).slice(0, 32);
      const pipePath = `\\\\.\\pipe\\orca-console-lg-${hash}`;
      let guardServer: net.Server | null = null;
      while (!guardServer) {
        guardServer = await new Promise<net.Server | null>((resolve, reject) => {
          const srv = net.createServer((socket) => socket.destroy());
          srv.unref();
          srv.once('error', (error: NodeJS.ErrnoException) => {
            srv.close();
            if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
              resolve(null);
              return;
            }
            reject(error);
          });
          srv.listen({ path: pipePath, exclusive: true }, () => {
            resolve(srv);
          });
        });
        if (!guardServer) {
          if (Date.now() >= deadline) throw new SettingsLockTimeoutError(lockName);
          await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 10)));
        }
      }
      try {
        return await task();
      } finally {
        await new Promise<void>((resolve) => guardServer!.close(() => resolve()));
      }
    }

    const guardDir = `${lockPath}.guard`;
    const ownerPath = path.join(guardDir, 'owner.json');
    const instanceId = randomBytes(12).toString('hex');
    const ownerRecord = JSON.stringify({
      pid: process.pid,
      instanceId,
      createdAt: Date.now(),
    });
    const stagingDir = `${lockPath}.guard.init.${instanceId}`;
    await fsp.mkdir(stagingDir);
    try {
      await fsp.writeFile(path.join(stagingDir, 'owner.json'), ownerRecord, { flag: 'wx', encoding: 'utf8' });
    } catch (writeError) {
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw writeError;
    }

    let acquired = false;
    try {
      while (!acquired) {
        try {
          await fsp.rename(stagingDir, guardDir);
          acquired = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
            const existsNow = Boolean(await fsp.stat(guardDir).catch(() => null));
            if (!existsNow) {
              // บน Windows NTFS, guardDir อาจถูกเจ้าของเดิมปล่อยไประหว่าง rename() กับ stat()
              // ลอง rename ซ้ำอีกครั้งก่อนถือว่าเป็น permission error จริง
              try {
                await fsp.rename(stagingDir, guardDir);
                acquired = true;
                continue;
              } catch (retryError) {
                const retryCode = (retryError as NodeJS.ErrnoException).code;
                const retryContention = retryCode === 'EEXIST' || retryCode === 'ENOTEMPTY'
                  || ((retryCode === 'EPERM' || retryCode === 'EACCES' || retryCode === 'EBUSY')
                    && Boolean(await fsp.stat(guardDir).catch(() => null)));
                if (!retryContention) throw retryError;
              }
            }
          } else if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
            throw error;
          }
          const reaped = await this.tryReapStaleGuardDir(guardDir, lockPath);
          if (reaped) continue;
          if (Date.now() >= deadline) throw new SettingsLockTimeoutError(lockName);
          await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 15)));
        }
      }
    } finally {
      if (!acquired) {
        await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    try {
      return await task();
    } finally {
      const currentOwner = await fsp.readFile(ownerPath, 'utf8').catch(() => null);
      if (currentOwner === ownerRecord) {
        const releaseDir = `${lockPath}.guard.rel.${instanceId}`;
        const moved = await this.renameDirectorySafe(guardDir, releaseDir);
        if (moved) {
          await fsp.rm(releaseDir, { recursive: true, force: true }).catch(() => undefined);
        } else {
          // Fallback เฉพาะกรณี Windows NTFS มีผู้อ่านเปิด handle ค้างใน guardDir:
          // ยืนยันอีกครั้งว่ายังเป็น ownerRecord ของเรา (PID ยังมีชีวิตจึงไม่มี reaper ยุ่งได้) แล้วลบ owner.json + rmdir
          const recheck = await fsp.readFile(ownerPath, 'utf8').catch(() => null);
          if (recheck === ownerRecord) {
            await fsp.rm(ownerPath, { force: true }).catch(() => undefined);
            for (let attempt = 0; attempt < 20; attempt += 1) {
              try {
                await fsp.rmdir(guardDir);
                break;
              } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (code === 'ENOENT') break;
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
            }
          }
        }
      }
    }
  }

  /**
   * B1: internal stale-guard reclaim boundary. It is an inert no-op in the
   * production build; the test-only entry point may instrument this method so a
   * reap race stays deterministic. There is no constructor option, HTTP route
   * or IPC command to it.
   */
  private async beforeStaleGuardReclaim(): Promise<void> {}

  /**
   * ยึด lockfile หนึ่งครั้งใต้ withLockGuard:
   * - ถ้ายังไม่มีไฟล์: สร้างแบบ `wx` แล้วคืน `true`
   * - ถ้ามีไฟล์อยู่: ตรวจว่าเจ้าของตายแล้ว (stale) หรือไม่ ใต้ guard เดียวกัน
   *   - ถ้าเจ้าของยังมีชีวิต: คืน `false` โดยไม่แตะไฟล์
   *   - ถ้าเจ้าของตายแล้ว: ตรวจซ้ำว่าเนื้อหาไม่เปลี่ยน ลบแล้วสร้าง lock ของเราทันทีใน guard เดียวกัน
   */
  private async tryAcquireManagedLockOnce(
    canonicalRoot: string,
    lockPath: string,
    lockBody: string,
    acquisition?: ManagedLockAcquisition,
  ): Promise<ManagedLockAttempt> {
    return this.withLockGuard(canonicalRoot, lockPath, async () => {
      try {
        await fsp.writeFile(lockPath, lockBody, { flag: 'wx', encoding: 'utf8' });
        return { ok: true };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          // Windows can report EPERM/EACCES/EBUSY while the previous owner is
          // deleting or releasing this exact file. That is transient
          // contention, not a permission failure: let the caller retry.
          if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
            return { ok: false, reason: 'lock-unavailable' };
          }
          throw error;
        }
      }

      let raw: string;
      try {
        raw = await fsp.readFile(lockPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          try {
            await fsp.writeFile(lockPath, lockBody, { flag: 'wx', encoding: 'utf8' });
            return { ok: true };
          } catch (retryError) {
            const retryCode = (retryError as NodeJS.ErrnoException).code;
            if (retryCode === 'EEXIST' || retryCode === 'EPERM' || retryCode === 'EACCES' || retryCode === 'EBUSY') {
              return { ok: false, reason: 'already-running' };
            }
            throw retryError;
          }
        }
        return { ok: false, reason: 'lock-unavailable' };
      }

      let isStale = false;
      let corrupt = false;
      try {
        const parsed = JSON.parse(raw);
        if (isObject(parsed) && typeof parsed.pid === 'number') {
          isStale = !isProcessAlive(parsed.pid);
        } else {
          corrupt = true;
          const stat = await fsp.stat(lockPath).catch(() => null);
          isStale = Boolean(stat && Date.now() - stat.mtimeMs > UNREADABLE_LOCK_STALE_MS);
        }
      } catch {
        corrupt = true;
        const stat = await fsp.stat(lockPath).catch(() => null);
        isStale = Boolean(stat && Date.now() - stat.mtimeMs > UNREADABLE_LOCK_STALE_MS);
      }

      if (!isStale) return { ok: false, reason: corrupt ? 'lock-corrupt' : 'already-running' };

      // Revalidate และแทนที่ lock ภายใน guard เดียวกัน (ไม่มีช่องว่างระหว่างลบกับสร้างใหม่)
      const current = await fsp.readFile(lockPath, 'utf8').catch(() => null);
      if (current !== raw) return { ok: false, reason: 'already-running' };
      await fsp.rm(lockPath, { force: true });
      try {
        await fsp.writeFile(lockPath, lockBody, { flag: 'wx', encoding: 'utf8' });
        return { ok: true };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
          return { ok: false, reason: 'already-running' };
        }
        throw error;
      }
    });
  }

  private async releaseManagedLock(canonicalRoot: string, lockPath: string, lockBody: string): Promise<void> {
    await this.withLockGuard(canonicalRoot, lockPath, async () => {
      const current = await fsp.readFile(lockPath, 'utf8').catch(() => null);
      if (current === lockBody) {
        await fsp.rm(lockPath, { force: true }).catch(() => undefined);
      }
    }).catch(async () => {
      const current = await fsp.readFile(lockPath, 'utf8').catch(() => null);
      if (current === lockBody) {
        await fsp.rm(lockPath, { force: true }).catch(() => undefined);
      }
    });
  }

  private async writeLockRecord(lockPath: string, lockBody: string, replace: boolean): Promise<boolean> {
    const tempPath = `${lockPath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
    try {
      handle = await fsp.open(tempPath, 'wx', 0o600);
      await handle.writeFile(lockBody, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await this.beforeLockRecordPublish();
      if (replace) {
        await fsp.rename(tempPath, lockPath);
        return true;
      }
      await fsp.link(tempPath, lockPath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!replace && code === 'EEXIST') return false;
      if (!replace && isUnsupportedLockHardLinkError(code)) {
        throw new Error('Orca could not create the hard link required for safe lock publication. Check the data folder permissions and filesystem support; a local NTFS volume is required.');
      }
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') return false;
      throw error;
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  /** Internal publication boundary. Test builds may instrument this method without a production option. */
  private async beforeLockRecordPublish(): Promise<void> {}

  private async queryLegacyProcessStartTime(pid: number, timeoutMs: number): Promise<number | null> {
    return getWindowsProcessStartTimeMs(pid, timeoutMs);
  }

  private async removeAbandonedLockTemps(lockPath: string): Promise<void> {
    const directory = path.dirname(lockPath);
    const prefix = `${path.basename(lockPath)}.`;
    const names = await fsp.readdir(directory).catch(() => [] as string[]);
    await Promise.all(names
      .filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'))
      .map((name) => fsp.rm(path.join(directory, name), { force: true }).catch(() => undefined)));
  }

  /** Windows ownership: short guard -> unique OS pipe -> durable compatibility record. */
  private async tryAcquirePipeManagedLockOnce(
    canonicalRoot: string,
    lockPath: string,
    lockBody: string,
    acquisition?: ManagedLockAcquisition,
  ): Promise<PipeManagedLockAttempt> {
    if (process.platform !== 'win32') return { ok: false, reason: 'lock-unavailable' };
    let pipe: net.Server | null = null;
    try {
      const attempt = await this.withLockGuard(canonicalRoot, lockPath, async (): Promise<ManagedLockAttempt> => {
        pipe = await listenExclusivePipe(managedOwnerPipePath(canonicalRoot, path.basename(lockPath)));
        if (!pipe) return { ok: false, reason: 'already-running' };
        await this.removeAbandonedLockTemps(lockPath);
        let raw: string | null = null;
        let stat: fs.Stats | null = null;
        try {
          raw = await fsp.readFile(lockPath, 'utf8');
          stat = await fsp.stat(lockPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            return { ok: false, reason: 'lock-unavailable' };
          }
        }

        let replace = false;
        if (raw !== null) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return { ok: false, reason: 'lock-corrupt' };
          }
          if (!isObject(parsed) || typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || !stat) {
            return { ok: false, reason: 'lock-corrupt' };
          }
          if (parsed.lockVersion !== undefined) {
            if (parsed.lockVersion !== MANAGED_LOCK_VERSION || parsed.lockName !== path.basename(lockPath)) {
              return { ok: false, reason: 'lock-corrupt' };
            }
            replace = true; // the exclusive matching pipe proves the marked owner is gone
          } else {
            if (isProcessAlive(parsed.pid)) {
              const recordTime = path.basename(lockPath) === SERVER_LOCK_FILE ? parsed.startedAt : parsed.createdAt;
              if (typeof recordTime !== 'number' || !Number.isFinite(recordTime) || recordTime <= 0 || recordTime > Date.now()) {
                return { ok: false, reason: 'lock-corrupt' };
              }
              const recordKey = sha256Hex(`${raw}\n${stat.mtimeMs}`);
              if (acquisition && acquisition.queriedLegacyRecords.has(recordKey)) {
                return { ok: false, reason: 'already-running' };
              }
              acquisition?.queriedLegacyRecords.add(recordKey);
              const remainingMs = acquisition
                ? Math.min(LEGACY_PROCESS_QUERY_TIMEOUT_MS, acquisition.deadline - Date.now())
                : Math.min(LEGACY_PROCESS_QUERY_TIMEOUT_MS, this.lockGuardTimeoutMs);
              const processStart = await this.queryLegacyProcessStartTime(parsed.pid, remainingMs);
              if (processStart === null || processStart <= stat.mtimeMs || processStart <= recordTime) {
                return { ok: false, reason: 'already-running' };
              }
            }
            replace = true;
          }
        }
        return await this.writeLockRecord(lockPath, lockBody, replace)
          ? { ok: true }
          : { ok: false, reason: 'already-running' };
      });
      if (!attempt.ok) {
        if (pipe) await closePipe(pipe);
        return { ok: false, reason: attempt.reason };
      }
      if (!pipe) throw new Error('Managed lock pipe was not retained');
      const heldPipe = pipe as net.Server;
      return {
        ok: true,
        pipe: heldPipe,
        release: async () => {
          try { await this.releaseManagedLock(canonicalRoot, lockPath, lockBody); }
          finally { await closePipe(heldPipe); }
        },
      };
    } catch {
      if (pipe) await closePipe(pipe);
      return { ok: false, reason: 'lock-unavailable' };
    }
  }

  /**
   * จองสิทธิ์การใช้งานโฟลเดอร์ข้อมูลแบบ exclusive ผ่าน `<DATA_DIR>/server.lock`:
   * - เซิร์ฟเวอร์ (`startServerV2`) ถือ lock นี้ตลอดเวลาที่ทำงานอยู่
   * - คำสั่งรีเซ็ตออฟไลน์ (`reset-password-cli`) ต้องถือ lock นี้ก่อนรีเซ็ต และจะปฏิเสธหากเซิร์ฟเวอร์ยังทำงานอยู่
   * - การสร้างและกู้คืน stale lockfile ถูก serialize ใต้ OS guard เดียวกัน (`withLockGuard`)
   */
  private async tryAcquireServerLockAttempt(owner: 'server' | 'reset-cli'): Promise<AcquireServerOwnershipResult> {
    try {
      await fsp.mkdir(this.root, { recursive: true });
      const canonicalRoot = await canonicalDataRootKey(this.root);
      const lockPath = this.file(SERVER_LOCK_FILE);
      const lockBody = JSON.stringify({
        pid: process.pid,
        token: randomBytes(8).toString('hex'),
        owner,
        startedAt: Date.now(),
        lockVersion: MANAGED_LOCK_VERSION,
        lockName: SERVER_LOCK_FILE,
      });
      const acquisition: ManagedLockAcquisition = { deadline: Date.now() + this.lockGuardTimeoutMs, queriedLegacyRecords: new Set() };
      let pipeLock: { pipe: net.Server; release: () => Promise<void> } | null = null;
      if (process.platform === 'win32') {
        const pipeAttempt = await this.tryAcquirePipeManagedLockOnce(canonicalRoot, lockPath, lockBody, acquisition);
        if (!pipeAttempt.ok) return { ok: false, reason: pipeAttempt.reason };
        pipeLock = { pipe: pipeAttempt.pipe, release: pipeAttempt.release };
      } else {
        const managedAttempt = await this.tryAcquireManagedLockOnce(canonicalRoot, lockPath, lockBody);
        if (!managedAttempt.ok) return { ok: false, reason: managedAttempt.reason };
      }

      let released = false;
      const syncCleanup = () => {
        if (released) return;
        released = true;
        try {
          if (fs.readFileSync(lockPath, 'utf8') === lockBody) {
            fs.rmSync(lockPath, { force: true });
          }
        } catch {
          // ข้ามหากไฟล์ถูกลบไปแล้ว
        }
      };
      process.once('exit', syncCleanup);

      return {
        ok: true,
        release: async () => {
          if (released) return;
          released = true;
          process.removeListener('exit', syncCleanup);
          if (pipeLock) await pipeLock.release();
          else await this.releaseManagedLock(canonicalRoot, lockPath, lockBody);
        },
      };
    } catch {
      return { ok: false, reason: 'lock-unavailable' };
    }
  }

  private async tryAcquireServerLock(owner: 'server' | 'reset-cli'): Promise<(() => Promise<void>) | null> {
    const result = await this.tryAcquireServerLockAttempt(owner);
    return result.ok ? result.release : null;
  }

  acquireServerOwnership(): Promise<(() => Promise<void>) | null> {
    return this.tryAcquireServerLock('server');
  }

  /** Detailed ownership variant used to distinguish contention from corrupt lock data. */
  acquireServerOwnershipStatus(): Promise<AcquireServerOwnershipResult> {
    return this.tryAcquireServerLockAttempt('server');
  }

  acquireOfflineResetOwnership(): Promise<(() => Promise<void>) | null> {
    return this.tryAcquireServerLock('reset-cli');
  }

  /** Cross-process settings lock: Windows uses a held OS pipe; other platforms retain the legacy guard. */
  private async withSettingsLock<T>(task: () => Promise<T>): Promise<T> {
    await fsp.mkdir(this.root, { recursive: true });
    const canonicalRoot = await canonicalDataRootKey(this.root);
    const lockPath = this.file(SETTINGS_LOCK_FILE);
    const lockToken = randomBytes(8).toString('hex');
    const lockBody = JSON.stringify({
      pid: process.pid, token: lockToken, createdAt: Date.now(),
      lockVersion: MANAGED_LOCK_VERSION, lockName: SETTINGS_LOCK_FILE,
    });
    const acquisition: ManagedLockAcquisition = { deadline: Date.now() + this.lockGuardTimeoutMs, queriedLegacyRecords: new Set() };
    let acquired = false;
    let pipeLock: { pipe: net.Server; release: () => Promise<void> } | null = null;
    while (Date.now() < acquisition.deadline && !acquired) {
      if (process.platform === 'win32') {
        const pipeAttempt = await this.tryAcquirePipeManagedLockOnce(canonicalRoot, lockPath, lockBody, acquisition);
        pipeLock = pipeAttempt.ok ? { pipe: pipeAttempt.pipe, release: pipeAttempt.release } : null;
        acquired = pipeAttempt.ok;
      } else {
        acquired = (await this.tryAcquireManagedLockOnce(canonicalRoot, lockPath, lockBody)).ok;
      }
      if (!acquired) {
        const remainingMs = acquisition.deadline - Date.now();
        if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(20, remainingMs)));
      }
    }
    if (!acquired) throw new SettingsLockTimeoutError(SETTINGS_LOCK_FILE);
    let retainedUntil: Promise<void> | null = null;
    try {
      return await task();
    } catch (error) {
      // Fail closed: a spawned stager that could not be confirmed dead may still
      // be writing. Keep `settings.lock` until it really exits; releasing now
      // would let another settings writer race that child.
      if (error instanceof NativeStagerUnreapedError) retainedUntil = error.exited;
      throw error;
    } finally {
      if (retainedUntil) {
        void retainedUntil
          .then(() => pipeLock ? pipeLock.release() : this.releaseManagedLock(canonicalRoot, lockPath, lockBody))
          .catch(() => undefined);
      } else {
        if (pipeLock) await pipeLock.release();
        else await this.releaseManagedLock(canonicalRoot, lockPath, lockBody);
      }
    }
  }

  /** Cross-process lock for the auxiliary stores, using the same Windows pipe proof as settings.lock. */
  private async withDataLock<T>(lockName: string, task: () => Promise<T>): Promise<T> {
    await fsp.mkdir(this.root, { recursive: true });
    const canonicalRoot = await canonicalDataRootKey(this.root);
    const lockPath = this.file(lockName);
    const lockBody = JSON.stringify({
      pid: process.pid, token: randomBytes(8).toString('hex'), createdAt: Date.now(),
      lockVersion: MANAGED_LOCK_VERSION, lockName,
    });
    let acquired = false;
    let pipeLock: { pipe: net.Server; release: () => Promise<void> } | null = null;
    const acquisition: ManagedLockAcquisition = { deadline: Date.now() + this.lockGuardTimeoutMs, queriedLegacyRecords: new Set() };
    while (Date.now() < acquisition.deadline && !acquired) {
      if (process.platform === 'win32') {
        const pipeAttempt = await this.tryAcquirePipeManagedLockOnce(canonicalRoot, lockPath, lockBody, acquisition);
        pipeLock = pipeAttempt.ok ? { pipe: pipeAttempt.pipe, release: pipeAttempt.release } : null;
        acquired = pipeAttempt.ok;
      } else {
        acquired = (await this.tryAcquireManagedLockOnce(canonicalRoot, lockPath, lockBody)).ok;
      }
      if (!acquired) {
        const remainingMs = acquisition.deadline - Date.now();
        if (remainingMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(20, remainingMs)));
      }
    }
    if (!acquired) throw new SettingsLockTimeoutError(lockName, await this.isManagedLockRecordDamaged(lockPath, lockName));
    try {
      return await task();
    } finally {
      if (pipeLock) await pipeLock.release();
      else await this.releaseManagedLock(canonicalRoot, lockPath, lockBody);
    }
  }

  private async isManagedLockRecordDamaged(lockPath: string, lockName: string): Promise<boolean> {
    let raw: string;
    try {
      raw = await fsp.readFile(lockPath, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    let record: unknown;
    try { record = JSON.parse(raw); } catch { return true; }
    if (!isObject(record) || typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0) return true;
    if (record.lockVersion !== undefined
      && (record.lockVersion !== MANAGED_LOCK_VERSION || record.lockName !== lockName)) return true;
    if (record.lockVersion === undefined
      && (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt) || record.createdAt <= 0)) return true;
    return false;
  }

  /** ตรวจ allowed read paths ของ settings (โยน error โดยยังไม่เขียนอะไร) */
  private assertSettingsPathsAllowed(settings: Settings): void {
    const roots = this.allowedRoots();
    for (const candidate of [settings.optionsPath, settings.sundayThresholdsPath, settings.sundayLatestReadingPath]) {
      if (candidate) validateAllowedReadPath(candidate, roots);
    }
  }

  /**
   * เขียน settings.json แบบ atomic แล้วซิงก์ active-profile. Source updates that
   * change the active thresholds binding commit settings + active together with
   * before-images and roll back on failure; other resyncs stay best effort.
   * Caller must hold the profile queue before the settings queue.
   */
  private async writeSettingsAndSync(nextSettings: Settings, currentSettings: Settings): Promise<void> {
    const settingsFile = this.file('settings.json');
    const activeFile = this.file('active-profile.json');
    const thresholdsChanged = nextSettings.sundayThresholdsPath !== currentSettings.sundayThresholdsPath;
    const optionsPathChanged = nextSettings.optionsPath !== currentSettings.optionsPath;

    let activeSnapshot: Buffer | null = null;
    let activeReadFailed = false;
    try {
      activeSnapshot = await this.captureFileBytes(activeFile);
    } catch {
      activeReadFailed = true;
    }

    let activeRaw: unknown = null;
    let activeUsable = false;
    let bindingDiffers = false;
    if (activeSnapshot !== null) {
      try {
        activeRaw = JSON.parse(activeSnapshot.toString('utf8'));
      } catch {
        activeRaw = null;
      }
      if (isObject(activeRaw) && isV2ActiveProfile(activeRaw) && canonicalProfileId(activeRaw.id)) {
        activeUsable = true;
        const published = isObject(activeRaw.sources) && typeof activeRaw.sources.sundayThresholdsPath === 'string'
          ? activeRaw.sources.sundayThresholdsPath
          : undefined;
        bindingDiffers = published !== nextSettings.sundayThresholdsPath;
      }
    }
    const strongCommit = thresholdsChanged || optionsPathChanged || bindingDiffers;

    if (!strongCommit) {
      await this.atomicWrite(settingsFile, JSON.stringify(nextSettings, null, 2));
      await this.syncActiveProfileBestEffort({ refreshSources: true });
      return;
    }

    if (activeReadFailed || (activeSnapshot !== null && !activeUsable)) {
      throw new ActiveProfileSourceSyncError();
    }

    let profile: Profile | null = null;
    let meta: ActiveProfileMeta = {};
    if (activeSnapshot !== null) {
      try {
        // Validate the raw stored active record before migration can coerce an
        // out-of-range/invalid field into a default and overwrite the corrupt
        // bytes as if they had been valid.
        validateProfileInput(activeRaw);
        profile = migrateProfile(activeRaw);
        validateProfileInput(profile);
        validateProfile(profile);
        meta = this.activeMetadata(activeRaw);
        delete meta.sources;
      } catch (error) {
        throw new ActiveProfileSourceSyncError(error);
      }
    }

    const settingsSnapshot = await this.captureFileBytes(settingsFile);
    const settingsOriginalFile = settingsSnapshot === null ? settingsFile : await this.originalSpelling(settingsFile);
    const activeOriginalFile = activeSnapshot === null ? activeFile : await this.originalSpelling(activeFile);
    const recoveryCandidates = [settingsFile, settingsOriginalFile, activeFile, activeOriginalFile];
    if (await this.pendingRollbackRecovery(recoveryCandidates)) {
      throw new ProfileRollbackRecoveryPendingError();
    }
    const recoveryStages: Array<{ originalFile: string; bytes: Buffer }> = [];
    if (settingsSnapshot !== null) {
      recoveryStages.push({ originalFile: settingsOriginalFile, bytes: settingsSnapshot });
    }
    if (activeSnapshot !== null) {
      recoveryStages.push({ originalFile: activeOriginalFile, bytes: activeSnapshot });
    }
    const stagedRecoveries = await this.stageSaveRecoveries(recoveryStages);
    try {
      await this.atomicWrite(settingsFile, JSON.stringify(nextSettings, null, 2));
      if (profile !== null) await this.setActive(profile, meta);
    } catch (error) {
      const rolledBack = await this.rollbackProfileWrite({
        targetFile: settingsFile,
        targetOriginalFile: settingsOriginalFile,
        targetSnapshot: settingsSnapshot,
        removed: [],
        activeFile,
        activeOriginalFile,
        activeSnapshot,
        stagedRecoveries,
      });
      if (!rolledBack) throw new ProfileRollbackError(error);
      throw error;
    }
    await this.removeSaveRecoveries(stagedRecoveries);
  }

  async saveSettings(patch: Partial<Settings>): Promise<Settings> {
    return this.serializeProfileAndSettingsMutation(async () => {
      const current = await this.getSettings();
      const next = this.composeSettings(current, patch);
      this.assertSettingsPathsAllowed(next);
      await this.writeSettingsAndSync(next, current);
      return next;
    });
  }

  /**
   * Apply a settings patch only when a previously verified owner proof still
   * matches the credential stored at commit time. `proofRequired` is evaluated
   * against the *resulting* settings under the settings write lock, so a
   * concurrent remote-access switch cannot make a trust/exposure change skip
   * re-auth after the handler's initial read.
   */
  async saveSettingsWithOwnerProof(
    patch: Partial<Settings>,
    proof: OwnerCredentialProof | null,
    proofRequired: (next: Settings, current: Settings) => boolean,
  ): Promise<SaveSettingsWithOwnerProofResult> {
    return this.serializeProfileAndSettingsMutation(() =>
      this.saveSettingsWithOwnerProofCritical(patch, proof, proofRequired),
    );
  }

  /**
   * Hold the serialized settings mutation guard (the same queue + settings.lock
   * used by `changePassword`/`setup`/`saveSettings`) across a multi-step
   * operation. The callback may read the current settings, run an external side
   * effect that depends on the verified credential, and then commit a
   * proof-checked patch before the guard is released.
   *
   * This exists for `/api/remote-access/mode`: a public connector must not be
   * started after the owner credential has rotated. A password change either
   * completes before the guard is acquired (so `commit` reports
   * `OWNER_REAUTH_STALE` before the connector runs) or waits until the guard is
   * released (so the connector and the saved mode always match the credential
   * that was verified). Callbacks must not call other locked store methods.
   */
  async withSettingsMutationGuard<T>(
    task: (guard: SettingsMutationGuard) => Promise<T>,
  ): Promise<T> {
    return this.serializeProfileAndSettingsMutation(() =>
      task({
        read: () => this.getSettings(),
        commit: (patch, proof, proofRequired) =>
          this.saveSettingsWithOwnerProofCritical(patch, proof, proofRequired),
      }),
    );
  }

  async updateBackupSettings(
    request: SettingsUpdateRequest,
    options: UpdateBackupSettingsOptions,
  ): Promise<StoreBackupSettingsUpdateResult> {
    return this.withSettingsMutationGuard(async (guard) => {
      let current: Settings;
      try {
        current = await guard.read();
      } catch (error) {
        if (error instanceof BackupSettingsMigrationError) {
          return {
            ok: false,
            status: 409,
            code: 'backup-settings-invalid',
            error: 'stored backup settings are invalid',
            reason: error.reason,
          };
        }
        throw error;
      }
      const proof = options.proof;
      if (!proof) return ownerRejection('OWNER_REAUTH_REQUIRED');
      if (current.passwordHash !== proof.passwordHash || current.passwordSalt !== proof.passwordSalt) {
        return ownerRejection('OWNER_REAUTH_STALE');
      }
      const requestWithPreflight: SettingsUpdateRequest = options.preflightBase === undefined
        ? request
        : { ...request, preflightBase: options.preflightBase };
      const first = decideSettingsUpdate(current.backup, requestWithPreflight);
      if (first.kind === 'reject') return backupRejectionFromDecision(first);
      let committedSettings: BackupSettings;
      let acceptedWarnings: readonly string[] | undefined;
      if (first.kind === 'require-a1') {
        const candidate = first.candidate;
        const roots = await this.resolveBackupProtectedRoots(candidate, options);
        if (!roots) {
          return {
            ok: false,
            status: 409,
            code: 'folder-required',
            error: 'protected roots are unavailable',
          };
        }
        const accepted = await validateAndAcceptBackupFolder(candidate, {
          protectedRoots: roots,
          confirmCreate: first.confirmCreate,
          sameDiskProbe: options.sameDiskProbe,
          base: current.backup,
        });
        if (!accepted.ok) return { ok: false, ...rejectBackupFolderFailure(accepted.validation) };
        const second = decideSettingsUpdate(current.backup, {
          ...requestWithPreflight,
          verified: accepted.settings,
        });
        if (second.kind === 'reject') return backupRejectionFromDecision(second);
        if (second.kind !== 'accept') {
          return { ok: false, status: 409, code: 'stale', error: 'settings changed; try again', reason: 'stale' };
        }
        committedSettings = second.settings;
        acceptedWarnings = [...accepted.warnings];
      } else {
        committedSettings = first.settings;
      }
      const committed = await guard.commit({ backup: committedSettings }, proof, () => true).catch((error) => {
        if (error instanceof BackupSettingsStaleError) return null;
        throw error;
      });
      if (committed === null) {
        return { ok: false, status: 409, code: 'stale', error: 'settings changed; try again', reason: 'stale' };
      }
      if (!committed.ok) return ownerRejection(committed.code);
      const settings = committed.settings.backup;
      if (settings.folder === null) {
        return {
          ok: true,
          settings,
          folder: { state: 'unset', folder: null, warnings: [...(acceptedWarnings ?? [])] },
        };
      }
      if (acceptedWarnings !== undefined) {
        return {
          ok: true,
          settings,
          folder: { state: 'ok', folder: settings.folder, warnings: [...acceptedWarnings] },
        };
      }
      const roots = await this.resolveBackupProtectedRoots(settings, options);
      const folder = await backupFolderView(settings.folder, roots, options.sameDiskProbe);
      return { ok: true, settings, folder };
    });
  }

  private async resolveBackupProtectedRoots(
    candidate: BackupSettings,
    options: UpdateBackupSettingsOptions,
  ): Promise<BackupProtectedRoots | null> {
    try {
      if (options.resolveProtectedRoots) return await options.resolveProtectedRoots(candidate);
      return resolveLiveBackupProtectedRoots({ extraSharedRoots: candidate.extraSharedRoots });
    } catch {
      return null;
    }
  }

  /** Caller must already hold `serializeSettingsMutation` (in-process queue + settings.lock). */
  private async saveSettingsWithOwnerProofCritical(
    patch: Partial<Settings>,
    proof: OwnerCredentialProof | null,
    proofRequired: (next: Settings, current: Settings) => boolean,
  ): Promise<SaveSettingsWithOwnerProofResult> {
    const current = await this.getSettings();
    const next = this.composeSettings(current, patch);
    this.assertSettingsPathsAllowed(next);
    if (proofRequired(next, current)) {
      if (!proof) return { ok: false, code: 'OWNER_REAUTH_REQUIRED' };
      if (
        current.passwordHash !== proof.passwordHash
        || current.passwordSalt !== proof.passwordSalt
      ) {
        return { ok: false, code: 'OWNER_REAUTH_STALE' };
      }
    }
    await this.writeSettingsAndSync(next, current);
    return { ok: true, settings: next };
  }

  /** Atomic setup: mutex ในโปรเซส + cross-process settings.lock + ตรวจซ้ำใน critical section */
  async setupPasswordAtomic(
    password: string,
    options: { requirePasswordOnPc?: boolean } = {},
  ): Promise<{ passwordHash: string; passwordSalt: string }> {
    assertPasswordLength(password);
    return this.serializeSettingsMutation(() => this.setupPasswordCritical(password, options));
  }

  private async setupPasswordCritical(
    password: string,
    options: { requirePasswordOnPc?: boolean },
  ): Promise<{ passwordHash: string; passwordSalt: string }> {
    const settingsFile = this.file('settings.json');
    let current: Settings;
    const text = await readContainedFile(this.root, settingsFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      this.settingsCorrupt = true;
      throw new SettingsCorruptError();
    });
    if (text === null) {
      current = defaultSettings();
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
        if (!isObject(parsed)) throw new SettingsCorruptError();
        validateStoredCredentials(parsed);
      } catch {
        // ตั้ง flag แบบเดียวกับ getSettings()/init() เพื่อให้ API รายงาน settingsError ได้สม่ำเสมอ
        this.settingsCorrupt = true;
        throw new SettingsCorruptError();
      }
      current = migrateSettings(parsed);
    }
    if (current.passwordHash) throw new SetupConflictError();
    const { hash, salt } = await hashPasswordAsync(password);
    const requirePasswordOnPc = typeof options.requirePasswordOnPc === 'boolean'
      ? options.requirePasswordOnPc
      : current.auth.requirePasswordOnPc;
    const next: Settings = {
      ...current,
      passwordHash: hash,
      passwordSalt: salt,
      auth: { requirePasswordOnPc },
    };
    await this.atomicWrite(settingsFile, JSON.stringify(next, null, 2));
    return { passwordHash: hash, passwordSalt: salt };
  }

  private isValidSecurityAuditEntry(parsed: unknown): parsed is SecurityAuditEntry {
    if (!isObject(parsed)) return false;
    if (typeof parsed.ts !== 'string' || !parsed.ts.trim() || !Number.isFinite(Date.parse(parsed.ts))) return false;
    if (parsed.event !== 'password_reset' && parsed.event !== 'pc_password_policy_changed') return false;
    if (parsed.trigger !== 'tray-dialog' && parsed.trigger !== 'local-cli' && parsed.trigger !== 'pc-http-policy') {
      return false;
    }
    if (parsed.outcome !== 'succeeded' && parsed.outcome !== 'failed' && parsed.outcome !== 'rate_limited') {
      return false;
    }
    return true;
  }

  async readSecurityAudit(options: { strict?: boolean } = {}): Promise<SecurityAuditEntry[]> {
    const strict = options.strict !== false;
    await assertContainedPath(this.root, this.file(SECURITY_AUDIT_FILE));
    const raw = await fsp.readFile(this.file(SECURITY_AUDIT_FILE), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (!raw) return [];
    const entries: SecurityAuditEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        if (strict) throw error;
        continue;
      }
      if (this.isValidSecurityAuditEntry(parsed)) {
        entries.push(parsed);
      } else if (strict) {
        throw new Error('บันทึกความปลอดภัยมีรูปแบบไม่ถูกต้อง');
      }
    }
    return entries;
  }

  /**
   * ตัดขนาด audit ไม่เกิน SECURITY_AUDIT_MAX_ENTRIES (500) บรรทัด โดยรักษา
   * รายการ `password_reset` ที่ `succeeded` และยังอยู่ในหน้าต่าง RESET_WINDOW_MS (15 นาที)
   * ไว้เสมอ ไม่ให้ถูกเหตุการณ์อื่นเบียดหลุดหน้าต่างบังคับใช้ cooldown/rate-limit
   */
  private rotateSecurityAudit(entries: SecurityAuditEntry[], nowMs: number): SecurityAuditEntry[] {
    if (entries.length <= SECURITY_AUDIT_MAX_ENTRIES) return entries;
    const isProtectedSuccess = (entry: SecurityAuditEntry): boolean => {
      if (entry.event !== 'password_reset' || entry.outcome !== 'succeeded') return false;
      const ts = Date.parse(entry.ts);
      return Number.isFinite(ts) && ts <= nowMs && nowMs - ts < RESET_WINDOW_MS;
    };
    const keep = new Set<number>();
    for (let i = entries.length - 1; i >= 0 && keep.size < SECURITY_AUDIT_MAX_ENTRIES; i -= 1) {
      if (isProtectedSuccess(entries[i])) keep.add(i);
    }
    for (let i = entries.length - 1; i >= 0 && keep.size < SECURITY_AUDIT_MAX_ENTRIES; i -= 1) {
      keep.add(i);
    }
    return entries.filter((_, index) => keep.has(index));
  }

  private async persistSecurityAudit(
    existing: SecurityAuditEntry[],
    entry: SecurityAuditEntry,
    nowMs: number,
  ): Promise<void> {
    const bounded = this.rotateSecurityAudit([...existing, entry], nowMs);
    const body = bounded.map((item) => JSON.stringify(item)).join('\n') + '\n';
    await this.atomicWrite(this.file(SECURITY_AUDIT_FILE), body);
  }

  private async appendSecurityAudit(entry: SecurityAuditEntry, nowMs: number = Date.now()): Promise<boolean> {
    try {
      // อ่านแบบ strict เสมอ: ห้ามข้ามบรรทัดเสียแล้วเขียนทับไฟล์เดิม เพื่อคงหลักฐานให้ resetPassword ปฏิเสธแบบ fail-closed
      const existing = await this.readSecurityAudit({ strict: true });
      await this.persistSecurityAudit(existing, entry, nowMs);
      return true;
    } catch {
      return false;
    }
  }

  async setRequirePasswordOnPc(
    requirePasswordOnPc: boolean,
    options: { currentPassword?: string; nowMs?: number } = {},
  ): Promise<
    | { ok: true; settings: Settings; changed: boolean }
    | { ok: false; code: 'INVALID_CURRENT_PASSWORD' | 'PASSWORD_NOT_SET'; message: string }
  > {
    return this.serializeProfileAndSettingsMutation(async () => {
      const current = await this.getSettings();
      const hasPassword = Boolean(current.passwordHash && current.passwordSalt);
      if (requirePasswordOnPc && !hasPassword) {
        return {
          ok: false,
          code: 'PASSWORD_NOT_SET',
          message: 'ยังไม่ได้ตั้งรหัสผ่านสำหรับเครื่องนี้ กรุณาตั้งรหัสผ่านก่อน',
        };
      }
      if (!requirePasswordOnPc && current.auth.requirePasswordOnPc) {
        if (!hasPassword) {
          return {
            ok: false,
            code: 'PASSWORD_NOT_SET',
            message: 'ยังไม่ได้ตั้งรหัสผ่านสำหรับเครื่องนี้ กรุณาตั้งรหัสผ่านก่อนจึงจะปิดการถามรหัสผ่านบนคอมหลักได้',
          };
        }
        const valid = await verifyPasswordAsync(
          options.currentPassword ?? '',
          current.passwordHash!,
          current.passwordSalt!,
        );
        if (!valid) {
          return {
            ok: false,
            code: 'INVALID_CURRENT_PASSWORD',
            message: 'รหัสผ่านปัจจุบันไม่ถูกต้อง',
          };
        }
      }
      if (current.auth.requirePasswordOnPc === requirePasswordOnPc) {
        return { ok: true, settings: current, changed: false };
      }
      const next = this.composeSettings(current, { auth: { requirePasswordOnPc } });
      this.assertSettingsPathsAllowed(next);
      await this.writeSettingsAndSync(next, current);
      const nowMs = options.nowMs ?? Date.now();
      await this.appendSecurityAudit({
        ts: new Date(nowMs).toISOString(),
        event: 'pc_password_policy_changed',
        trigger: 'pc-http-policy',
        outcome: 'succeeded',
        previousRequirePasswordOnPc: current.auth.requirePasswordOnPc,
        newRequirePasswordOnPc: requirePasswordOnPc,
      }, nowMs);
      return { ok: true, settings: next, changed: true };
    });
  }

  /**
   * รีเซ็ตรหัสผ่านบนเครื่องคอมหลักแบบ all-or-nothing (03 §3.4.1, 04 H1-14/H1-15):
   * - ใช้ serializeSettingsMutation + cross-process settings.lock ร่วมกับ changePassword / setup
   * - ล้าง sessions.json ทั้งหมด และไม่แตะ devices.json (คำตัดสินเจ้าของ D5)
   * - คืนค่า auth.requirePasswordOnPc = true เสมอ
   * - Cooldown 60 วิ + ไม่เกิน 3 ครั้งใน 15 นาที ผ่าน security-audit.jsonl
   */
  async resetPassword(options: ResetPasswordOptions): Promise<ResetPasswordResult> {
    try {
      return await this.serializeProfileAndSettingsMutation(() => this.resetPasswordCritical(options));
    } catch (error) {
      if (error instanceof SettingsLockTimeoutError) {
        return {
          ok: false,
          code: 'RESET_LOCK_TIMEOUT',
          message: 'กำลังรอ settings.lock หากมีการบันทึกตามปกติ กรุณารอสักครู่แล้วลองใหม่; หากไม่มี backend ทำงานและยังยืนยัน lock ไม่ได้ ให้ตรวจว่าไฟล์ settings.lock เสียหายหรือไม่ แล้วลบเฉพาะไฟล์นี้หลังยืนยันว่าปิด Orca Console และ backend ทุกตัวแล้ว',
        };
      }
      throw error;
    }
  }

  private async resetPasswordCritical(options: ResetPasswordOptions): Promise<ResetPasswordResult> {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // --- Preflight (ห้ามเขียน settings.json หรือ sessions.json) ---
    const settings = await this.getSettings();

    // Fail-safe: ถ้าอ่านหรือตรวจสอบ security-audit.jsonl ไม่ได้ ห้ามรีเซ็ต (ไม่ยอมข้าม cooldown/limit)
    let auditEntries: SecurityAuditEntry[];
    try {
      auditEntries = await this.readSecurityAudit({ strict: true });
    } catch {
      return {
        ok: false,
        code: 'AUDIT_UNAVAILABLE',
        message: 'ไม่สามารถอ่านบันทึกความปลอดภัย (security-audit.jsonl) ได้ จึงปฏิเสธการรีเซ็ตรหัสผ่านเพื่อความปลอดภัย',
        auditWritten: false,
      };
    }

    const succeededTimestamps = auditEntries
      .filter((entry) => entry.event === 'password_reset' && entry.outcome === 'succeeded')
      .map((entry) => Date.parse(entry.ts))
      .filter((ts) => Number.isFinite(ts) && ts <= nowMs)
      .sort((a, b) => a - b);

    let retryAfterSec = 0;
    if (succeededTimestamps.length > 0) {
      const latest = succeededTimestamps[succeededTimestamps.length - 1];
      if (nowMs - latest < RESET_COOLDOWN_MS) {
        retryAfterSec = Math.max(retryAfterSec, Math.max(1, Math.ceil((latest + RESET_COOLDOWN_MS - nowMs) / 1000)));
      }
      const inWindow = succeededTimestamps.filter((ts) => nowMs - ts < RESET_WINDOW_MS);
      if (inWindow.length >= RESET_MAX_PER_WINDOW) {
        const blocking = inWindow[inWindow.length - RESET_MAX_PER_WINDOW];
        retryAfterSec = Math.max(retryAfterSec, Math.max(1, Math.ceil((blocking + RESET_WINDOW_MS - nowMs) / 1000)));
      }
    }
    if (retryAfterSec > 0) {
      let auditWritten = false;
      try {
        await this.persistSecurityAudit(auditEntries, {
          ts: nowIso,
          event: 'password_reset',
          trigger: options.trigger,
          outcome: 'rate_limited',
          code: 'RESET_RATE_LIMITED',
        }, nowMs);
        auditWritten = true;
      } catch {
        auditWritten = false;
      }
      return {
        ok: false,
        code: 'RESET_RATE_LIMITED',
        message: `รีเซ็ตรหัสผ่านถี่เกินกำหนด กรุณารอ ${retryAfterSec} วินาที แล้วลองใหม่อีกครั้ง`,
        retryAfterSec,
        auditWritten,
      };
    }

    if (!settings.passwordHash && !settings.passwordSalt && settings.auth.requirePasswordOnPc === true) {
      return {
        ok: false,
        code: 'PASSWORD_NOT_SET',
        message: 'ยังไม่ได้ตั้งรหัสผ่านสำหรับเครื่องนี้',
      };
    }

    const { passwordHash: _oldHash, passwordSalt: _oldSalt, ...restSettings } = settings;
    const nextSettings: Settings = {
      ...restSettings,
      auth: { requirePasswordOnPc: true },
    };
    try {
      this.assertSettingsPathsAllowed(nextSettings);
    } catch {
      return {
        ok: false,
        code: 'SETTINGS_INVALID_PATH',
        message: 'ที่อยู่ไฟล์ใน settings.json ไม่ถูกต้องหรืออยู่นอกโฟลเดอร์ที่อนุญาต (รหัสผ่านยังไม่ถูกรีเซ็ต)',
      };
    }

    // Preflight ตรวจ sessions.json และ pending-pairing.json แบบ strict ก่อนแตะ settings.json
    let preflightSessions: { exists: boolean; file: SessionsFile };
    try {
      preflightSessions = await this.readSessionsStrict();
    } catch {
      const auditWritten = await this.appendSecurityAudit({
        ts: nowIso,
        event: 'password_reset',
        trigger: options.trigger,
        outcome: 'failed',
        code: 'SESSIONS_REVOKE_FAILED',
      }, nowMs);
      return {
        ok: false,
        code: 'SESSIONS_REVOKE_FAILED',
        message: 'ไม่สามารถอ่านไฟล์เซสชัน (sessions.json) เพื่อยืนยันการล้างเซสชันได้ (รหัสผ่านยังไม่ถูกรีเซ็ต)',
        auditWritten,
      };
    }

    let previousPendingPairingRaw: string | null = null;
    try {
      await assertContainedPath(this.root, this.file(PENDING_PAIRING_FILE));
      previousPendingPairingRaw = await fsp.readFile(this.file(PENDING_PAIRING_FILE), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const auditWritten = await this.appendSecurityAudit({
          ts: nowIso,
          event: 'password_reset',
          trigger: options.trigger,
          outcome: 'failed',
          code: 'PAIRING_REVOKE_FAILED',
        }, nowMs);
        return {
          ok: false,
          code: 'PAIRING_REVOKE_FAILED',
          message: 'ไม่สามารถอ่านไฟล์รหัสจับคู่ที่ค้างอยู่ (pending-pairing.json) เพื่อยืนยันการยกเลิกได้ (รหัสผ่านยังไม่ถูกรีเซ็ต)',
          auditWritten,
        };
      }
    }

    // --- Commit 1: เขียน settings.json (ลบ hash/salt + คืน requirePasswordOnPc = true) ---
    const previousState = {
      passwordHash: settings.passwordHash,
      passwordSalt: settings.passwordSalt,
      requirePasswordOnPc: settings.auth.requirePasswordOnPc,
    };
    try {
      await this.writeSettingsAndSync(nextSettings, settings);
    } catch {
      const auditWritten = await this.appendSecurityAudit({
        ts: nowIso,
        event: 'password_reset',
        trigger: options.trigger,
        outcome: 'failed',
        code: 'SETTINGS_WRITE_FAILED',
      }, nowMs);
      return {
        ok: false,
        code: 'SETTINGS_WRITE_FAILED',
        message: 'เขียนไฟล์ settings.json ไม่สำเร็จ (รหัสผ่านยังไม่ถูกรีเซ็ต)',
        auditWritten,
      };
    }

    // --- Commit 2: ล้าง sessions.json แบบ strict และยืนยันการเขียนจริง (ไม่แตะ devices.json ตาม D5) ---
    let previousSessions: SessionsFile = preflightSessions.file;
    let revokedSessionCount = 0;
    let sessionsModified = false;
    try {
      const revoked = await this.revokeAllSessionsStrict();
      previousSessions = revoked.previousSessions;
      revokedSessionCount = revoked.revokedCount;
      sessionsModified = revoked.hadFile || revoked.revokedCount > 0;
    } catch {
      const passwordRestored = await this.restoreStoredCredentials(previousState);
      const rollback: ChangePasswordRollbackStatus = {
        passwordRestored,
        devicesRestored: 'not_needed',
        sessionsRestored: 'not_needed',
        pairingRestored: 'not_needed',
        preservedConcurrentRevocations: 0,
        ...(passwordRestored ? {} : { details: ['กู้คืนรหัสผ่านเดิมลง settings.json ไม่สำเร็จ'] }),
      };
      const code = passwordRestored ? 'SESSIONS_REVOKE_FAILED' : 'ROLLBACK_FAILED';
      const auditWritten = await this.appendSecurityAudit({
        ts: nowIso,
        event: 'password_reset',
        trigger: options.trigger,
        outcome: 'failed',
        code,
      }, nowMs);
      if (!passwordRestored) {
        return {
          ok: false,
          code: 'ROLLBACK_FAILED',
          causeCode: 'SESSIONS_REVOKE_FAILED',
          message: 'รีเซ็ตรหัสผ่านไม่สำเร็จ และกู้คืนรหัสผ่านเดิมไม่สำเร็จ กรุณาตรวจสอบ settings.json',
          rollback,
          auditWritten,
        };
      }
      return {
        ok: false,
        code: 'SESSIONS_REVOKE_FAILED',
        causeCode: 'SESSIONS_REVOKE_FAILED',
        message: 'ล้างเซสชันรหัสผ่านเดิมไม่สำเร็จ จึงย้อนรหัสผ่านเดิมกลับแล้ว',
        rollback,
        auditWritten,
      };
    }

    // --- Commit 3: ยืนยันการลบรหัสจับคู่ที่ค้างอยู่ (pending-pairing.json) เป็นส่วนหนึ่งของ transaction ---
    try {
      this.cancelPendingPairing();
    } catch {
      const passwordRestored = await this.restoreStoredCredentials(previousState);
      let sessionsRestored: 'not_needed' | 'restored' | 'failed' = 'not_needed';
      if (sessionsModified) {
        try {
          await this.serializeSessionMutation(() => this.writeSessions(previousSessions));
          sessionsRestored = 'restored';
        } catch {
          sessionsRestored = 'failed';
        }
      }
      const details: string[] = [];
      if (!passwordRestored) details.push('กู้คืนรหัสผ่านเดิมลง settings.json ไม่สำเร็จ');
      if (sessionsRestored === 'failed') details.push('กู้คืนเซสชันเดิมลง sessions.json ไม่สำเร็จ (เซสชันเดิมอาจถูกยกเลิกไปแล้ว)');
      const rollback: ChangePasswordRollbackStatus = {
        passwordRestored,
        devicesRestored: 'not_needed',
        sessionsRestored,
        pairingRestored: 'not_needed',
        preservedConcurrentRevocations: 0,
        ...(details.length > 0 ? { details } : {}),
      };
      const code = !passwordRestored
        ? 'ROLLBACK_FAILED'
        : sessionsRestored === 'failed'
          ? 'ROLLBACK_PARTIAL'
          : 'PAIRING_REVOKE_FAILED';
      const auditWritten = await this.appendSecurityAudit({
        ts: nowIso,
        event: 'password_reset',
        trigger: options.trigger,
        outcome: 'failed',
        code,
      }, nowMs);
      if (!passwordRestored) {
        return {
          ok: false,
          code: 'ROLLBACK_FAILED',
          causeCode: 'PAIRING_REVOKE_FAILED',
          message: sessionsRestored === 'failed'
            ? 'ยกเลิกรหัสจับคู่ที่ค้างอยู่ไม่สำเร็จ และกู้คืนทั้งรหัสผ่านเดิมและเซสชันเดิมไม่สำเร็จ กรุณาตรวจสอบ settings.json และ sessions.json'
            : 'ยกเลิกรหัสจับคู่ที่ค้างอยู่ไม่สำเร็จ และกู้คืนรหัสผ่านเดิมไม่สำเร็จ กรุณาตรวจสอบ settings.json',
          rollback,
          auditWritten,
        };
      }
      if (sessionsRestored === 'failed') {
        return {
          ok: false,
          code: 'ROLLBACK_PARTIAL',
          causeCode: 'PAIRING_REVOKE_FAILED',
          message: 'ยกเลิกรหัสจับคู่ที่ค้างอยู่ไม่สำเร็จ กู้คืนรหัสผ่านเดิมแล้ว แต่กู้คืนเซสชันเดิมใน sessions.json ไม่สำเร็จ (เซสชันเดิมอาจถูกยกเลิกไปแล้ว)',
          rollback,
          auditWritten,
        };
      }
      return {
        ok: false,
        code: 'PAIRING_REVOKE_FAILED',
        causeCode: 'PAIRING_REVOKE_FAILED',
        message: 'ไม่สามารถยกเลิกรหัสจับคู่ที่ค้างอยู่ (pending-pairing.json) ได้ จึงย้อนการรีเซ็ตรหัสผ่านกลับแล้ว',
        rollback,
        auditWritten,
      };
    }

    // --- Commit 4: บันทึก cooldown/audit แบบ durable ใต้ reset lock — ถ้าเขียนไม่ได้ต้อง rollback และปฏิเสธ ---
    try {
      await this.persistSecurityAudit(auditEntries, {
        ts: nowIso,
        event: 'password_reset',
        trigger: options.trigger,
        outcome: 'succeeded',
        revokedSessions: revokedSessionCount,
        pairedDevicesUntouched: true,
        previousRequirePasswordOnPc: previousState.requirePasswordOnPc,
        newRequirePasswordOnPc: true,
      }, nowMs);
    } catch {
      const passwordRestored = await this.restoreStoredCredentials(previousState);
      let sessionsRestored: 'not_needed' | 'restored' | 'failed' = 'not_needed';
      if (sessionsModified) {
        try {
          await this.serializeSessionMutation(() => this.writeSessions(previousSessions));
          sessionsRestored = 'restored';
        } catch {
          sessionsRestored = 'failed';
        }
      }
      let pairingRestored: 'not_needed' | 'restored' | 'failed' = 'not_needed';
      if (previousPendingPairingRaw !== null) {
        try {
          atomicWriteSync(this.file(PENDING_PAIRING_FILE), previousPendingPairingRaw);
          pairingRestored = 'restored';
        } catch {
          pairingRestored = 'failed';
        }
      }
      const details: string[] = [];
      if (!passwordRestored) details.push('กู้คืนรหัสผ่านเดิมลง settings.json ไม่สำเร็จ');
      if (sessionsRestored === 'failed') details.push('กู้คืนเซสชันเดิมลง sessions.json ไม่สำเร็จ (เซสชันเดิมอาจถูกยกเลิกไปแล้ว)');
      if (pairingRestored === 'failed') details.push('กู้คืนรหัสจับคู่เดิมลง pending-pairing.json ไม่สำเร็จ');
      const rollback: ChangePasswordRollbackStatus = {
        passwordRestored,
        devicesRestored: 'not_needed',
        sessionsRestored,
        pairingRestored,
        preservedConcurrentRevocations: 0,
        ...(details.length > 0 ? { details } : {}),
      };
      if (!passwordRestored) {
        return {
          ok: false,
          code: 'ROLLBACK_FAILED',
          causeCode: 'AUDIT_WRITE_FAILED',
          message: sessionsRestored === 'failed'
            ? 'บันทึกประวัติความปลอดภัยไม่สำเร็จ และกู้คืนทั้งรหัสผ่านเดิมและเซสชันเดิมไม่สำเร็จ กรุณาตรวจสอบ settings.json และ sessions.json'
            : 'บันทึกประวัติการรีเซ็ตรหัสผ่านไม่สำเร็จ และกู้คืนรหัสผ่านเดิมไม่สำเร็จ กรุณาตรวจสอบ settings.json',
          rollback,
          auditWritten: false,
        };
      }
      if (sessionsRestored === 'failed' || pairingRestored === 'failed') {
        return {
          ok: false,
          code: 'ROLLBACK_PARTIAL',
          causeCode: 'AUDIT_WRITE_FAILED',
          message: sessionsRestored === 'failed'
            ? 'บันทึกประวัติความปลอดภัยไม่สำเร็จ กู้คืนรหัสผ่านเดิมแล้ว แต่กู้คืนเซสชันเดิมใน sessions.json ไม่สำเร็จ (เซสชันเดิมอาจถูกยกเลิกไปแล้ว)'
            : 'บันทึกประวัติความปลอดภัยไม่สำเร็จ กู้คืนรหัสผ่านและเซสชันเดิมแล้ว แต่กู้คืนรหัสจับคู่ค้างใน pending-pairing.json ไม่สำเร็จ',
          rollback,
          auditWritten: false,
        };
      }
      return {
        ok: false,
        code: 'AUDIT_WRITE_FAILED',
        causeCode: 'AUDIT_WRITE_FAILED',
        message: 'ไม่สามารถบันทึกประวัติความปลอดภัย (security-audit.jsonl) ได้ จึงย้อนการรีเซ็ตรหัสผ่านกลับเพื่อความปลอดภัย',
        rollback,
        auditWritten: false,
      };
    }

    return {
      ok: true,
      revokedSessionCount,
      pairedDevicesUntouched: true,
      previousRequirePasswordOnPc: previousState.requirePasswordOnPc,
      auditWritten: true,
    };
  }

  /**
   * เปลี่ยนรหัสผ่านแบบ all-or-nothing (03 §3.4.1, 04 H1-12):
   * Preflight → Commit 1 (settings.json) → Commit 2 (ล้าง devices.json) → Commit 3 (sessions.json)
   * ถ้า Commit 2/3 ล้มเหลว จะ Rollback แยก try/catch อิสระ: R1 กู้รหัสเดิมก่อนเสมอ
   * แล้ว R2 กู้เฉพาะอุปกรณ์ที่ไม่อยู่ใน tombstone (ไม่คืนชีพอุปกรณ์ที่ถูกเพิกถอนรายเครื่องแทรก)
   * และคืน ChangePasswordResult พร้อมรหัสสาเหตุให้ W3 — ไม่โยน Error เปล่า
   * (ยกเว้น SettingsCorruptError ตอนอ่าน settings.json ซึ่งต้องคงไว้เพื่อ fail-closed 503)
   */
  async changePassword(
    currentPassword: string,
    newPassword: string,
    options: ChangePasswordOptions = {},
  ): Promise<ChangePasswordResult> {
    return this.serializeProfileAndSettingsMutation(() =>
      this.changePasswordCritical(currentPassword, newPassword, options),
    );
  }

  private async changePasswordCritical(
    currentPassword: string,
    newPassword: string,
    options: ChangePasswordOptions,
  ): Promise<ChangePasswordResult> {
    // --- Preflight: ห้ามเขียนไฟล์ใด ---
    const settings = await this.getSettings();
    if (!settings.passwordHash || !settings.passwordSalt) {
      return changePasswordFailure('PASSWORD_NOT_SET', 'ยังไม่ได้ตั้งรหัสผ่านสำหรับเครื่องนี้ กรุณาตั้งรหัสผ่านก่อน');
    }
    if (!(await verifyPasswordAsync(currentPassword, settings.passwordHash, settings.passwordSalt))) {
      return changePasswordFailure('INVALID_CURRENT_PASSWORD', 'รหัสผ่านปัจจุบันไม่ถูกต้อง');
    }
    if (
      typeof newPassword !== 'string'
      || newPassword.length < PASSWORD_MIN_LEN
      || newPassword.length > PASSWORD_MAX_LEN
    ) {
      return changePasswordFailure(
        'INVALID_NEW_PASSWORD',
        `รหัสผ่านใหม่ต้องมี ${PASSWORD_MIN_LEN}..${PASSWORD_MAX_LEN} ตัวอักษร`,
      );
    }
    const { hash, salt } = await hashPasswordAsync(newPassword);
    let next: Settings;
    try {
      next = this.composeSettings(settings, { passwordHash: hash, passwordSalt: salt });
      this.assertSettingsPathsAllowed(next);
    } catch {
      return changePasswordFailure(
        'SETTINGS_INVALID_PATH',
        'ที่อยู่ไฟล์ใน settings.json ไม่ถูกต้องหรืออยู่นอกโฟลเดอร์ที่อนุญาต (รหัสผ่านยังไม่ถูกเปลี่ยน)',
      );
    }
    if (options.revokeDevices) {
      try {
        this.readDevices();
      } catch {
        return changePasswordFailure(
          'DEVICES_READ_FAILED',
          'อ่านไฟล์ devices.json ไม่ได้ จึงยังไม่เพิกถอนอุปกรณ์และยังไม่เปลี่ยนรหัสผ่าน',
        );
      }
    }

    // --- Commit 1: เขียนรหัสใหม่ (ล้มเหลว = ยังไม่ได้แตะ devices/sessions) ---
    const previousCreds = { passwordHash: settings.passwordHash, passwordSalt: settings.passwordSalt };
    try {
      await this.writeSettingsAndSync(next, settings);
    } catch {
      return changePasswordFailure(
        'SETTINGS_WRITE_FAILED',
        'เขียนรหัสผ่านใหม่ลง settings.json ไม่สำเร็จ (รหัสผ่านยังไม่ถูกเปลี่ยน)',
      );
    }

    let devicesRevoked = false;
    let revokedDeviceCount = 0;
    let causeCode: 'DEVICES_REVOKE_FAILED' | 'SESSIONS_REVOKE_FAILED' | null = null;

    try {
      // --- Commit 2: อ่าน devices.json สดใหม่หลัง await แล้วล้าง (ห้ามใช้ snapshot จาก preflight) ---
      if (options.revokeDevices) {
        let fresh: DevicesFile | null = null;
        try {
          fresh = this.readDevices();
        } catch {
          causeCode = 'DEVICES_REVOKE_FAILED';
        }
        if (fresh !== null && causeCode === null) {
          this.activePasswordChangeRevocation = {
            snapshot: fresh.devices.slice(),
            tombstoneIds: new Set<string>(),
          };
          if (fresh.devices.length > 0) {
            try {
              this.writeDevices({ schemaVersion: 1, devices: [] });
              devicesRevoked = true;
              revokedDeviceCount = fresh.devices.length;
            } catch {
              causeCode = 'DEVICES_REVOKE_FAILED';
            }
          }
        }
      }

      // --- Commit 3: ล้างเซสชันรหัสผ่านอื่น (คง token ผู้เรียกถ้าระบุ) ---
      if (causeCode === null) {
        try {
          await this.revokeAllSessionsExcept(options.keepSessionToken);
        } catch {
          causeCode = 'SESSIONS_REVOKE_FAILED';
        }
      }

      if (causeCode === null) return { ok: true, revokedDeviceCount };
      return await this.rollbackPasswordChange(previousCreds, causeCode, devicesRevoked);
    } finally {
      this.activePasswordChangeRevocation = null;
    }
  }

  /** R1 → R2 (try/catch อิสระ) แล้วคืนผลตาม R3 — ห้าม throw ออกไปให้ W3 เดาสาเหตุ */
  private async rollbackPasswordChange(
    previousCreds: { passwordHash?: string; passwordSalt?: string },
    causeCode: 'DEVICES_REVOKE_FAILED' | 'SESSIONS_REVOKE_FAILED',
    devicesRevoked: boolean,
  ): Promise<ChangePasswordResult> {
    const transaction = this.activePasswordChangeRevocation;
    const snapshot = transaction?.snapshot ?? [];
    const tombstones = transaction?.tombstoneIds ?? new Set<string>();
    const details: string[] = [];
    const rollback: ChangePasswordRollbackStatus = {
      passwordRestored: false,
      devicesRestored: 'not_needed',
      preservedConcurrentRevocations: 0,
    };

    // R1 — กู้รหัสผ่านเดิมก่อนเสมอ (independent try/catch)
    try {
      rollback.passwordRestored = await this.restoreStoredCredentials(previousCreds);
    } catch {
      rollback.passwordRestored = false;
    }
    if (!rollback.passwordRestored) details.push('กู้คืนรหัสผ่านเดิมลง settings.json ไม่สำเร็จ');

    // R2 — กู้เฉพาะอุปกรณ์ที่ไม่อยู่ใน tombstone + รวมอุปกรณ์ที่จับคู่เพิ่มระหว่างทาง
    if (devicesRevoked) {
      const restorable = snapshot.filter((device) => !tombstones.has(device.id));
      rollback.preservedConcurrentRevocations = snapshot.length - restorable.length;
      try {
        let current: DevicesFile | null = null;
        try {
          current = this.readDevices();
        } catch {
          current = null;
        }
        const merged = restorable.slice();
        const seen = new Set(merged.map((device) => device.id));
        if (current) {
          for (const device of current.devices) {
            if (tombstones.has(device.id) || seen.has(device.id)) continue;
            merged.push(device);
            seen.add(device.id);
          }
        }
        this.writeDevices({ schemaVersion: 1, devices: merged });
        rollback.devicesRestored = 'restored';
      } catch {
        rollback.devicesRestored = 'failed';
        details.push('กู้คืนรายการอุปกรณ์ที่จับคู่ใน devices.json ไม่สำเร็จ');
      }
    }
    if (details.length > 0) rollback.details = details;

    // R3 — เลือก code จากผล rollback จริง
    if (!rollback.passwordRestored) {
      return {
        ok: false,
        code: 'ROLLBACK_FAILED',
        causeCode,
        message: 'เปลี่ยนรหัสผ่านไม่สำเร็จ และกู้คืนรหัสผ่านเดิมไม่สำเร็จ กรุณาตรวจสอบ settings.json',
        rollback,
      };
    }
    if (rollback.devicesRestored === 'failed') {
      return {
        ok: false,
        code: 'ROLLBACK_PARTIAL',
        causeCode,
        message: 'เปลี่ยนรหัสผ่านไม่สำเร็จ และกู้คืนรายการอุปกรณ์ได้เพียงบางส่วน รหัสผ่านเดิมยังใช้งานได้',
        rollback,
      };
    }
    const message = causeCode === 'DEVICES_REVOKE_FAILED'
      ? 'เพิกถอนอุปกรณ์ที่จับคู่ไม่สำเร็จ จึงย้อนรหัสผ่านเดิมแล้ว'
      : 'ล้างเซสชันรหัสผ่านอื่นไม่สำเร็จ จึงย้อนรหัสผ่านเดิมและอุปกรณ์ที่จับคู่แล้ว';
    return { ok: false, code: causeCode, message, causeCode, rollback };
  }

  /** ย้อน credential เดิมหลัง commit ล้มเหลว — อ่าน settings ล่าสุดแล้วแก้เฉพาะ hash/salt (+ auth policy ถ้ามี) */
  private async restoreStoredCredentials(
    previous: { passwordHash?: string; passwordSalt?: string; requirePasswordOnPc?: boolean },
  ): Promise<boolean> {
    try {
      const current = await this.getSettings();
      const restored: Settings = { ...current };
      if (previous.passwordHash === undefined) delete restored.passwordHash;
      else restored.passwordHash = previous.passwordHash;
      if (previous.passwordSalt === undefined) delete restored.passwordSalt;
      else restored.passwordSalt = previous.passwordSalt;
      if (typeof previous.requirePasswordOnPc === 'boolean') {
        restored.auth = { requirePasswordOnPc: previous.requirePasswordOnPc };
      }
      await this.atomicWrite(this.file('settings.json'), JSON.stringify(restored, null, 2));
      return true;
    } catch {
      return false;
    }
  }

  async options(): Promise<OptionsPayload> {
    const settings = await this.getSettings();
    return this.optionsFromSettings(settings);
  }

  /** Read the options catalog through an already-canonical settings snapshot. */
  private async optionsFromSettings(settings: Settings): Promise<OptionsPayload> {
    const file = validateAllowedReadPath(settings.optionsPath, this.allowedRoots());
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    return sanitizeOptionsPayload(raw);
  }

  async listProfiles(): Promise<Profile[]> {
    const profilesDir = this.file('profiles');
    // `opendir` rejects links/reparse points per entry; each file below is
    // opened through a verified contained handle.
    const names = await listContainedDirectory(this.root, profilesDir);
    const profiles: Profile[] = [];
    for (const name of names.filter((entry) => entry.toLowerCase().endsWith('.json'))) {
      try {
        const raw = JSON.parse(await readContainedFile(this.root, this.file('profiles', name)));
        // L-Ab: every read path returns the canonical lower-case id, including
        // legacy v2 files whose stored id still has upper-case hex.
        profiles.push(migrateProfile(raw));
      } catch {
        // ข้ามไฟล์ที่อ่านไม่ได้
      }
    }
    return profiles;
  }

  /** True when `name` exists and belongs to another id (or cannot be read). */
  private async profileFileOwnedByOther(name: string, id: string): Promise<boolean> {
    try {
      const raw = JSON.parse(await readContainedFile(this.root, this.file('profiles', name)));
      const existing = migrateProfile(raw);
      return existing.id !== id;
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
    }
  }

  /**
   * L-3: a client-supplied id is only checked for shape, and two profiles can
   * share a name slug and the same first 8 id characters. Never let the short
   * `slug-id[0:8].json` target overwrite a file that belongs to another id:
   * fall back to the full id, which is unique. The full-ID fallback is checked
   * for ownership too, and an unreadable file is treated as another owner's so
   * it is never clobbered. Callers run this inside `serializeProfileMutation`.
   */
  private async profileWriteFileName(profile: Profile): Promise<string> {
    const shortName = profileFileName(profile);
    if (!(await this.profileFileOwnedByOther(shortName, profile.id))) return shortName;
    const fullName = `${profileSlug(profile)}-${profile.id}.json`;
    if (await this.profileFileOwnedByOther(fullName, profile.id)) {
      // A foreign/unreadable file already owns even the full-id name: refuse
      // rather than replace another profile.
      throw new Error('ชื่อไฟล์โปรไฟล์ชนกับโปรไฟล์อื่น');
    }
    return fullName;
  }

  /** Serialize profile saves per real DATA_DIR so filename choice and write are atomic together. */
  private async serializeProfileMutation<T>(task: () => Promise<T>): Promise<T> {
    const key = await canonicalDataRootKey(this.root);
    const previous = profileMutationQueues.get(key) ?? Promise.resolve();
    const run = previous.then(() => task(), () => task());
    const tail = run.then(() => undefined, () => undefined);
    profileMutationQueues.set(key, tail);
    void tail.then(() => {
      if (profileMutationQueues.get(key) === tail) profileMutationQueues.delete(key);
    });
    return run;
  }

  /**
   * Item 283 G1 review: the revision CAS runs inside the same per-root profile
   * queue as the write, so two writers that read the same revision cannot both
   * commit. The parameter is mandatory; tests and pure fixtures opt out
   * explicitly with `{ fixture: true }` (L4). No production caller omits it.
   */
  async saveProfile(profile: Profile, options: ProfileWriteRevision): Promise<Profile> {
    return this.serializeProfileMutation(async () => {
      if (!('fixture' in options)) {
        const cleanId = canonicalProfileId(profile?.id);
        if (cleanId) {
          await this.assertProfileRevision(cleanId, options.expectedRevision);
        } else if (options.expectedRevision !== PROFILE_CREATE_REVISION) {
          // L1: a body without an id is a create; any other marker must not
          // silently generate a fresh id.
          throw new ProfileRevisionConflictError(null);
        }
      }
      return this.saveProfileCritical(profile);
    });
  }

  /**
   * The current opaque revision for one profile id (null when the id does not
   * resolve to a readable stored profile). Callers must not treat this as a
   * read-modify-write guard by itself: the mutation methods re-check under the
   * queue.
   */
  async profileRevisionFor(id: string): Promise<string | null> {
    const wantedId = canonicalProfileId(id);
    if (!wantedId) return null;
    const profile = (await this.listProfiles()).find((entry) => entry.id === wantedId) ?? null;
    return profile ? this.profileRevision(profile) : null;
  }

  /**
   * Item 283 G1: reject a stale/missing-base mutation under the profile queue.
   * `PROFILE_CREATE_REVISION` is an explicit create: it conflicts as soon as the
   * id resolves to any stored profile.
   */
  private async assertProfileRevision(id: string, expectedRevision: string): Promise<void> {
    const current = await this.profileRevisionFor(id);
    if (expectedRevision === PROFILE_CREATE_REVISION) {
      if (current !== null) throw new ProfileRevisionConflictError(current);
      return;
    }
    if (current !== expectedRevision) throw new ProfileRevisionConflictError(current);
  }

  /**
   * M-2: activation must make its decision from the same queue-protected read
   * that a concurrent save/import writes through. The caller supplies the
   * catalog validation so a rejected profile is never written as active.
   * Item 283 G1: the profile revision and the active-selection revision (M2)
   * are compared under this same queue before the active snapshot changes.
   */
  async activateProfile(
    id: string,
    validate: (profile: Profile) => Promise<boolean> | boolean,
    options: ProfileSelectionRevision,
  ): Promise<ProfileActivationResult> {
    return this.serializeProfileMutation(async () => {
      const wantedId = canonicalProfileId(id);
      const profile = (await this.listProfiles()).find((entry) => entry.id === wantedId) ?? null;
      if (!profile) return { found: false, activated: false };
      if (!('fixture' in options)) {
        const current = this.profileRevision(profile);
        if (options.expectedRevision === PROFILE_CREATE_REVISION || options.expectedRevision !== current) {
          throw new ProfileRevisionConflictError(current, await this.activeRevision());
        }
        const currentActive = await this.activeRevision();
        if (currentActive !== options.expectedActiveRevision) {
          throw new ProfileRevisionConflictError(current, currentActive);
        }
      }
      if (!(await validate(profile))) return { found: true, activated: false };
      // M2: every successful Activate advances the in-memory generation, even
      // when the same id is selected again, and it advances *before* the write
      // so a failed write never leaves the older token silently valid. M3: the
      // token returned to the caller is read here, still inside the queue, and
      // never re-read after release.
      this.advanceActiveSelectionGeneration();
      await this.setActive(profile);
      return { found: true, activated: true, activeRevision: await this.activeRevision() };
    });
  }

  /**
   * L1: the route's early Save check saw a mismatch, but an in-flight writer may
   * still be holding the queue (its profile file can be visible before its
   * active refresh/rollback). Confirm against the queued store before sending
   * 409, so a rolled-back in-flight token is never exposed or a valid base
   * spuriously rejected. The normal save path still re-checks authoritatively.
   */
  async confirmProfileWriteRevision(id: string | null, expectedRevision: string): Promise<void> {
    return this.serializeProfileMutation(async () => {
      if (!id) {
        if (expectedRevision !== PROFILE_CREATE_REVISION) throw new ProfileRevisionConflictError(null);
        return;
      }
      await this.assertProfileRevision(id, expectedRevision);
    });
  }

  private async saveProfileCritical(profile: Profile): Promise<Profile> {
    // ตรวจค่าที่ส่งเข้ามาก่อน (ห้าม clobber ค่าเกินขอบเขตด้วย default) แล้วค่อย migrate/normalize
    validateProfileInput(profile);
    const clean = migrateProfile({ ...profile, savedAt: new Date().toISOString() });
    validateProfile(clean);
    const filename = await this.profileWriteFileName(clean);
    const files = await listContainedDirectory(this.root, this.file('profiles'));
    for (const name of files.filter((entry) => entry.toLowerCase().endsWith('.json'))) {
      try {
        const existing = migrateProfile(JSON.parse(await readContainedFile(this.root, this.file('profiles', name))));
        if (existing.id !== clean.id && normalizedProfileName(existing.name) === normalizedProfileName(clean.name)) {
          throw new Error('มีชื่อโปรไฟล์นี้แล้ว');
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'มีชื่อโปรไฟล์นี้แล้ว') throw error;
      }
    }
    // M-2: if refreshing the active snapshot fails after the profile file was
    // written, roll the file write (and any duplicate cleanup) back so a caller
    // that saw an error never leaves a newer profile behind. Snapshot the
    // target and the active file before the write.
    const targetFile = this.file('profiles', filename);
    const activeFile = this.file('active-profile.json');
    const targetSnapshot = await this.captureFileBytes(targetFile);
    const activeSnapshot = await this.captureFileBytes(activeFile);
    const targetOriginalFile = await this.originalSpelling(targetFile);
    const activeOriginalFile = await this.originalSpelling(activeFile);
    // M-2: capture every same-id sibling snapshot BEFORE the first write. A
    // contained-read failure here must fail the save with nothing changed.
    const siblingSnapshots: Array<{ file: string; bytes: Buffer }> = [];
    for (const name of files.filter((entry) => entry.toLowerCase().endsWith('.json'))) {
      const siblingFile = this.file('profiles', name);
      // L-Ab/L-Aa: a legacy upper-case id file or a case-only name can be the
      // exact file this save is about to publish. Compare file identity before
      // capturing or deleting a sibling, so the cleanup never removes the file
      // that was just written.
      if (await this.sameFileIdentity(targetFile, siblingFile)) continue;
      const bytes = await this.captureFileBytes(siblingFile);
      if (bytes === null) continue;
      let existing: Profile;
      try {
        existing = migrateProfile(JSON.parse(bytes.toString('utf8')));
      } catch {
        continue; // unreadable/corrupt file: not this profile's provenance
      }
      if (existing.id === clean.id) siblingSnapshots.push({ file: siblingFile, bytes });
    }
    // R14-M1 FIX4: never start a forward publication while an earlier partial
    // rollback still owns an exact recovery copy for this target, the active
    // entry, or a same-id sibling this save would remove. Refusing before the
    // first write keeps the pending snapshot and every live byte untouched, and
    // bounds the number of recovery copies to one per entry. Both possible
    // spellings are checked because a failed spelling rename can leave a live
    // entry under its case alias.
    const recoveryCandidates = [targetFile, targetOriginalFile, activeFile, activeOriginalFile];
    for (const sibling of siblingSnapshots) {
      recoveryCandidates.push(sibling.file, await this.originalSpelling(sibling.file));
    }
    if (await this.pendingRollbackRecovery(recoveryCandidates)) {
      throw new ProfileRollbackRecoveryPendingError();
    }
    // R14-M1 FIX5: publish the exact target/active before-image as a bounded
    // `.rollback-recovery` copy BEFORE the first forward mutation. A copy that
    // cannot be established aborts the save while every original entry is still
    // intact; a later forward failure only has to reuse this copy. Removed
    // same-ID siblings are not sidecar-staged; they are recreated from their
    // byte-exact snapshot through `atomicWriteBytes` during rollback.
    const recoveryStages: Array<{ originalFile: string; bytes: Buffer }> = [];
    if (targetSnapshot !== null) {
      recoveryStages.push({ originalFile: targetOriginalFile, bytes: targetSnapshot });
    }
    if (activeSnapshot !== null) {
      recoveryStages.push({ originalFile: activeOriginalFile, bytes: activeSnapshot });
    }
    const stagedRecoveries = await this.stageSaveRecoveries(recoveryStages);
    const removed: Array<{ file: string; bytes: Buffer }> = [];
    try {
      await this.atomicWrite(targetFile, JSON.stringify(clean, null, 2));
      for (const sibling of siblingSnapshots) {
        await fsp.rm(sibling.file, { force: true });
        removed.push(sibling);
      }
      // M-2: decide from the captured contained snapshot, never from a second
      // read that can fail and silently skip the refresh (leaving stale active).
      let activeRaw: unknown = null;
      if (activeSnapshot !== null) {
        try { activeRaw = JSON.parse(activeSnapshot.toString('utf8')); } catch { activeRaw = null; }
      }
      if (isObject(activeRaw) && canonicalProfileId(activeRaw.id) === clean.id) {
        await this.setActive(clean, this.activeMetadata(activeRaw));
      }
    } catch (error) {
      const rolledBack = await this.rollbackProfileWrite({
        targetFile, targetOriginalFile, targetSnapshot, removed, activeFile, activeOriginalFile, activeSnapshot,
        stagedRecoveries,
      });
      if (!rolledBack) throw new ProfileRollbackError(error);
      throw error;
    }
    // A cleanup failure deliberately leaves the pending copy in place: the next
    // Save is refused by the existing guard and an operator must resolve it.
    await this.removeSaveRecoveries(stagedRecoveries);
    return clean;
  }

  /** The actual on-disk spelling of an existing path (case aliases included). */
  private async originalSpelling(file: string): Promise<string> {
    try {
      return await fsp.realpath(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return file;
      throw error;
    }
  }

  /** M-2 containment: snapshot exact bytes through the handle-verified reader. */
  private async captureFileBytes(file: string): Promise<Buffer | null> {
    try {
      return await readContainedFileBuffer(this.root, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  /**
   * M-2: attempt every restore step independently and report a partial rollback.
   * R14-M1: before removing/replacing the target or active entry, verify with
   * contained reads plus the original directory-entry spelling that the exact
   * captured before-image is still on disk. An intact entry is left untouched,
   * so a persistent pre-replacement I/O failure cannot make rollback delete the
   * only copy and then fail to recreate it. Byte-exact snapshots are preserved.
   * R14-M1 FIX2: a case-alias entry is never unlinked before the restored bytes
   * are published. The before-image is first republished atomically over the
   * live alias entry, then a case-only rename restores the original spelling.
   * If that rename fails, the exact before-image is still readable under the
   * alias spelling instead of the directory entry being gone.
   * R14-M1 FIX3: before any restore phase runs, one bounded
   * `.rollback-recovery` copy of the exact before-image is written next to the
   * original spelling. It is removed only after the whole restore succeeded, so
   * a failure of the first atomic publication or of the alias spelling rename
   * still leaves a readable exact copy on disk.
   */
  private async rollbackProfileWrite(snapshot: {
    targetFile: string;
    targetOriginalFile: string;
    targetSnapshot: Buffer | null;
    removed: Array<{ file: string; bytes: Buffer }>;
    activeFile: string;
    activeOriginalFile: string;
    activeSnapshot: Buffer | null;
    stagedRecoveries?: string[];
  }): Promise<boolean> {
    let ok = true;
    const staged = new Set(snapshot.stagedRecoveries ?? []);
    const attempt = async (task: () => Promise<void>): Promise<void> => {
      try { await task(); } catch { ok = false; }
    };
    await attempt(async () => {
      if (await this.entryStillOriginal(snapshot.targetFile, snapshot.targetOriginalFile, snapshot.targetSnapshot)) {
        await this.removeRecovery(snapshot.targetOriginalFile);
        return;
      }
      if (snapshot.targetSnapshot === null) {
        await fsp.rm(snapshot.targetFile, { force: true });
        await this.removeRecovery(snapshot.targetOriginalFile);
      } else {
        // FIX2/FIX5: the exact before-image was published before the forward
        // write. A case alias additionally republishes atomically over the live
        // alias entry and then restores the spelling; the recovery copy is only
        // removed once the whole restore succeeded.
        await this.restoreEntry(
          snapshot.targetFile,
          snapshot.targetOriginalFile,
          snapshot.targetSnapshot,
          staged.has(`${snapshot.targetOriginalFile}.rollback-recovery`),
        );
      }
    });
    // Removed same-ID siblings have no sidecar; their exact snapshot is written
    // straight back through `atomicWriteBytes`.
    for (const entry of snapshot.removed) {
      await attempt(() => this.atomicWriteBytes(entry.file, entry.bytes));
    }
    await attempt(async () => {
      if (await this.entryStillOriginal(snapshot.activeFile, snapshot.activeOriginalFile, snapshot.activeSnapshot)) {
        await this.removeRecovery(snapshot.activeOriginalFile);
        return;
      }
      if (snapshot.activeSnapshot === null) {
        await fsp.rm(snapshot.activeFile, { force: true });
        await this.removeRecovery(snapshot.activeOriginalFile);
      } else {
        // Same recovery rule for the active snapshot.
        await this.restoreEntry(
          snapshot.activeFile,
          snapshot.activeOriginalFile,
          snapshot.activeSnapshot,
          staged.has(`${snapshot.activeOriginalFile}.rollback-recovery`),
        );
      }
    });
    return ok;
  }

  /**
   * R14-M1 FIX4: detect a pending recovery copy for one of the bounded candidate
   * spellings of an entry. An unreadable/denied probe fails the save closed
   * before publication instead of guessing that no recovery exists.
   */
  private async pendingRollbackRecovery(files: string[]): Promise<boolean> {
    for (const file of files) {
      try {
        await fsp.lstat(`${file}.rollback-recovery`);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
    }
    return false;
  }

  /**
   * R14-M1 FIX5: establish every required recovery copy before the first forward
   * mutation. If one cannot be written/published, attempt cleanup independently
   * for every attempted sidecar and fail the save while all original entries
   * still hold their exact bytes. A rename can publish the destination and then
   * report an error, so the aborted attempt also reads the destination back and
   * removes it only when it is the exact expected before-image; an unknown entry
   * is never removed. A cleanup failure intentionally leaves the exact copy for
   * the pending guard to report on the next attempt instead of hiding an
   * unreadable before-image.
   */
  private async stageSaveRecoveries(stages: Array<{ originalFile: string; bytes: Buffer }>): Promise<string[]> {
    const staged: string[] = [];
    for (const stage of stages) {
      const recovery = `${stage.originalFile}.rollback-recovery`;
      try {
        await this.atomicWriteBytes(recovery, stage.bytes);
        staged.push(recovery);
      } catch (error) {
        // The attempted destination is handled independently of the copies that
        // were already staged: an ambiguous publication must not stay unowned.
        await this.discardPublishedRecovery(recovery, stage.bytes);
        for (const written of staged) {
          try {
            await fsp.rm(written, { force: true });
          } catch {
            // Keep the copy: the pending guard refuses the next save truthfully.
          }
        }
        throw new ProfileSaveNotStartedError(error);
      }
    }
    return staged;
  }

  /**
   * R14-M1 FIX5: a sidecar rename can take effect and still report an error. On
   * stage abort, remove the destination only after a contained readback proves
   * it is byte-for-byte the expected before-image. ENOENT means nothing was
   * published; any readback or removal failure preserves the entry so the
   * existing pending guard fails the next Save closed instead of clearing an
   * unrelated or unreadable file.
   */
  private async discardPublishedRecovery(recovery: string, expected: Buffer): Promise<void> {
    try {
      const actual = await readContainedFileBuffer(this.root, recovery);
      if (Buffer.compare(actual, expected) !== 0) return;
    } catch {
      return;
    }
    try {
      await fsp.rm(recovery, { force: true });
    } catch {
      // See `stageSaveRecoveries`: retry refusal is the truthful outcome.
    }
  }

  /**
   * R14-M1 FIX5: a completed forward save removes the pre-staged copies. A
   * removal failure keeps the copy and the existing pending guard refuses the
   * next Save with a fixed diagnostic; it never reports the saved bytes as lost.
   */
  private async removeSaveRecoveries(recoveries: string[]): Promise<void> {
    for (const recovery of recoveries) {
      try {
        await fsp.rm(recovery, { force: true });
      } catch {
        // See `stageSaveRecoveries`: retry refusal is the truthful outcome.
      }
    }
  }

  private async removeRecovery(originalFile: string): Promise<void> {
    await fsp.rm(`${originalFile}.rollback-recovery`, { force: true });
  }

  /**
   * R14-M1 FIX3/FIX5: keep one bounded, readable recovery copy of the exact
   * before-image next to the original spelling. The save path stages it before
   * its first forward mutation (`staged = true`) and only removes it after the
   * whole restore succeeded. A direct rollback call without pre-staging keeps
   * the older create-before-restore behavior. A case alias atomically
   * republishes the bytes over the live alias entry and restores the spelling
   * with a case-only rename; every other entry is replaced atomically in place.
   */
  private async restoreEntry(
    file: string,
    originalFile: string,
    before: Buffer,
    staged = false,
  ): Promise<void> {
    const recovery = `${originalFile}.rollback-recovery`;
    if (!staged) await this.atomicWriteBytes(recovery, before);
    if (originalFile !== file) {
      await this.atomicWriteBytes(file, before);
      await fsp.rename(file, originalFile);
    } else {
      await this.atomicWriteBytes(originalFile, before);
    }
    await this.removeRecovery(originalFile);
  }

  async deleteProfile(id: string, options: ProfileSelectionRevision): Promise<void> {
    const wantedId = canonicalProfileId(id);
    if (!wantedId) throw new Error('รหัสโปรไฟล์ไม่ถูกต้อง');
    // Item 283 G1: the profile revision and the active-selection revision (M2)
    // are checked under the same profile queue as the removal, so a delete
    // planned against an older read never removes a newer profile or a newer
    // activation.
    return this.serializeProfileMutation(async () => {
      // Preflight every read before token checks too: the ordinary revision
      // readers intentionally return best-effort snapshots, while Delete must
      // distinguish an unreadable record from an absent one.
      //
      // R2-M1: reading and identifying are separate decisions. A read or list
      // error still refuses, because the unknown entry could be the target. An
      // entry that was read but is not a loadable profile is never removed:
      // `saveProfileCritical` treats the same neighbours as "not this profile's
      // provenance" and leaves them in place, and startup migration deliberately
      // leaves a file with an invalid legacy id byte-identical. So a broken-JSON
      // file, a file carrying an invalid legacy id, and a directory named
      // `x.json` are skipped here too, never removed, and never block deleting
      // another profile.
      let activeRaw: unknown | null = null;
      try {
        const activeText = await readContainedFile(this.root, this.file('active-profile.json'));
        try {
          activeRaw = JSON.parse(activeText);
        } catch {
          // Read but not JSON: the rest of the store reads this as "no valid
          // active id" (`activeProfile`/`readActiveRaw`), not as a read fault.
          activeRaw = null;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('PROFILE_DELETE_READ_FAILED: อ่าน active-profile.json ไม่ได้ จึงยังไม่ลบข้อมูล');
        }
      }
      const activeId = isObject(activeRaw) ? canonicalProfileId(activeRaw.id) : '';
      const profilesDir = this.file('profiles');
      let files: string[];
      try {
        await fsp.lstat(profilesDir);
        files = await listContainedDirectoryStrict(this.root, profilesDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') files = [];
        else throw new Error('PROFILE_DELETE_READ_FAILED: อ่านรายการ profiles ไม่ได้ จึงยังไม่ลบข้อมูล');
      }
      const matchingFiles: string[] = [];
      for (const name of files.filter((entry) => entry.toLowerCase().endsWith('.json'))) {
        const profilePath = this.file('profiles', name);
        // A non-file entry (a directory named `x.json`) is not a loadable
        // profile. Save skips it; Delete skips it and never removes it.
        let entryStat: fs.Stats;
        try {
          entryStat = await fsp.lstat(profilePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new Error('PROFILE_DELETE_READ_FAILED: อ่านไฟล์ profile ไม่ได้ จึงยังไม่ลบข้อมูล');
        }
        if (!entryStat.isFile()) continue;
        let raw: string;
        try {
          raw = await readContainedFile(this.root, profilePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          // A real read error (share lock, permission) refuses: this entry could
          // be the target and its identity is unknown.
          throw new Error('PROFILE_DELETE_READ_FAILED: อ่านไฟล์ profile ไม่ได้ จึงยังไม่ลบข้อมูล');
        }
        let profile: Profile;
        try {
          profile = migrateProfile(JSON.parse(raw));
        } catch {
          // Read but not a stored profile (broken JSON or an invalid legacy id):
          // it is not a loadable profile, so skip it exactly as Save does.
          continue;
        }
        if (canonicalProfileId(profile.id) === wantedId) matchingFiles.push(name);
      }
      if (!('fixture' in options)) {
        const current = await this.profileRevisionFor(wantedId);
        if (options.expectedRevision === PROFILE_CREATE_REVISION) {
          // "create" on Delete means the caller proved the id must be absent;
          // an already-absent profile is a true no-op: after the selection check
          // below it returns without touching an orphan active snapshot (L2).
          if (current !== null) throw new ProfileRevisionConflictError(current, await this.activeRevision());
        } else if (current !== options.expectedRevision) {
          throw new ProfileRevisionConflictError(current, await this.activeRevision());
        }
        const currentActive = await this.activeRevision();
        if (currentActive !== options.expectedActiveRevision) {
          throw new ProfileRevisionConflictError(current, currentActive);
        }
        if (options.expectedRevision === PROFILE_CREATE_REVISION && current === null) {
          // L2: "create" claims the id must be absent. The preflight can still
          // have found a file for this id when the best-effort revision read
          // could not confirm it; returning here would report success while the
          // profile stays on disk. Refuse with nothing removed and let the
          // caller reread and retry. With no matching file the Delete really is
          // a no-op, and an orphan active snapshot is left untouched (round 4).
          if (matchingFiles.length > 0) {
            throw new Error('PROFILE_DELETE_READ_FAILED: พบไฟล์โปรไฟล์แต่ยืนยัน revision ไม่ได้ จึงยังไม่ลบข้อมูล');
          }
          return;
        }
        if (current !== null && matchingFiles.length === 0) {
          // L9: the preflight can see ENOENT for the target while this revision
          // read still resolves it (an outside program replaced the file in
          // between). Removing nothing and clearing the selection would report
          // success with the profile left behind, so refuse instead. The
          // matching files were all read before this point, so nothing was
          // removed yet.
          throw new Error('PROFILE_DELETE_READ_FAILED: พบ revision ของโปรไฟล์แต่ไม่พบไฟล์ที่ตรงกัน จึงยังไม่ลบข้อมูล');
        }
      }
      // Round 4: clear the active selection *before* removing any profile file.
      // If the active removal fails, both the profile and the selection are
      // still intact on disk, so the caller can reload state and retry the
      // Delete; base 448d819 removed the profile first and left an orphan
      // selection that no retry could clear. As in Activate, the generation
      // advances before the removal: an unproven partial Delete leaves the
      // older token stale (an extra 409) rather than silently accepted.
      let removedSomething = false;
      if (activeId === wantedId) {
        this.advanceActiveSelectionGeneration();
        try {
          await fsp.rm(this.file('active-profile.json'), { force: true });
        } catch {
          // Nothing else was removed yet, so this is a refusal, not a partial
          // Delete: say nothing was removed instead of a generic error.
          throw new Error('PROFILE_DELETE_FAILED: ลบ active-profile.json ไม่ได้ จึงยังไม่ลบไฟล์โปรไฟล์');
        }
        removedSomething = true;
      }
      // Reads and listing completed before the first removal, so read failures
      // cannot leave an active selection or a duplicate profile partly deleted.
      for (const name of matchingFiles) {
        try {
          await fsp.rm(this.file('profiles', name), { force: true });
          removedSomething = true;
        } catch {
          // L3: a failure part way through removal says that part was removed.
          // Fixed words only: a profile file name carries the owner's name.
          throw new Error(removedSomething
            ? 'PROFILE_DELETE_PARTIAL: ลบข้อมูลบางส่วนแล้ว (active selection หรือไฟล์โปรไฟล์บางไฟล์) จึงหยุดและรายงานตามจริง'
            : 'PROFILE_DELETE_FAILED: ลบไฟล์โปรไฟล์ไม่ได้ จึงยังไม่ลบข้อมูล');
        }
      }
    });
  }

  private async readActiveRaw(): Promise<unknown | null> {
    try {
      return JSON.parse(await readContainedFile(this.root, this.file('active-profile.json')));
    } catch {
      return null;
    }
  }

  /** กู้ metadata แผนก (label/botName/sources) จาก active-profile.json เดิม เพื่อไม่ให้ resync ทำข้อมูลหาย */
  private activeMetadata(raw: unknown): ActiveProfileMeta {
    const meta: ActiveProfileMeta = {};
    if (!isObject(raw)) return meta;
    if (isObject(raw.departments)) {
      const departments: DepartmentMeta[] = [];
      for (const [key, value] of Object.entries(raw.departments)) {
        if (!isObject(value)) continue;
        departments.push({
          key,
          label: typeof value.label === 'string' ? value.label : key,
          botId: null,
          botName: typeof value.botName === 'string' ? value.botName : null,
        });
      }
      meta.departments = departments;
    }
    if (isObject(raw.sources)) {
      meta.sources = {
        optionsPath: typeof raw.sources.optionsPath === 'string' ? raw.sources.optionsPath : undefined,
        sundayLatestReadingPath: typeof raw.sources.sundayLatestReadingPath === 'string'
          ? raw.sources.sundayLatestReadingPath
          : undefined,
      };
    }
    return meta;
  }

  async activeProfile(): Promise<ActiveProfile | null> {
    const raw = await this.readActiveRaw();
    if (!isV2ActiveProfile(raw)) return null;
    const active = raw as ActiveProfile;
    const canonical = canonicalProfileId(active.id);
    // Invalid legacy active data is treated as no valid active profile.
    if (!canonical) return null;
    return canonical !== active.id ? { ...active, id: canonical } : active;
  }

  /** เขียน active-profile.json แบบ atomic พร้อม resolvedSlug / effectiveStrategy */
  async setActive(profile: Profile, meta: ActiveProfileMeta = {}): Promise<ActiveProfile> {
    validateProfileInput(profile);
    const clean = migrateProfile(profile);
    validateProfile(clean);
    const settings = await this.getSettings();
    validateAllowedReadPath(settings.sundayThresholdsPath, this.allowedRoots());
    const options = await this.optionsFromSettings(settings).catch(() => null);
    const metaMap = new Map<string, DepartmentMeta>();
    if (Array.isArray(meta.departments)) {
      for (const department of meta.departments) metaMap.set(department.key, department);
    } else if (meta.departments && typeof meta.departments === 'object') {
      for (const [key, value] of Object.entries(meta.departments)) {
        const entry = isObject(value) ? value : {};
        metaMap.set(key, {
          key,
          label: typeof entry.label === 'string' ? entry.label : key,
          botId: null,
          botName: typeof entry.bot === 'string' ? entry.bot : (typeof entry.botName === 'string' ? entry.botName : null),
        });
      }
    }
    const now = new Date().toISOString();
    const withSlug = (choice: any) => ({ ...choice, resolvedSlug: resolveModelSlug(choice, options) });
    const departments: Record<string, ActiveDepartmentProfile> = {};
    for (const [key, dept] of Object.entries(clean.departments)) {
      const departmentMeta = metaMap.get(key);
      departments[key] = {
        botName: departmentMeta?.botName ?? null,
        label: departmentMeta?.label,
        workers: dept.workers.map(withSlug),
        reviewersEnabled: dept.reviewersEnabled,
        reviewers: dept.reviewers.map(withSlug),
        escalation: {
          ...dept.escalation,
          escalationWorkers: dept.escalation.escalationWorkers.map(withSlug),
          effectiveStrategy: dept.escalation.strategy === 'fallback_list' && dept.escalation.escalationWorkers.length > 0
            ? 'fallback_list'
            : 'increase_effort',
        },
        coordinatorFallback: dept.coordinatorFallback,
        swarm: dept.swarm,
        autoPick: dept.autoPick,
        blocked: dept.blocked,
      };
    }
    const active: ActiveProfile = {
      schemaVersion: 2,
      id: clean.id,
      name: clean.name,
      savedAt: clean.savedAt,
      activatedAt: now,
      coordinatorProvider: settings.coordinatorProvider,
      sources: {
        optionsPath: meta.sources?.optionsPath ?? settings.optionsPath,
        sundayLatestReadingPath: meta.sources?.sundayLatestReadingPath ?? settings.sundayLatestReadingPath,
        sundayThresholdsPath: settings.sundayThresholdsPath,
      },
      globalBlocked: settings.globalBlocked,
      blocked: clean.blocked,
      departments,
    };
    await this.atomicWrite(this.file('active-profile.json'), JSON.stringify(active, null, 2));
    return active;
  }

  private async syncActiveProfileBestEffort(opts: { refreshSources?: boolean } = {}): Promise<void> {
    try {
      const raw = await this.readActiveRaw();
      if (!isObject(raw)) return;
      // Apply the same strict acceptance criteria as `activeProfile()` so a
      // record the active reader rejects (for example a missing derived
      // `effectiveStrategy`) is never silently rewritten by a best-effort
      // resync.
      if (!isV2ActiveProfile(raw) || !canonicalProfileId(raw.id)) return;
      // Validate the raw stored record before migration can coerce a malformed
      // field into a default and overwrite it during a best-effort resync.
      validateProfileInput(raw);
      const profile = migrateProfile(raw);
      validateProfileInput(profile);
      validateProfile(profile);
      if (!profile.id) return;
      const meta = this.activeMetadata(raw);
      // เมื่อ settings เปลี่ยน (เช่น optionsPath) ต้อง refresh source provenance จาก settings ใหม่
      // แต่ยังคง metadata แผนก (label/botName) ของ active snapshot ไว้
      if (opts.refreshSources) delete meta.sources;
      await this.setActive(profile, meta);
    } catch {
      // ไม่มี active-profile.json หรือไฟล์เสีย — ไม่ต้องซิงก์
    }
  }

  // -------------------------------------------------------------------------
  // OABC P1 local stores: project bindings + quota policy (read-only readers,
  // one owner-PC writer). Nothing here is wired into routes or the broker yet.
  // -------------------------------------------------------------------------

  /** Canonical profile reader by ID. Pure: never writes or creates files. */
  async getProfile(id: string): Promise<Profile | null> {
    const wantedId = canonicalProfileId(id);
    if (!wantedId) return null;
    return (await this.listProfiles()).find((profile) => profile.id === wantedId) ?? null;
  }

  private projectBindingsSnapshot(
    bindings: readonly ProjectBinding[],
    revision: number,
    exists: boolean,
    corrupt = false,
    error?: string,
  ): ProjectBindingsSnapshot {
    const snapshot: ProjectBindingsSnapshot = { exists, revision, corrupt, bindings };
    if (error) (snapshot as { error?: string }).error = error;
    return deepFreeze(snapshot);
  }

  /**
   * Reads `project-bindings.json` schema 1. Missing file = empty set at
   * revision 0; a malformed file is reported (never repaired) with `corrupt`.
   */
  async readProjectBindings(): Promise<ProjectBindingsSnapshot> {
    let text: string;
    try {
      text = await readContainedFile(this.root, this.file(PROJECT_BINDINGS_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return this.projectBindingsSnapshot([], 0, false);
      }
      return this.projectBindingsSnapshot([], 0, true, true, 'unreadable');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return this.projectBindingsSnapshot([], 0, true, true, 'invalid-json');
    }
    const parsed = parseProjectBindingsFile(raw);
    if (!parsed.ok) return this.projectBindingsSnapshot([], 0, true, true, parsed.reason);
    return this.projectBindingsSnapshot(parsed.file.bindings, parsed.file.revision, true);
  }

  /**
   * Serialized read-modify-write for project bindings under
   * `project-bindings.lock`. A corrupt file is never overwritten implicitly.
   * `expectedRevision` is mandatory: a caller must prove which revision it read,
   * so no mutation can overwrite a newer binding set.
   */
  private async mutateProjectBindings(
    transform: (current: ProjectBinding[]) => { bindings: ProjectBinding[]; changed: boolean; removed?: boolean },
    expectedRevision: unknown,
  ): Promise<ProjectBindingsMutationResult> {
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return { ok: false, code: 'INVALID_INPUT', message: 'expectedRevision ต้องเป็นจำนวนเต็มปลอดภัยตั้งแต่ 0' };
    }
    const expected = expectedRevision;
    try {
      return await this.withDataLock(PROJECT_BINDINGS_LOCK_FILE, async () => {
        let current: ProjectBinding[] = [];
        let revision = 0;
        let exists = false;
        let text: string | null = null;
        try {
          text = await fsp.readFile(this.file(PROJECT_BINDINGS_FILE), 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            return { ok: false, code: 'BINDINGS_CORRUPT', message: 'อ่าน project-bindings.json ไม่ได้' };
          }
        }
        if (text !== null) {
          exists = true;
          let raw: unknown;
          try {
            raw = JSON.parse(text);
          } catch {
            return { ok: false, code: 'BINDINGS_CORRUPT', message: 'project-bindings.json ไม่ใช่ JSON ที่ถูกต้อง' };
          }
          const parsed = parseProjectBindingsFile(raw);
          if (!parsed.ok) {
            return { ok: false, code: 'BINDINGS_CORRUPT', message: `project-bindings.json ไม่ถูกต้อง: ${parsed.reason}` };
          }
          current = parsed.file.bindings;
          revision = parsed.file.revision;
        }
        if (expected !== revision) {
          return {
            ok: false,
            code: 'REVISION_CONFLICT',
            message: 'bindings ถูกแก้ไขหลังจากอ่าน revision นี้แล้ว',
            currentRevision: revision,
          };
        }
        const next = transform([...current]);
        if (!next.changed) {
          return {
            ok: true,
            removed: next.removed,
            snapshot: this.projectBindingsSnapshot(current, revision, exists),
          };
        }
        const seen = new Set<string>();
        for (const binding of next.bindings) {
          const key = projectBindingKey(binding);
          if (seen.has(key)) {
            return { ok: false, code: 'INVALID_BINDING', message: 'มี binding ของ machine/project นี้ซ้ำ' };
          }
          seen.add(key);
        }
        if (revision >= Number.MAX_SAFE_INTEGER) {
          return { ok: false, code: 'REVISION_OVERFLOW', message: 'revision เกินช่วงจำนวนเต็มปลอดภัย', currentRevision: revision };
        }
        const nextRevision = revision + 1;
        const body = {
          schemaVersion: PROJECT_BINDINGS_SCHEMA_VERSION,
          revision: nextRevision,
          bindings: next.bindings,
        };
        await this.atomicWrite(this.file(PROJECT_BINDINGS_FILE), JSON.stringify(body, null, 2));
        return {
          ok: true,
          removed: next.removed,
          snapshot: this.projectBindingsSnapshot(next.bindings, nextRevision, true),
        };
      });
    } catch (error) {
      return error instanceof SettingsLockTimeoutError
        ? { ok: false, code: 'PROJECT_BINDINGS_LOCK_UNAVAILABLE', message: error.message }
        : { ok: false, code: 'WRITE_FAILED', message: 'บันทึก project-bindings.json ไม่สำเร็จ' };
    }
  }

  /**
   * Full replacement (import/migration). Every entry must be valid and unique.
   * `expectedRevision` is mandatory and checked under the same lock as the
   * write, so a stale caller gets a deterministic conflict and cannot overwrite
   * newer values.
   */
  async writeProjectBindings(
    bindings: readonly unknown[],
    options: { expectedRevision: number },
  ): Promise<ProjectBindingsMutationResult> {
    const normalized: ProjectBinding[] = [];
    for (const raw of bindings) {
      const binding = normalizeProjectBinding(raw);
      if (!binding) return { ok: false, code: 'INVALID_BINDING', message: 'binding ไม่ถูกต้อง' };
      normalized.push(binding);
    }
    return this.mutateProjectBindings(() => ({ bindings: normalized, changed: true }), options?.expectedRevision);
  }

  /** Adds or replaces one machine/project binding (mandatory revision CAS). */
  async upsertProjectBinding(
    raw: unknown,
    options: { expectedRevision: number },
  ): Promise<ProjectBindingsMutationResult> {
    const binding = normalizeProjectBinding(raw);
    if (!binding) return { ok: false, code: 'INVALID_BINDING', message: 'binding ไม่ถูกต้อง' };
    const key = projectBindingKey(binding);
    return this.mutateProjectBindings((current) => {
      const index = current.findIndex((entry) => projectBindingKey(entry) === key);
      if (index >= 0) {
        const changed = JSON.stringify(current[index]) !== JSON.stringify(binding);
        if (!changed) return { bindings: current, changed: false };
        current[index] = binding;
        return { bindings: current, changed: true };
      }
      current.push(binding);
      return { bindings: current, changed: true };
    }, options?.expectedRevision);
  }

  /** Removes one binding (mandatory revision CAS). A missing binding is a successful no-op. */
  async removeProjectBinding(
    machineId: string,
    projectId: string,
    options: { expectedRevision: number },
  ): Promise<ProjectBindingsMutationResult> {
    if (!isValidBindingId(machineId) || !isValidBindingId(projectId)) {
      return { ok: false, code: 'INVALID_BINDING', message: 'machineId/projectId ไม่ถูกต้อง' };
    }
    const key = projectBindingKey({ machineId, projectId });
    return this.mutateProjectBindings((current) => {
      const next = current.filter((entry) => projectBindingKey(entry) !== key);
      if (next.length === current.length) return { bindings: current, changed: false, removed: false };
      return { bindings: next, changed: true, removed: true };
    }, options?.expectedRevision);
  }

  /**
   * Effective profile for a project: the project override when it exists,
   * otherwise the active profile (DESIGN §4). Never writes.
   *
   * Unverifiable context, a corrupt bindings store, a named-but-missing
   * override and an absent/unloadable active profile for an inheriting context
   * all return `status: 'blocked'` with `profile: null`. A caller must not treat
   * blocked as inheritance; only a valid context with a resolvable active
   * profile and no override (or `profileId: null`) may use the active profile.
   */
  async resolveEffectiveProfile(machineId: string, projectId: string): Promise<EffectiveProfileResolution> {
    if (!isValidBindingId(machineId) || !isValidBindingId(projectId)) {
      return deepFreeze({
        status: 'blocked' as const,
        reason: 'invalid-context' as const,
        profile: null,
        source: 'none' as const,
        binding: null,
        activeProfileId: null,
        bindingProfileMissing: false,
      });
    }
    const bindings = await this.readProjectBindings();
    let active: ActiveProfile | null = null;
    let activeProfile: Profile | null = null;
    let activeLoadFailed = false;
    let activeRecordPresent = false;
    try {
      activeRecordPresent = await fsp.access(this.file('active-profile.json')).then(() => true, () => false);
      active = await this.activeProfile();
      activeProfile = active ? await this.getProfile(active.id) : null;
    } catch {
      activeLoadFailed = true;
    }
    const activeProfileId = active?.id ?? null;
    if (bindings.corrupt) {
      return deepFreeze({
        status: 'blocked' as const,
        reason: 'bindings-corrupt' as const,
        profile: null,
        source: 'none' as const,
        binding: null,
        activeProfileId,
        bindingProfileMissing: false,
      });
    }
    const binding = bindings.bindings.find(
      (entry) => entry.machineId === machineId && entry.projectId === projectId,
    ) ?? null;
    if (binding && binding.profileId) {
      const override = await this.getProfile(binding.profileId);
      if (!override) {
        return deepFreeze({
          status: 'blocked' as const,
          reason: 'binding-profile-missing' as const,
          profile: null,
          source: 'none' as const,
          binding,
          activeProfileId,
          bindingProfileMissing: true,
        });
      }
      return deepFreeze({
        status: 'resolved' as const,
        reason: null,
        profile: override,
        source: 'project-override' as const,
        binding,
        activeProfileId,
        bindingProfileMissing: false,
      });
    }
    if (!active) {
      const missingReason: EffectiveProfileBlockedReason = activeRecordPresent || activeLoadFailed
        ? 'active-profile-unresolvable'
        : 'active-profile-missing';
      return deepFreeze({
        status: 'blocked' as const,
        reason: missingReason,
        profile: null,
        source: 'none' as const,
        binding,
        activeProfileId,
        bindingProfileMissing: false,
      });
    }
    if (activeLoadFailed || !activeProfile) {
      return deepFreeze({
        status: 'blocked' as const,
        reason: 'active-profile-unresolvable' as const,
        profile: null,
        source: 'none' as const,
        binding,
        activeProfileId,
        bindingProfileMissing: false,
      });
    }
    return deepFreeze({
      status: 'resolved' as const,
      reason: null,
      profile: activeProfile,
      source: 'active' as const,
      binding,
      activeProfileId,
      bindingProfileMissing: false,
    });
  }

  /**
   * Reads `quota-policy.json` schema 1. Missing file returns the documented
   * defaults at revision 0; a malformed file is reported, never repaired.
   */
  async readQuotaPolicy(): Promise<QuotaPolicySnapshot> {
    let text: string;
    try {
      text = await readContainedFile(this.root, this.file(QUOTA_POLICY_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultQuotaPolicySnapshot();
      return deepFreeze({
        exists: true,
        revision: 0,
        updatedAt: null,
        corrupt: true,
        policy: null,
        error: 'unreadable',
      });
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return deepFreeze({
        exists: true,
        revision: 0,
        updatedAt: null,
        corrupt: true,
        policy: null,
        error: 'invalid-json',
      });
    }
    const parsed = parseQuotaPolicyFile(raw);
    if (!parsed.ok) {
      return deepFreeze({
        exists: true,
        revision: 0,
        updatedAt: null,
        corrupt: true,
        policy: null,
        error: parsed.reason,
      });
    }
    return deepFreeze({
      exists: true,
      revision: parsed.file.revision,
      updatedAt: parsed.file.updatedAt,
      corrupt: false,
      policy: parsed.file.policy,
    });
  }

  /**
   * The single owner-PC quota-policy writer/validator (DESIGN §4 M02).
   * Edit/import/revert/default/migration all pass through this method; it
   * validates the writer allowlist, applies revision CAS under
   * `quota-policy.lock`, writes atomically and returns the derived reserve
   * provider display. A stale revision never overwrites a newer file.
   */
  async writeQuotaPolicy(input: QuotaPolicyWriteInput): Promise<QuotaPolicyWriteResult> {
    if (!input || (input as { ownerPc?: unknown }).ownerPc !== true) {
      return { ok: false, code: 'NOT_OWNER_PC', message: 'quota policy เขียนได้เฉพาะคำสั่งจากเครื่องเจ้าของ' };
    }
    const operation = input.operation;
    if (!['edit', 'import', 'revert', 'default', 'migration'].includes(operation)) {
      return { ok: false, code: 'INVALID_INPUT', message: 'operation ไม่ถูกต้อง' };
    }
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      return { ok: false, code: 'INVALID_INPUT', message: 'expectedRevision ต้องเป็นจำนวนเต็มปลอดภัยตั้งแต่ 0' };
    }

    let policy: QuotaPolicyV1;
    if (operation === 'revert' || operation === 'default') {
      const defaults = defaultQuotaPolicySnapshot().policy;
      if (!defaults) {
        return { ok: false, code: 'INVALID_POLICY', message: 'ค่าเริ่มต้นของ policy ไม่ถูกต้อง' };
      }
      policy = defaults;
    } else {
      const validated = validateQuotaPolicyForWrite(input.policy);
      if (!validated.ok) {
        return {
          ok: false,
          code: validated.code,
          message: validated.code === 'INVALID_INPUT' ? 'policy มีฟิลด์ที่ writer ไม่อนุญาต' : 'policy ไม่ถูกต้อง',
          reason: validated.reason,
        };
      }
      policy = validated.policy;
    }

    const derived = deriveReserveProviderDisplay(policy, input.sources, input.botProviders);
    const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const updatedAt = new Date(nowMs).toISOString();

    try {
      return await this.withDataLock(QUOTA_POLICY_LOCK_FILE, async () => {
        let currentRevision = 0;
        let corrupt = false;
        // Keep the raw source bytes: explicit corrupt recovery must preserve
        // them verbatim, including invalid UTF-8 that a text round-trip would
        // replace with U+FFFD.
        let sourceBytes: Buffer | null = null;
        try {
          sourceBytes = await readContainedFileBuffer(this.root, this.file(QUOTA_POLICY_FILE));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') corrupt = true;
        }
        if (sourceBytes !== null) {
          try {
            const parsed = parseQuotaPolicyFile(JSON.parse(sourceBytes.toString('utf8')));
            if (parsed.ok) currentRevision = parsed.file.revision;
            else corrupt = true;
          } catch {
            corrupt = true;
          }
        }
        if (corrupt) {
          if (!input.overwriteCorrupt || (operation !== 'revert' && operation !== 'default')) {
            return { ok: false, code: 'CORRUPT_STORE', message: 'quota-policy.json เสียหาย ต้องให้เจ้าของสั่ง revert' };
          }
          if (input.expectedRevision !== 0) {
            return {
              ok: false,
              code: 'REVISION_CONFLICT',
              message: 'ไฟล์เสียหายและ expectedRevision ไม่ใช่ 0',
              currentRevision: 0,
            };
          }
          // Preserve the exact corrupt bytes in a recoverable quarantine file
          // under DATA_DIR before replacing them. If preservation is impossible,
          // fail closed and leave the original untouched.
          if (sourceBytes === null) {
            return {
              ok: false,
              code: 'WRITE_FAILED',
              message: 'เก็บสำเนาไฟล์ quota-policy.json ที่เสียหายไม่ได้ จึงไม่เขียนทับ',
            };
          }
          try {
            const stamp = updatedAt.replace(/[:.]/g, '-');
            const quarantine = `${QUOTA_POLICY_QUARANTINE_PREFIX}${stamp}-${randomBytes(4).toString('hex')}.json`;
            const quarantinePath = this.file(quarantine);
            // A verified-contained, exclusive (`wx`) write. A pre-existing
            // path (including a planted symlink/reparse point) is never
            // followed or overwritten.
            if (!(await isContainedPath(this.root, quarantinePath))) {
              throw new PathContainmentError();
            }
            await fsp.writeFile(quarantinePath, sourceBytes, { flag: 'wx' });
            // Re-read through a verified handle and compare: never overwrite
            // the original unless the quarantine copy is byte-for-byte identical.
            const preserved = await readContainedFileBuffer(this.root, quarantinePath);
            if (!preserved.equals(sourceBytes)) {
              return {
                ok: false,
                code: 'WRITE_FAILED',
                message: 'สำเนาไฟล์ quota-policy.json ที่เสียหายไม่ตรงกับต้นฉบับ จึงไม่เขียนทับ',
              };
            }
          } catch {
            return {
              ok: false,
              code: 'WRITE_FAILED',
              message: 'เก็บสำเนาไฟล์ quota-policy.json ที่เสียหายไม่ได้ จึงไม่เขียนทับ',
            };
          }
          currentRevision = 0;
        } else if (input.expectedRevision !== currentRevision) {
          return {
            ok: false,
            code: 'REVISION_CONFLICT',
            message: 'policy ถูกแก้ไขหลังจากอ่าน revision นี้แล้ว',
            currentRevision,
          };
        }

        if (currentRevision >= Number.MAX_SAFE_INTEGER) {
          return {
            ok: false,
            code: 'REVISION_OVERFLOW',
            message: 'revision เกินช่วงจำนวนเต็มปลอดภัย',
            currentRevision,
          };
        }
        const revision = currentRevision + 1;
        const body = { ...policy, revision, updatedAt };
        await this.atomicWriteContained(this.file(QUOTA_POLICY_FILE), JSON.stringify(body, null, 2));
        return {
          ok: true as const,
          revision,
          updatedAt,
          policy: deepFreeze(policy),
          derived,
          operation,
        };
      });
    } catch (error) {
      return error instanceof SettingsLockTimeoutError
        ? { ok: false, code: 'QUOTA_POLICY_LOCK_UNAVAILABLE', message: error.message }
        : { ok: false, code: 'WRITE_FAILED', message: 'บันทึก quota-policy.json ไม่สำเร็จ' };
    }
  }

  warnings(profile: Profile, options: any, departmentList?: DepartmentMeta[]): Promise<WarningItem[]> {
    return this.getSettings().then((settings) => evaluateWarnings(profile, settings, options, departmentList));
  }

  /** อ่าน sessions.json แบบ strict สำหรับ resetPassword: อ่านไม่ได้หรือโครงสร้างเสียต้องโยน error (ห้ามตีความเป็นลิสต์ว่าง) */
  private async readSessionsStrict(): Promise<{ exists: boolean; file: SessionsFile }> {
    let text: string;
    try {
      text = await readContainedFile(this.root, this.file('sessions.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { exists: false, file: { schemaVersion: 1, sessions: [] } };
      }
      throw error;
    }
    const raw = JSON.parse(text);
    if (!isObject(raw) || !Array.isArray(raw.sessions)) {
      throw new Error('ไฟล์ sessions.json มีรูปแบบไม่ถูกต้อง');
    }
    const sessions: SessionRecord[] = [];
    for (const entry of raw.sessions) {
      if (
        !isObject(entry)
        || typeof entry.tokenHash !== 'string'
        || typeof entry.createdAt !== 'number'
        || !Number.isFinite(entry.createdAt)
        || typeof entry.expiresAt !== 'number'
        || !Number.isFinite(entry.expiresAt)
      ) {
        throw new Error('รายการใน sessions.json มีรูปแบบไม่ถูกต้อง');
      }
      sessions.push(entry as SessionRecord);
    }
    return { exists: true, file: { schemaVersion: 1, sessions } };
  }

  private async readSessions(): Promise<SessionsFile> {
    try {
      const { file } = await this.readSessionsStrict();
      return file;
    } catch {
      return { schemaVersion: 1, sessions: [] };
    }
  }

  private async writeSessions(file: SessionsFile): Promise<void> {
    await this.atomicWrite(this.file('sessions.json'), JSON.stringify(file, null, 2));
  }

  /** Serialize การอ่าน-แก้-เขียน sessions.json ด้วยคิวร่วมต่อ DATA_DIR จริง กัน token ของ login ที่สำเร็จหายจาก race */
  private async serializeSessionMutation<T>(task: () => Promise<T>): Promise<T> {
    const key = await canonicalDataRootKey(this.root);
    const previous = sessionMutationQueues.get(key) ?? Promise.resolve();
    const run = previous.then(() => task(), () => task());
    const tail = run.then(() => undefined, () => undefined);
    sessionMutationQueues.set(key, tail);
    void tail.then(() => {
      if (sessionMutationQueues.get(key) === tail) sessionMutationQueues.delete(key);
    });
    return run;
  }

  /**
   * Serialize การอ่าน-แก้-เขียน settings.json ด้วยคิวร่วมต่อ DATA_DIR จริง
   * คิวเดียวสำหรับ setup, changePassword, createVerifiedSession, saveSettings
   * และการนำเข้า settings เพื่อให้ตัดสินใจจากค่าปัจจุบันตอนเขียน
   */
  private async serializeSettingsMutation<T>(task: () => Promise<T>): Promise<T> {
    const key = await canonicalDataRootKey(this.root);
    const previous = settingsMutationQueues.get(key) ?? Promise.resolve();
    const lockedTask = () => this.withSettingsLock(task);
    const run = previous.then(lockedTask, lockedTask);
    const tail = run.then(() => undefined, () => undefined);
    settingsMutationQueues.set(key, tail);
    void tail.then(() => {
      if (settingsMutationQueues.get(key) === tail) settingsMutationQueues.delete(key);
    });
    return run;
  }

  /**
   * Parent settings transactions that may sync or publish the active profile
   * take the profile queue before the settings queue (the same order import
   * uses), so a resync can never publish an old active record across Activate,
   * Save or a source update.
   */
  private async serializeProfileAndSettingsMutation<T>(task: () => Promise<T>): Promise<T> {
    return this.serializeProfileMutation(() => this.serializeSettingsMutation(task));
  }

  /** Issue only against the credential that was verified. The settings queue
   * holds password changes through session revocation or rollback. Lock order
   * is settings then sessions. */
  async createVerifiedSession(
    credentials: { passwordHash: string; passwordSalt: string },
    rememberMe: boolean,
    clientType: string,
    label: string,
    nowMs: number,
  ) {
    return this.serializeSettingsMutation(async () => {
      const current = await this.getSettings();
      if (current.passwordHash !== credentials.passwordHash || current.passwordSalt !== credentials.passwordSalt) {
        return null;
      }
      return this.createSession(rememberMe, clientType, label, nowMs);
    });
  }

  /** Persist only SHA-256(token). HTTP callers must use createVerifiedSession. */
  async createSession(
    rememberMe: boolean,
    clientType = 'web',
    label = '',
    nowMs: number = Date.now(),
  ): Promise<{ token: string; expiresAt: string; expiresAtMs: number }> {
    return this.serializeSessionMutation(async () => {
      const token = randomBytes(32).toString('base64url');
      const expiresAtMs = nowMs + (rememberMe ? SESSION_REMEMBER_MS : SESSION_WEB_MS);
      const file = await this.readSessions();
      const tokenHash = sha256Hex(token);
      file.sessions = file.sessions.filter((session) => session.expiresAt > nowMs);
      file.sessions.push({
        tokenHash,
        createdAt: nowMs,
        expiresAt: expiresAtMs,
        rememberMe: Boolean(rememberMe),
        clientType: String(clientType || 'web').slice(0, 40),
        label: String(label || '').slice(0, 80),
      });
      await this.writeSessions(file);
      return { token, expiresAt: new Date(expiresAtMs).toISOString(), expiresAtMs };
    });
  }

  async verifySession(
    rawToken: string,
    nowMs: number = Date.now(),
    opts: { persist?: boolean } = {},
  ): Promise<boolean> {
    if (typeof rawToken !== 'string' || !rawToken) return false;
    const persist = opts.persist !== false;
    return this.serializeSessionMutation(async () => {
      const file = await this.readSessions();
      const actual = Buffer.from(sha256Hex(rawToken), 'hex');
      let matched = false;
      let pruned = false;
      const kept: SessionRecord[] = [];
      for (const session of file.sessions) {
        let equal = false;
        try {
          const expected = Buffer.from(session.tokenHash, 'hex');
          equal = expected.length === actual.length && timingSafeEqual(actual, expected);
        } catch {
          equal = false;
        }
        if (session.expiresAt <= nowMs) {
          pruned = true;
          if (equal) matched = false;
          continue;
        }
        if (equal) matched = true;
        kept.push(session);
      }
      // Read-only routes must never prune sessions.json as a side effect of an
      // auth check (the expired entry stays until the next mutating request).
      if (pruned && persist) await this.writeSessions({ schemaVersion: 1, sessions: kept });
      return matched;
    });
  }

  /** Read-only session-hash check used by the SSE pruning loop (zero writes). */
  async hasActiveSessionHash(tokenHash: string, nowMs: number = Date.now()): Promise<boolean> {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(tokenHash)) return false;
    const file = await this.readSessions();
    return file.sessions.some((session) => session.expiresAt > nowMs && session.tokenHash === tokenHash);
  }

  /**
   * Synchronous session check used before every SSE frame is written. The
   * sessions file is small and frames are low-frequency (change + heartbeat),
   * so a verified read here closes the "expired session keeps receiving frames
   * until the 60s prune" window deterministically.
   */
  hasActiveSessionHashSync(tokenHash: string, nowMs: number = Date.now()): boolean {
    if (typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/i.test(tokenHash)) return false;
    try {
      const raw = JSON.parse(readContainedFileSync(this.root, this.file('sessions.json')));
      if (!isObject(raw) || !Array.isArray(raw.sessions)) return false;
      return raw.sessions.some((session) => isObject(session)
        && session.tokenHash === tokenHash
        && typeof session.expiresAt === 'number'
        && Number.isFinite(session.expiresAt)
        && session.expiresAt > nowMs);
    } catch {
      return false;
    }
  }

  /** Synchronous paired-device check used by the per-frame SSE gate. */
  hasPairedDeviceSync(deviceId: string): boolean {
    if (typeof deviceId !== 'string' || !deviceId) return false;
    return this.listPairedDevices().some((device) => device.id === deviceId);
  }

  async revokeSession(rawToken: string): Promise<boolean> {
    if (typeof rawToken !== 'string' || !rawToken) return false;
    return this.serializeSessionMutation(async () => {
      const file = await this.readSessions();
      const hash = sha256Hex(rawToken);
      const before = file.sessions.length;
      file.sessions = file.sessions.filter((session) => session.tokenHash !== hash);
      if (file.sessions.length === before) return false;
      await this.writeSessions(file);
      return true;
    });
  }

  /** ล้างเซสชันรหัสผ่านทั้งหมด ยกเว้น token ของผู้เรียก (ถ้าให้มา) */
  async revokeAllSessionsExcept(rawToken?: string): Promise<number> {
    return this.serializeSessionMutation(async () => {
      const file = await this.readSessions();
      const keepHash = typeof rawToken === 'string' && rawToken ? sha256Hex(rawToken) : null;
      const kept = keepHash ? file.sessions.filter((session) => session.tokenHash === keepHash) : [];
      const removed = file.sessions.length - kept.length;
      if (removed > 0) await this.writeSessions({ schemaVersion: 1, sessions: kept });
      return removed;
    });
  }

  /** ล้างเซสชันรหัสผ่านทั้งหมดแบบ strict สำหรับ resetPassword: อ่าน strict และยืนยันการเขียนจริงเมื่อมีไฟล์อยู่ */
  private async revokeAllSessionsStrict(): Promise<{
    revokedCount: number;
    previousSessions: SessionsFile;
    hadFile: boolean;
  }> {
    return this.serializeSessionMutation(async () => {
      const { exists, file } = await this.readSessionsStrict();
      const revokedCount = file.sessions.length;
      if (exists || revokedCount > 0) {
        await this.writeSessions({ schemaVersion: 1, sessions: [] });
      }
      return { revokedCount, previousSessions: file, hadFile: exists };
    });
  }

  async revokeAllSessions(): Promise<number> {
    return this.revokeAllSessionsExcept();
  }

  private readDevices(): DevicesFile {
    let raw: unknown;
    try {
      raw = JSON.parse(readContainedFileSync(this.root, this.file('devices.json')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') raw = null;
      else throw new Error('ไฟล์ devices.json เสียหาย กรุณากู้คืนจาก backups หรือสร้างรายการใหม่');
    }
    if (raw === null) return { schemaVersion: 1, devices: [] };
    if (!isObject(raw) || !Array.isArray(raw.devices)) {
      throw new Error('ไฟล์ devices.json เสียหาย กรุณากู้คืนจาก backups หรือสร้างรายการใหม่');
    }
    return { schemaVersion: 1, devices: raw.devices.filter(validDeviceRecord) };
  }

  private writeDevices(file: DevicesFile): void {
    atomicWriteSync(this.file('devices.json'), JSON.stringify(file, null, 2));
  }

  private readPendingPairing(): { codeHash: Buffer; expiresAt: number } | null {
    let raw: unknown;
    try {
      raw = JSON.parse(readContainedFileSync(this.root, this.file(PENDING_PAIRING_FILE)));
    } catch {
      return null;
    }
    if (
      !isObject(raw)
      || typeof raw.codeHashHex !== 'string'
      || !/^[a-f0-9]{64}$/i.test(raw.codeHashHex)
      || typeof raw.expiresAt !== 'number'
      || !Number.isFinite(raw.expiresAt)
    ) {
      return null;
    }
    return { codeHash: Buffer.from(raw.codeHashHex, 'hex'), expiresAt: raw.expiresAt };
  }

  /** สร้างรหัสจับคู่ 120-bit ใช้ครั้งเดียว อายุ 10 นาที (เก็บเฉพาะ SHA-256 hash ลง pending-pairing.json เพื่อใช้ร่วมข้ามโปรเซส) */
  createPairingCode(nowMs: number = Date.now()): PairingCreateResult {
    const bytes = randomBytes(15);
    const normalized = encodeCrockford(bytes);
    const expiresAt = nowMs + PAIRING_CODE_TTL_MS;
    atomicWriteSync(
      this.file(PENDING_PAIRING_FILE),
      JSON.stringify({ schemaVersion: 1, codeHashHex: sha256Hex(normalized), expiresAt }, null, 2),
    );
    return { code: formatPairingCode(normalized), expiresAt: new Date(expiresAt).toISOString() };
  }

  /** ลบ pending-pairing.json แบบ fail-closed: ยอมรับเฉพาะ ENOENT; error อื่นต้องโยนต่อเพื่อไม่ให้ถือว่ายกเลิกสำเร็จ */
  cancelPendingPairing(): void {
    try {
      fs.unlinkSync(this.file(PENDING_PAIRING_FILE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  /** แลกรหัสแบบ synchronous/atomic: ผ่านได้ครั้งเดียว และลบรหัสก่อนออก token */
  redeemPairingCodeAtomic(
    code: string,
    deviceName: string,
    userAgentSummary: string,
    nowMs: number = Date.now(),
  ): PairingRedeemResult {
    const invalid: PairingRedeemResult = { ok: false, reason: 'invalid_or_expired' };
    if (typeof code !== 'string' || code.length > PAIRING_CODE_MAX_INPUT_LEN) return invalid;
    const pending = this.readPendingPairing();
    if (!pending) return invalid;
    if (nowMs >= pending.expiresAt) {
      this.cancelPendingPairing();
      return invalid;
    }
    const normalized = normalizePairingCode(code);
    if (normalized.length !== 24) return invalid;
    const actual = sha256Buffer(normalized);
    if (actual.length !== pending.codeHash.length || !timingSafeEqual(actual, pending.codeHash)) return invalid;

    // Critical section: ลบไฟล์ hash รหัสจับคู่แบบ synchronous ก่อนออก token กัน double-redeem
    this.cancelPendingPairing();

    const token = randomBytes(32).toString('base64url');
    const nowIso = new Date(nowMs).toISOString();
    const record: PairedDeviceRecord = {
      id: `dev-${randomBytes(6).toString('hex')}`,
      name: String(deviceName || '').trim().slice(0, 80) || 'อุปกรณ์มือถือ',
      tokenHash: sha256Hex(token),
      createdAt: nowIso,
      lastUsedAt: nowIso,
      userAgentSummary: String(userAgentSummary || '').trim().slice(0, 120) || 'ไม่ทราบเบราว์เซอร์',
    };
    const file = this.readDevices();
    file.devices.push(record);
    this.writeDevices(file);
    return { ok: true, token, device: publicDevice(record) };
  }

  /** ตรวจ per-device token (SHA-256 + timingSafeEqual) และอัปเดต lastUsedAt แบบ throttle ≥ 5 นาที */
  verifyDeviceToken(
    rawToken: string,
    nowMs: number = Date.now(),
    opts: { persist?: boolean } = {},
  ): PairedDevicePublic | null {
    if (typeof rawToken !== 'string' || !rawToken) return null;
    const persist = opts.persist !== false;
    let file: DevicesFile;
    try {
      file = this.readDevices();
    } catch {
      return null;
    }
    const actual = Buffer.from(sha256Hex(rawToken), 'hex');
    for (const record of file.devices) {
      const expected = Buffer.from(record.tokenHash, 'hex');
      if (expected.length !== actual.length || !timingSafeEqual(actual, expected)) continue;
      const lastUsed = Date.parse(record.lastUsedAt);
      // Read-only OABC routes must not rewrite devices.json just to record
      // `lastUsedAt`; an authenticated GET stays write-free.
      if (persist && (!Number.isFinite(lastUsed) || nowMs - lastUsed >= DEVICE_LAST_USED_THROTTLE_MS)) {
        record.lastUsedAt = new Date(nowMs).toISOString();
        try {
          this.writeDevices(file);
        } catch {
          // เขียนไม่ได้ก็ยังยืนยันตัวตนได้ด้วย hash ที่อ่านมาแล้ว
        }
      }
      return publicDevice(record);
    }
    return null;
  }

  listPairedDevices(currentDeviceId?: string): PairedDevicePublic[] {
    try {
      return this.readDevices().devices.map((record) => publicDevice(record, currentDeviceId));
    } catch {
      return [];
    }
  }

  revokePairedDevice(deviceId: string): boolean {
    if (typeof deviceId !== 'string' || !deviceId) return false;
    const file = this.readDevices();
    const transaction = this.activePasswordChangeRevocation;
    const inSnapshot = transaction?.snapshot.some((record) => record.id === deviceId) === true;
    const before = file.devices.length;
    file.devices = file.devices.filter((record) => record.id !== deviceId);
    const removed = file.devices.length !== before;
    if (transaction && (removed || inSnapshot)) {
      // บันทึก tombstone ก่อนเขียน เพื่อให้ rollback ไม่คืนชีพอุปกรณ์นี้แม้เขียนล้มเหลว
      transaction.tombstoneIds.add(deviceId);
    }
    if (!removed) {
      // อุปกรณ์ถูกล้างแบบ bulk ไปแล้วในธุรกรรมนี้: ถ้าอยู่ใน snapshot ถือว่าเพิกถอนสำเร็จ
      return transaction !== null && inSnapshot;
    }
    this.writeDevices(file);
    return true;
  }

  revokeAllPairedDevices(): number {
    // อ่าน devices.json ไม่ได้ = ไม่รู้ว่าเพิกถอนครบหรือยัง → ต้องโยน error ไม่ใช่คืน 0 เงียบๆ
    const file = this.readDevices();
    const count = file.devices.length;
    const transaction = this.activePasswordChangeRevocation;
    if (transaction) {
      // ทุก id ที่ bulk-clear ไปแล้วต้องไม่ถูก rollback คืนชีพ
      for (const record of transaction.snapshot) transaction.tombstoneIds.add(record.id);
      for (const record of file.devices) transaction.tombstoneIds.add(record.id);
    }
    if (count) this.writeDevices({ schemaVersion: 1, devices: [] });
    return count;
  }

  /** สำรองข้อมูล — ไม่รวม sessions.json และ devices.json เด็ดขาด */
  async exportBackup() {
    const settings = await this.getSettings();
    const { passwordHash: _hash, passwordSalt: _salt, backup: _backup, ...safeSettings } = settings;
    const profiles = await this.listProfiles();
    const active = await this.activeProfile();
    let departmentsConfig: unknown = null;
    try {
      // Backup export must not follow a symlink/junction that leaves DATA_DIR;
      // an escaping link yields the same `null` as a missing or unreadable file.
      const departmentsFile = this.file('departments-config.json');
      if (await isContainedPath(this.root, departmentsFile)) {
        departmentsConfig = JSON.parse(await fsp.readFile(departmentsFile, 'utf8'));
      }
    } catch {
      departmentsConfig = null;
    }
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      settings: safeSettings,
      profiles,
      activeProfile: active,
      departmentsConfig,
    };
  }

  async importBackup(payload: unknown): Promise<number> {
    if (!isObject(payload)) throw new Error('ไฟล์สำรองไม่ถูกต้อง');
    // ตรวจทุกส่วนให้ผ่านก่อน แล้วค่อยเขียน เพื่อไม่ให้ backup ที่ไม่ผ่าน bounds ทำให้ข้อมูลบางส่วนถูกเขียนทับ
    const roots = this.allowedRoots();
    let nextSettings: Settings | null = null;
    const backupSettings = isObject(payload.settings) ? payload.settings : null;
    if (backupSettings) {
      // backup ไม่เก็บ passwordHash/passwordSalt (exportBackup ตัดออก) และห้ามเขียนทับ credential
      // ของเครื่องนี้ไม่ว่ากรณีใด — ทิ้งฟิลด์ credential ที่ติดมากับไฟล์ แล้วเติมของเดิมกลับตอนเขียน
      // incoming `backup` is never imported; this PC's current backup settings survive.
      const {
        passwordHash: _ignoredHash, passwordSalt: _ignoredSalt, backup: _ignoredBackup, ...importedSettings
      } = backupSettings;
      assertExplicitSundayThresholdsPatch(importedSettings);
      nextSettings = migrateSettings(importedSettings);
      for (const candidate of [nextSettings.optionsPath, nextSettings.sundayThresholdsPath, nextSettings.sundayLatestReadingPath]) {
        if (candidate) validateAllowedReadPath(candidate, roots);
      }
    }
    // L-A: a display projection is never provenance. Refuse an opaque
    // `Profile (prof_<sha8>)` name and two profiles that share one id, so an
    // import can never create a file named after a projection or keep two
    // files for the same profile.
    const assertImportableProfile = (profile: Profile): void => {
      if (OPAQUE_PROFILE_NAME_RE.test(profile.name.trim())) {
        throw new Error('ไฟล์สำรองมีชื่อโปรไฟล์ที่เป็นป้ายกำกับภายใน');
      }
    };
    const profiles: Profile[] = [];
    const importedIds = new Set<string>();
    if (Array.isArray(payload.profiles)) {
      for (const raw of payload.profiles) {
        validateProfileInput(raw);
        const profile = migrateProfile(raw);
        validateProfile(profile);
        assertImportableProfile(profile);
        if (importedIds.has(profile.id)) throw new Error('ไฟล์สำรองมีรหัสโปรไฟล์ซ้ำ');
        importedIds.add(profile.id);
        profiles.push(profile);
      }
    }
    let activeProfile: Profile | null = null;
    let activeMeta: ActiveProfileMeta = {};
    if (isObject(payload.activeProfile)) {
      // ตรวจ bounds ของ payload ดิบก่อน migrate: ห้ามค่าเกินช่วงถูกกลืนเป็น default (H1-3)
      validateProfileInput(payload.activeProfile);
      activeProfile = migrateProfile(payload.activeProfile);
      validateProfile(activeProfile);
      assertImportableProfile(activeProfile);
      // คง activation metadata (label/botName/sources) ของ snapshot ที่สำรองไว้
      activeMeta = this.activeMetadata(payload.activeProfile);
    }
    // M-2a: a saved profile and the active snapshot with the same id must be
    // the same revision. Two different revisions for one id would leave the
    // store with an active copy that no stored profile can reproduce.
    if (activeProfile) {
      const sameId = profiles.find((profile) => profile.id === activeProfile!.id);
      if (sameId && !sameProfileRevision(sameId, activeProfile)) {
        throw new Error('ไฟล์สำรองมี active profile ที่ revision ต่างจากโปรไฟล์ที่บันทึกไว้');
      }
    }

    return this.serializeProfileMutation(() => this.serializeSettingsMutation(async () => {
      // M2: a backup import may set, refresh or leave the active selection, so
      // it advances the in-memory selection generation before touching any file.
      // An import that fails and rolls back fully still leaves older tokens
      // stale (an extra 409), never silently valid.
      this.advanceActiveSelectionGeneration();
      const settingsFile = this.file('settings.json');
      const activeFile = this.file('active-profile.json');
      const departmentsFile = this.file('departments-config.json');
      const profilesDir = this.file('profiles');
      let existingFiles: string[];
      const profileSnapshots = new Map<string, Buffer>();
      let settingsSnapshot: Buffer | null;
      let activeSnapshot: Buffer | null;
      let departmentsSnapshot: Buffer | null;
      try {
        // M-2a: a listing/stat/open failure before the first write must fail
        // closed with an import rollback error, never as a clean import.
        existingFiles = (await listContainedDirectoryStrict(this.root, profilesDir))
          .filter((entry) => entry.toLowerCase().endsWith('.json'));
        for (const name of existingFiles) {
          const snapshot = await this.captureFileBytes(this.file('profiles', name));
          // A listed profile that vanishes (or cannot be opened) during the
          // contained snapshot read is not a null before-image: fail closed.
          if (snapshot === null) throw new PathContainmentError();
          profileSnapshots.set(this.file('profiles', name), snapshot);
        }
        settingsSnapshot = await this.captureFileBytes(settingsFile);
        activeSnapshot = await this.captureFileBytes(activeFile);
        departmentsSnapshot = await this.captureFileBytes(departmentsFile);
      } catch (error) {
        throw new ImportRollbackError(error);
      }
      let settingsOriginalFile: string;
      let activeOriginalFile: string;
      let departmentsOriginalFile: string;
      try {
        settingsOriginalFile = settingsSnapshot === null ? settingsFile : await this.originalSpelling(settingsFile);
        activeOriginalFile = activeSnapshot === null ? activeFile : await this.originalSpelling(activeFile);
        departmentsOriginalFile = departmentsSnapshot === null ? departmentsFile : await this.originalSpelling(departmentsFile);
      } catch (error) {
        throw new ImportRollbackError(error);
      }
      // M-2a: one ordered operation journal. Each write/deletion is appended
      // with the exact spelling used for the operation, the original on-disk
      // spelling that supplied its before-image, and that before-image;
      // reversal walks the journal backwards. The active write is the one
      // exception: it is appended before publication so a failure reported
      // after the replace can still restore the before-image, and reversal
      // treats an entry whose current bytes and spelling already match that
      // before-image as untouched instead of unlinking and recreating it.
      type ImportJournalEntry = {
        kind: 'write' | 'delete';
        file: string;
        originalFile: string;
        before: Buffer | null;
      };
      const journal: ImportJournalEntry[] = [];
      const snapshotFor = async (file: string): Promise<{ file: string; bytes: Buffer } | null> => {
        if (profileSnapshots.has(file)) return { file, bytes: profileSnapshots.get(file)! };
        for (const [knownFile, bytes] of profileSnapshots) {
          if (await this.sameFileIdentity(file, knownFile)) return { file: knownFile, bytes };
        }
        return null;
      };
      // Planned post-import inventory: existing profiles plus this import's
      // successful writes. The final active profile is chosen from this plan,
      // never from a best-effort directory read that can silently skip a file.
      const plannedProfiles = new Map<string, Profile>();
      for (const bytes of profileSnapshots.values()) {
        try {
          const existing = migrateProfile(JSON.parse(bytes.toString('utf8')));
          plannedProfiles.set(existing.id, existing);
        } catch {
          // Unreadable/corrupt files are not importable provenance.
        }
      }

      let restored = 0;
      try {
        if (nextSettings && backupSettings) {
          const next = nextSettings;
          // อ่านค่า credential + remoteAccess.mode ปัจจุบัน และเขียน settings.json ภายใน
          // critical section เดียวกับ saveSettings (สลับโหมดระยะไกล) เพื่อให้โหมดที่เขียนเป็น
          // ค่าจริง ณ ขณะเขียน ไม่ใช่ค่าที่อ่านไว้ตอนต้นแล้วถูกสลับแทรกกลางทาง
          const current = await this.getSettings();
          if (current.passwordHash && current.passwordSalt) {
            next.passwordHash = current.passwordHash;
            next.passwordSalt = current.passwordSalt;
          }
          next.auth = { requirePasswordOnPc: current.auth.requirePasswordOnPc };
          next.backup = current.backup;
          next.remoteAccess.mode = current.remoteAccess.mode;
          // Preserve the host that the active door uses for ingress trust.
          switch (current.remoteAccess.mode) {
            case 'tailscale-funnel':
              next.remoteAccess.tailscaleFunnel = current.remoteAccess.tailscaleFunnel;
              break;
            case 'tailscale-serve':
              next.remoteAccess.tailscaleServe = current.remoteAccess.tailscaleServe;
              break;
            case 'cloudflare-tunnel':
              next.remoteAccess.cloudflareTunnel = current.remoteAccess.cloudflareTunnel;
              break;
          }
          for (const field of SOURCE_PATH_FIELDS) {
            if (!Object.hasOwn(backupSettings, field)) next[field] = current[field];
          }
          await this.atomicWrite(settingsFile, JSON.stringify(next, null, 2));
          journal.push({ kind: 'write', file: settingsFile, originalFile: settingsOriginalFile, before: settingsSnapshot });
          restored += 1;
        }

        for (const profile of profiles) {
          const filename = await this.profileWriteFileName(profile);
          const targetFile = this.file('profiles', filename);
          const before = await snapshotFor(targetFile);
          if (before === null) {
            let occupied = false;
            try {
              await fsp.lstat(targetFile);
              occupied = true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
            }
            if (occupied) throw new Error('ไฟล์โปรไฟล์เป้าหมายถูกกีดกันจากการสำรอง');
          }
          await this.atomicWrite(targetFile, JSON.stringify(profile, null, 2));
          journal.push({ kind: 'write', file: targetFile, originalFile: before?.file ?? targetFile, before: before?.bytes ?? null });
          plannedProfiles.set(profile.id, profile);
          // L-A: one profile id owns exactly one file. A stale file left by a
          // rename or a previous import is removed inside the same queue.
          for (const name of existingFiles) {
            const siblingFile = this.file('profiles', name);
            // L-Aa/L-Ab: on a case-insensitive file system the old name can be
            // the exact file that was just written. Compare file identity, not
            // the spelling, so the cleanup never deletes the new profile.
            if (await this.sameFileIdentity(targetFile, siblingFile)) continue;
            // M-2a: parse the contained pre-import snapshot. A failed reread must
            // not be treated as an irrelevant file (which would skip cleanup and
            // still count the import as clean).
            if (!profileSnapshots.has(siblingFile)) continue;
            const siblingBytes = profileSnapshots.get(siblingFile);
            if (siblingBytes === null || siblingBytes === undefined) continue;
            let existingProfile: Profile;
            try {
              existingProfile = migrateProfile(JSON.parse(siblingBytes.toString('utf8')));
            } catch {
              continue;
            }
            if (existingProfile.id === profile.id) {
              try {
                await fsp.rm(siblingFile, { force: true });
              } catch {
                throw new Error('ไฟล์สำรองลบไฟล์โปรไฟล์เดิมไม่สำเร็จ');
              }
              journal.push({ kind: 'delete', file: siblingFile, originalFile: siblingFile, before: siblingBytes });
            }
          }
          restored += 1;
        }
        if (isObject(payload.departmentsConfig)) {
          await this.atomicWrite(departmentsFile, JSON.stringify(payload.departmentsConfig, null, 2));
          journal.push({ kind: 'write', file: departmentsFile, originalFile: departmentsOriginalFile, before: departmentsSnapshot });
          restored += 1;
        }
        // M-2: resolve and refresh the final active profile inside this queue,
        // after the profile writes, so a concurrent save/activate cannot be
        // overwritten by a stale snapshot and an import that replaces the active
        // id activates the new content.
        if (activeProfile) {
          // R5a: journal the active write before publishing it, so a failure
          // reported after the rename has already replaced the entry can still
          // restore the original spelling and bytes. If setActive fails before
          // touching the entry, reversal sees the before-image (bytes and
          // directory-entry spelling) still on disk and deliberately does no
          // delete-and-rewrite, which would otherwise remove the only copy when
          // the restoring rename also fails.
          journal.push({ kind: 'write', file: activeFile, originalFile: activeOriginalFile, before: activeSnapshot });
          await this.setActive(activeProfile, activeMeta);
          restored += 1;
        } else {
          // M-2a: decide from the contained pre-import snapshot and the planned
          // post-import inventory, never a second read that maps a read failure
          // to null and silently skips the refresh.
          let rawActive: unknown = null;
          if (activeSnapshot !== null) {
            try { rawActive = JSON.parse(activeSnapshot.toString('utf8')); } catch { rawActive = null; }
          }
          const activeId = isObject(rawActive) ? canonicalProfileId(rawActive.id) : '';
          if (activeId) {
            const finalProfile = plannedProfiles.get(activeId) ?? null;
            if (finalProfile) {
              const meta = this.activeMetadata(rawActive);
              if (nextSettings) delete meta.sources;
              // R5a/R6a: journal before publishing so a post-rename failure can
              // restore the original active entry. Reversal leaves the entry
              // untouched when its bytes and spelling still match this
              // before-image (same reason as the explicit-active branch).
              journal.push({ kind: 'write', file: activeFile, originalFile: activeOriginalFile, before: activeSnapshot });
              await this.setActive(finalProfile, meta);
            } else if (nextSettings) {
              // A settings-only import cannot refresh an active projection when
              // its profile is not saved on this machine; remove the stale
              // pointer instead of leaving it bound to old sources.
              journal.push({ kind: 'delete', file: activeFile, originalFile: activeOriginalFile, before: activeSnapshot });
              await fsp.rm(activeFile, { force: true });
            }
          }
        }
      } catch (error) {
        const restoredAll = await this.restoreImportJournal(journal);
        if (!restoredAll) throw new ImportRollbackError(error);
        throw error;
      }
      return restored;
    }));
  }

  /** L-Aa: both existing names resolve to the same file on this file system. A
   * non-ENOENT identity lookup error fails closed instead of looking like a
   * different file (which would allow an aliased cleanup to delete the target). */
  private async sameFileIdentity(left: string, right: string): Promise<boolean> {
    if (path.resolve(left) === path.resolve(right)) return true;
    const identity = async (file: string): Promise<string | null> => {
      try {
        return await fsp.realpath(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw error;
      }
    };
    const [leftReal, rightReal] = await Promise.all([identity(left), identity(right)]);
    // Compare the canonical spelling exactly: on a case-insensitive file system
    // both names resolve to the same on-disk casing, while two distinct files
    // on a case-sensitive volume keep their different casing. A name that does
    // not exist yet has no file identity.
    if (leftReal === null || rightReal === null) return false;
    return leftReal === rightReal;
  }

  /**
   * R6a/R14-M1: true when the live directory entry already is the captured
   * before-image, both in bytes and in its exact directory-entry spelling.
   * An inspection failure propagates so a rollback reports a partial failure
   * rather than guessing and risk unlinking the only copy on disk.
   */
  private async entryStillOriginal(file: string, originalFile: string, before: Buffer | null): Promise<boolean> {
    const current = await this.captureFileBytes(file);
    if (before === null) return current === null;
    if (current === null || Buffer.compare(current, before) !== 0) return false;
    return (await this.originalSpelling(file)) === originalFile;
  }

  /** R6a: journal-shaped wrapper around `entryStillOriginal`. */
  private async journalEntryStillOriginal(entry: {
    file: string;
    originalFile: string;
    before: Buffer | null;
  }): Promise<boolean> {
    return this.entryStillOriginal(entry.file, entry.originalFile, entry.before);
  }

  /**
   * M-2a: reverse the ordered operation journal in reverse order. Every
   * operation is attempted independently; any failed reversal returns false so
   * the caller reports `ImportRollbackError` instead of a clean failure.
   * R6a: an entry that already matches its before-image is left untouched, so
   * a persistent failure before the forward replace cannot make rollback
   * unlink an intact entry and then fail to recreate it.
   */
  private async restoreImportJournal(journal: Array<{
    kind: 'write' | 'delete';
    file: string;
    originalFile: string;
    before: Buffer | null;
  }>): Promise<boolean> {
    let ok = true;
    for (let index = journal.length - 1; index >= 0; index -= 1) {
      const entry = journal[index];
      try {
        if (await this.journalEntryStillOriginal(entry)) continue;
        if (entry.before === null) {
          await fsp.rm(entry.file, { force: true });
        } else if (entry.kind === 'write' && entry.originalFile !== entry.file) {
          await fsp.rm(entry.file, { force: true });
          await this.atomicWriteBytes(entry.originalFile, entry.before);
        } else {
          await this.atomicWriteBytes(entry.originalFile, entry.before);
        }
      } catch {
        ok = false;
      }
    }
    return ok;
  }
}

export { buildDefaultProfile as defaultProfile };

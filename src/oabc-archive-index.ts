// OABC P2 local History/Reports archive and INDEX transaction core.
//
// Scope (DESIGN.md §5 "ระบบไฟล์รายงาน 8 ข้อ" items 1–5 and 7, §7 History):
//
//   jobs/active/item-<number>-<slug>/  ->  jobs/archive/YYYY-MM/item-<number>-<slug>/
//   jobs/archive/YYYY-MM/INDEX.md     ->  derived UTF-8 table of contents
//
// This module never calls Orca, never closes or answers an item, never talks to
// the network, never touches the live DATA_DIR and never reads or writes a
// private/public Git repository. Every filesystem read and write goes through an
// injected `ArchiveFileSystem`; the caller supplies the approved jobs root, the
// already-verified Orca item/project/bot metadata and the observed item state.
//
// Safety rules enforced here:
//   - the approved root must be an absolute local directory (no UNC/device
//     path, traversal, reparse/link ancestor or volume root);
//   - every scanned entry must be an ordinary file/directory; symlinks,
//     junctions and other reparse points fail closed;
//   - entry names and resolved paths must stay inside the approved root;
//   - item folders, slugs, IDs, dates and front matter are strictly parsed;
//   - titles used in INDEX rows reject HTML/script and Markdown link injection;
//   - duplicate item IDs/numbers fail closed; unknown folders/metadata are
//     preserved as quarantine/review entries and are never guessed into INDEX;
//   - preview never mutates anything and is bound by a canonical digest;
//   - commit requires an injected owner confirmation bound to the preview
//     digest + item version + idempotency key, re-reads item state immediately
//     before file I/O, keeps a recoverable journal and is idempotent on retry;
//   - an ambiguous Orca close receipt is a typed blocked result telling the
//     owner to finish in Orca and use "Archive Existing Closed Item".

import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { TextDecoder } from 'node:util';

export const ARCHIVE_INDEX_SCHEMA_VERSION = 1;
export const ARCHIVE_DIR_NAME = 'archive';
export const ARCHIVE_ACTIVE_DIR_NAME = 'active';
export const ARCHIVE_INDEX_FILE_NAME = 'INDEX.md';
export const ARCHIVE_BRIEF_FILE_NAME = 'BRIEF.md';
export const ARCHIVE_FINAL_REPORT_FILE_NAME = 'FINAL_REPORT.md';
export const ARCHIVE_JOURNAL_DIR_NAME = '.journal';
export const ARCHIVE_MAX_FILES = 512;
export const ARCHIVE_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const ARCHIVE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const ARCHIVE_MAX_BRIEF_BYTES = 1024 * 1024;
export const ARCHIVE_MAX_INDEX_BYTES = 4 * 1024 * 1024;
export const ARCHIVE_MAX_DEPTH = 8;
export const ARCHIVE_MAX_TITLE_LENGTH = 200;
export const ARCHIVE_MAX_SLUG_LENGTH = 80;
export const ARCHIVE_MAX_ITEM_NUMBER = 999_999_999;

/**
 * The exact action shown when an Orca close receipt or item state is ambiguous.
 * The owner must finish in Orca; this module never simulates the owner, closes
 * an item or mutates item state.
 */
export const ARCHIVE_FINISH_IN_ORCA_ACTION =
  'Finish closing the item in Orca, then use Archive Existing Closed Item.';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FOLDER_PATTERN = /^item-([1-9][0-9]{0,8})-([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const MONTH_PATTERN = /^([0-9]{4})-([0-9]{2})$/;
const ISO_DATE_TIME_PATTERN =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{3}))?(Z|[+-][0-9]{2}:[0-9]{2})$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const MARKDOWN_INLINE_LINK_PATTERN = /!?\[[^\]]*\]\(/;
const MARKDOWN_REFERENCE_LINK_PATTERN = /!?\[[^\]]*\]\[[^\]]*\]/;
const MARKDOWN_REFERENCE_DEFINITION_PATTERN = /^\s{0,3}\[[^\]]+\]:/m;
const SCRIPT_SCHEME_PATTERN = /(?:javascript|vbscript|data)\s*:/i;
const HTML_TAG_PATTERN = /<\/?[A-Za-z!][^>]*>/;
const JOURNAL_TEMP_FILE_PATTERN = /^\.[a-f0-9]{64}\.json\.tmp$/;
const INDEX_TEMP_FILE_PATTERN = /^\.INDEX\.[a-f0-9]{64}\.tmp$/;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const IS_WINDOWS = process.platform === 'win32';

const JOURNAL_PHASES: readonly ArchiveJournalPhase[] = [
  'prepared',
  'moving',
  'moved',
  'indexing',
  'complete',
  'failed',
];

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface VerifiedArchiveItem {
  readonly itemId: string;
  readonly itemNumber: number;
  readonly slug: string;
  readonly title: string;
  readonly projectId: string;
  readonly botId: string;
  /** Opaque Orca item version observed before the preview. */
  readonly version: string;
  /** ISO-8601 close timestamp with an explicit UTC offset or `Z`. */
  readonly closedAt: string;
}

export type ArchiveItemStatus = 'open' | 'closing' | 'closed' | 'unknown';
export type ArchiveCloseReceipt = 'confirmed' | 'ambiguous' | 'missing' | 'unknown';

export interface ArchiveItemState {
  readonly status: ArchiveItemStatus;
  readonly version: string;
  readonly closeReceipt: ArchiveCloseReceipt;
}

export interface ArchiveItemStateReader {
  read(itemId: string): Promise<ArchiveItemState>;
}

export type ArchiveEntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface ArchiveEntryStat {
  readonly kind: ArchiveEntryKind;
  readonly size: number;
  readonly mtimeMs: number;
  /** Optional native hook for reparse tags Node does not surface. */
  readonly reparsePoint?: boolean;
  /** Hard-link count, when the provider exposes it. */
  readonly nlink?: number;
  /** Stable object identity (device + inode), when the provider exposes it. */
  readonly identity?: string;
}

/** Injected filesystem boundary. All paths are absolute local paths. */
export interface ArchiveFileSystem {
  lstat(absolutePath: string): Promise<ArchiveEntryStat | null>;
  realpath(absolutePath: string): Promise<string>;
  readdir(absolutePath: string): Promise<readonly string[]>;
  readFile(absolutePath: string): Promise<Buffer>;
  writeFile(absolutePath: string, data: Buffer | string): Promise<void>;
  /**
   * Create a brand-new file and fail when anything already exists at the path.
   * Temporary publication objects must use this instead of a truncating write.
   */
  createExclusive?(absolutePath: string, data: Buffer | string): Promise<void>;
  rename(fromPath: string, toPath: string): Promise<void>;
  mkdir(absolutePath: string): Promise<void>;
  /** Optional durable-data flush before a rename, where the provider supports it. */
  syncFile?(absolutePath: string): Promise<void>;
  /** Optional removal hook so failed publications can clean up their temp file. */
  remove?(absolutePath: string): Promise<void>;
  /** Optional volume identity (device/volume serial) for same-volume proof. */
  volumeIdentity?(absolutePath: string): Promise<string>;
}

export interface ArchiveInventoryFile {
  readonly relativePath: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ArchiveFrontMatter {
  readonly itemId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly title?: string;
  readonly closedAt?: string;
  readonly itemNumber?: number;
  readonly slug?: string;
}

export interface ArchiveIndexEntry {
  readonly itemId: string;
  readonly itemNumber: number;
  readonly slug: string;
  readonly title: string;
  readonly projectId: string;
  readonly botId: string;
  readonly itemVersion: string;
  readonly closedAt: string;
  readonly localDate: string;
  readonly month: string;
  readonly folderName: string;
  readonly relativePath: string;
  readonly row: string;
}

export interface ArchiveQuarantineEntry {
  readonly relativePath: string;
  readonly reason:
    | 'unknown-item'
    | 'unknown-metadata'
    | 'metadata-mismatch'
    | 'month-mismatch'
    | 'unrecognized-entry'
    | 'unrecognized-folder'
    | 'unrecognized-month';
}

export interface ArchiveMonthSummary {
  readonly month: string;
  readonly indexPath: string;
  readonly content: string;
  readonly digest: string;
  readonly rows: readonly string[];
  readonly entries: readonly ArchiveIndexEntry[];
}

export type ArchiveProblemCode =
  | 'INVALID_INPUT'
  | 'INVALID_ROOT'
  | 'UNSAFE_ROOT'
  | 'ROOT_MISSING'
  | 'OUT_OF_ROOT'
  | 'TRAVERSAL'
  | 'UNSAFE_NAME'
  | 'ALIAS_COLLISION'
  | 'LINK_OR_REPARSE'
  | 'MALFORMED_FRONT_MATTER'
  | 'DUPLICATE_ITEM_ID'
  | 'DUPLICATE_ITEM_NUMBER'
  | 'HTML_INJECTION'
  | 'INVALID_MONTH'
  | 'INVALID_INDEX'
  | 'INDEX_CONFLICT'
  | 'UNREADABLE_ENTRY'
  | 'ITEM_STATE_UNKNOWN'
  | 'ITEM_NOT_CLOSED'
  | 'AMBIGUOUS_UPSTREAM_RECEIPT'
  | 'ITEM_VERSION_MISMATCH'
  | 'FINAL_REPORT_MISSING'
  | 'FINAL_REPORT_INVALID'
  | 'SOURCE_MISSING'
  | 'DESTINATION_EXISTS'
  | 'ALREADY_ARCHIVED_ELSEWHERE'
  | 'VOLUME_MISMATCH'
  | 'PREVIEW_STALE'
  | 'CONFIRMATION_INVALID'
  | 'CONFIRMATION_REJECTED'
  | 'ITEM_CHANGED'
  | 'JOURNAL_UNAVAILABLE'
  | 'WRITE_FAILED'
  | 'INTEGRITY_MISMATCH'
  | 'INDEX_REBUILD_FAILED'
  | 'RECOVERY_REQUIRED';

export interface ArchiveFailure {
  readonly ok: false;
  readonly code: ArchiveProblemCode;
  readonly message: string;
  readonly relativePath?: string;
}

export interface ArchiveScanSuccess {
  readonly ok: true;
  readonly entries: readonly ArchiveIndexEntry[];
  readonly quarantine: readonly ArchiveQuarantineEntry[];
  readonly months: readonly ArchiveMonthSummary[];
  /**
   * Every well-formed archive folder whose BRIEF named an item ID, even when the
   * folder slug/number/metadata did not match. Used for collision detection.
   */
  readonly archivedItems: readonly ArchiveArchivedItemLocation[];
}

export interface ArchiveArchivedItemLocation {
  readonly itemId: string;
  readonly itemNumber: number;
  readonly month: string;
  readonly folderName: string;
  readonly relativePath: string;
}

export type ArchiveScanResult = ArchiveScanSuccess | ArchiveFailure;

export interface ArchiveScanRequest {
  readonly approvedJobsRoot: string;
  readonly verifiedItems: readonly VerifiedArchiveItem[];
  /** Local UTC offset used to derive the close date and month. */
  readonly timeZoneOffsetMinutes: number;
  readonly fileSystem?: ArchiveFileSystem;
}

export interface ArchivePreviewRequest {
  readonly approvedJobsRoot: string;
  readonly item: VerifiedArchiveItem;
  /** Other archived items with verified Orca metadata, for collision detection. */
  readonly verifiedItems?: readonly VerifiedArchiveItem[];
  readonly observedItemState: ArchiveItemState;
  readonly timeZoneOffsetMinutes: number;
  readonly fileSystem?: ArchiveFileSystem;
}

export interface ArchiveFinalReportInspection {
  readonly present: boolean;
  readonly valid: boolean;
  readonly bytes: number;
  readonly sha256: string | null;
  readonly problems: readonly string[];
}

export interface ArchiveIndexDiff {
  readonly path: string;
  readonly exists: boolean;
  readonly before: string;
  readonly after: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly addedRows: readonly string[];
  readonly removedRows: readonly string[];
}

export interface ArchiveCollisionReport {
  readonly destinationExists: boolean;
  readonly archivedElsewhere: boolean;
  readonly duplicateItemNumber: boolean;
  readonly indexRowConflict: boolean;
  readonly codes: readonly string[];
}

/**
 * Truthful description of what this commit attempt (or a previous interrupted
 * attempt resumed from the journal) already changed. A failed result after the
 * folder rename must never imply that no movement happened, and a missing or
 * unreadable observation must never be collapsed into a positive fact.
 *
 * `moved` is `true` only when the source is observed absent and the archive
 * destination is observed as a directory. A foreign or non-directory
 * destination, or either path being unreadable, yields `null` (unknown/conflict)
 * rather than a claim that the item is not archived.
 */
export interface ArchiveEffectReport {
  readonly moved: boolean | null;
  readonly indexUpdated: boolean;
  readonly sourceExists: boolean | null;
  readonly destinationExists: boolean | null;
  readonly indexExists: boolean | null;
  readonly journalPhase: ArchiveJournalPhase | null;
  readonly requiredAction: string;
}

export interface ArchivePreview {
  readonly ok: true;
  readonly status: 'ready' | 'already-archived';
  readonly item: VerifiedArchiveItem;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly month: string;
  readonly monthIndexPath: string;
  readonly localDate: string;
  readonly folderName: string;
  readonly row: string;
  readonly finalReport: ArchiveFinalReportInspection;
  readonly inventory: readonly ArchiveInventoryFile[];
  readonly inventoryDigest: string;
  readonly itemVersion: string;
  readonly indexDiff: ArchiveIndexDiff;
  readonly indexNeedsUpdate: boolean;
  readonly collisions: ArchiveCollisionReport;
  readonly quarantine: readonly ArchiveQuarantineEntry[];
  readonly previewDigest: string;
  readonly idempotencyKey: string;
}

/**
 * Bounded, path-free disposition of a publication temporary object. It records
 * whether an object was proven removed/absent or may remain and why, so callers
 * never infer retention from a message string.
 */
export type ArchiveTemporaryState =
  | 'not-created'
  | 'absent'
  | 'removed'
  | 'unsupported-removal'
  | 'unproven-owner'
  | 'unproven-identity'
  | 'unproven-links'
  | 'uncertain-effect'
  | 'unreadable'
  | 'removal-failed'
  | 'existence-unknown';

/**
 * Bounded, path-free classification of the provider error that caused a
 * failure. A name/code may be exposed; the provider message, stack, arguments
 * and any path remain internal.
 */
export interface ArchiveProviderErrorInfo {
  readonly name: string | null;
  readonly code: string | null;
}

/**
 * Verified state of the publication attempt for a month INDEX. `verified`
 * means the expected bytes were observed at the INDEX path, `mismatched` that
 * the path holds different content, `unverified` that it could not be read
 * back, and `not-published` that no INDEX was installed by the attempt.
 */
export type ArchiveIndexPublicationState =
  | 'verified'
  | 'mismatched'
  | 'unverified'
  | 'not-published';

export interface ArchiveBlocked {
  readonly ok: false;
  readonly blocked: true;
  readonly code: ArchiveProblemCode;
  readonly message: string;
  readonly requiredAction?: string;
  readonly relativePath?: string;
  readonly collisions?: ArchiveCollisionReport;
  readonly effects?: ArchiveEffectReport;
  /**
   * Bounded, path-free detail for a failed journal write. It separates a plain
   * store failure from a temporary object that was retained because ownership
   * could not be proven or cleanup failed.
   */
  readonly journalFailure?: ArchiveJournalFailure;
  /**
   * Disposition of an INDEX publication temporary when the write failed, so a
   * retained object is reported without parsing the message.
   */
  readonly temporaryState?: ArchiveTemporaryState;
  /**
   * Observed retention of the exact owned INDEX temporary: `true` only when the
   * object bound to this publication was seen at its path, `false` only when
   * absence was observed, and `null` when ownership or the current state could
   * not be proven. Unknown is never collapsed into either boolean.
   */
  readonly temporaryRetained?: boolean | null;
  /**
   * Observed presence of the temporary pathname, independent of ownership. This
   * is separate from `temporaryRetained` so a foreign or unproven object is
   * neither called owned nor called absent.
   */
  readonly temporaryPathPresent?: boolean | null;
  /**
   * Verified state of a failed INDEX publication: published-but-unverified,
   * verified, mismatched, or not published at all.
   */
  readonly indexPublication?: ArchiveIndexPublicationState;
  /** Safe, bounded provider error classification; never a message or path. */
  readonly providerError?: ArchiveProviderErrorInfo;
}

export type ArchivePreviewResult = ArchivePreview | ArchiveBlocked;

export interface ArchiveOwnerConfirmationBinding {
  readonly previewDigest: string;
  readonly itemVersion: string;
  readonly idempotencyKey: string;
  readonly itemId: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
}

export interface ArchiveOwnerConfirmationPort {
  confirm(binding: ArchiveOwnerConfirmationBinding): Promise<boolean>;
}

export type ArchiveJournalPhase =
  | 'prepared'
  | 'moving'
  | 'moved'
  | 'indexing'
  | 'complete'
  | 'failed';

export interface ArchiveJournalRecord {
  readonly schemaVersion: 1;
  readonly idempotencyKey: string;
  readonly previewDigest: string;
  readonly itemId: string;
  readonly itemNumber: number;
  readonly itemVersion: string;
  readonly sourcePath: string;
  readonly destinationPath: string;
  readonly month: string;
  readonly indexPath: string;
  readonly row: string;
  readonly inventory: readonly ArchiveInventoryFile[];
  readonly phase: ArchiveJournalPhase;
  readonly updatedAt: string;
  readonly lastError?: string;
}

export interface ArchiveJournalStore {
  load(idempotencyKey: string): Promise<ArchiveJournalRecord | null>;
  save(record: ArchiveJournalRecord): Promise<void>;
}

export type ArchiveJournalFailureKind =
  | 'journal-unavailable'
  | 'temporary-unowned'
  | 'temporary-unremoved'
  | 'temporary-retention-unknown';

export interface ArchiveJournalFailure {
  readonly kind: ArchiveJournalFailureKind;
  /**
   * Observed retention of the exact owned journal temporary: `true` only when
   * the object bound to this publication was seen at its path, `false` only
   * when absence was observed, and `null` when ownership or the current state
   * could not be proven.
   */
  readonly temporaryRetained: boolean | null;
  /** Bounded disposition of the failed journal temporary. */
  readonly temporaryState: ArchiveTemporaryState;
  /** Observed presence of the temporary pathname, independent of ownership. */
  readonly temporaryPathPresent: boolean | null;
  /** Safe, bounded provider error classification; never a message or path. */
  readonly providerError?: ArchiveProviderErrorInfo;
}

/**
 * Bounded typed failure raised by the durable file journal store. Callers use
 * `kind` to distinguish an ordinary journal write failure from a temporary
 * object that remains because its ownership could not be proven or cleanup
 * failed. The message never includes a filesystem path or record contents. The
 * original provider errors are retained internally for tests and diagnostics
 * but never serialized into the public failure.
 */
export class ArchiveJournalStoreError extends Error {
  readonly code: ArchiveJournalFailureKind;
  readonly temporaryRetained: boolean | null;
  readonly temporaryState: ArchiveTemporaryState;
  readonly temporaryPathPresent: boolean | null;
  readonly providerError?: ArchiveProviderErrorInfo;
  readonly causes: readonly unknown[];

  constructor(
    code: ArchiveJournalFailureKind,
    message: string,
    temporaryRetained: boolean | null = false,
    temporaryState: ArchiveTemporaryState = 'not-created',
    options: {
      readonly temporaryPathPresent?: boolean | null;
      readonly providerError?: ArchiveProviderErrorInfo;
      readonly causes?: readonly unknown[];
    } = {},
  ) {
    super(message);
    this.name = 'ArchiveJournalStoreError';
    this.code = code;
    this.temporaryRetained = temporaryRetained;
    this.temporaryState = temporaryState;
    this.temporaryPathPresent = options.temporaryPathPresent ?? null;
    this.providerError = options.providerError;
    this.causes = options.causes ?? [];
  }
}

export interface ArchiveCommitRequest {
  readonly previewRequest: ArchivePreviewRequest;
  readonly previewDigest: string;
  readonly itemVersion: string;
  readonly idempotencyKey: string;
  readonly ownerConfirmation: ArchiveOwnerConfirmationPort;
  readonly itemStateReader: ArchiveItemStateReader;
  readonly journal: ArchiveJournalStore;
  readonly fileSystem?: ArchiveFileSystem;
  readonly now?: () => string;
}

export interface ArchiveCommitSuccess {
  readonly ok: true;
  readonly status: 'archived' | 'already-archived';
  readonly moved: boolean;
  readonly indexUpdated: boolean;
  readonly itemId: string;
  readonly destinationPath: string;
  readonly monthIndexPath: string;
  readonly previewDigest: string;
  readonly idempotencyKey: string;
  readonly journalPhase: ArchiveJournalPhase;
}

export type ArchiveCommitResult = ArchiveCommitSuccess | ArchiveBlocked;

// ---------------------------------------------------------------------------
// Small deterministic helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function normalizeForCompare(value: string): string {
  const normalized = value.normalize('NFC');
  return IS_WINDOWS ? normalized.toLowerCase() : normalized;
}

function pathsEqual(left: string, right: string): boolean {
  return normalizeForCompare(path.resolve(left)) === normalizeForCompare(path.resolve(right));
}

function isContained(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative === '') return true;
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false;
  if (path.isAbsolute(relative)) return false;
  return normalizeForCompare(relative).startsWith('..') === false;
}

function utf8Bytes(value: string): Buffer {
  return Buffer.from(value, 'utf8');
}

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableCompare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort(stableCompare);
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  throw new Error('unsupported canonical value');
}

/** Stable, deterministic implementation of the documented local close date. */
export function archiveLocalDate(closedAt: string, offsetMinutes: number): string {
  if (!isValidOffset(offsetMinutes)) throw new Error('invalid offset');
  const match = ISO_DATE_TIME_PATTERN.exec(closedAt);
  if (!match) throw new Error('invalid timestamp');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = match[7] === undefined ? 0 : Number(match[7]);
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new Error('invalid timestamp');
  if (hour > 23 || minute > 59 || second > 59) throw new Error('invalid timestamp');
  const utcMillis = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(utcMillis);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    throw new Error('invalid timestamp');
  }
  let sourceOffset = 0;
  if (match[8] !== 'Z') {
    const sign = match[8].startsWith('-') ? -1 : 1;
    const offsetHour = Number(match[8].slice(1, 3));
    const offsetMinute = Number(match[8].slice(4, 6));
    if (offsetHour > 14 || (offsetHour === 14 && offsetMinute > 0) || offsetMinute > 59) throw new Error('invalid timestamp');
    sourceOffset = sign * (offsetHour * 60 + offsetMinute) * 60_000;
  }
  const local = new Date(utcMillis - sourceOffset + offsetMinutes * 60_000);
  const localYear = String(local.getUTCFullYear()).padStart(4, '0');
  const localMonth = String(local.getUTCMonth() + 1).padStart(2, '0');
  const localDay = String(local.getUTCDate()).padStart(2, '0');
  return `${localYear}-${localMonth}-${localDay}`;
}

function archiveMonthOf(localDate: string): string {
  return localDate.slice(0, 7);
}

/**
 * Parse an ISO-8601 close timestamp to the exact UTC instant. The timezone
 * offset is part of the identity, so two timestamps on the same UTC date but
 * at different instants never compare equal.
 */
export function archiveClosedAtInstant(closedAt: string): number {
  const match = ISO_DATE_TIME_PATTERN.exec(closedAt);
  if (!match) throw new Error('invalid timestamp');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = match[7] === undefined ? 0 : Number(match[7]);
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new Error('invalid timestamp');
  if (hour > 23 || minute > 59 || second > 59) throw new Error('invalid timestamp');
  const utcMillis = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const check = new Date(utcMillis);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    throw new Error('invalid timestamp');
  }
  let sourceOffset = 0;
  if (match[8] !== 'Z') {
    const sign = match[8].startsWith('-') ? -1 : 1;
    const offsetHour = Number(match[8].slice(1, 3));
    const offsetMinute = Number(match[8].slice(4, 6));
    if (offsetHour > 14 || (offsetHour === 14 && offsetMinute > 0) || offsetMinute > 59) throw new Error('invalid timestamp');
    sourceOffset = sign * (offsetHour * 60 + offsetMinute) * 60_000;
  }
  return utcMillis - sourceOffset;
}

function isValidOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -840 && value <= 840;
}

function isValidItemNumber(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= 1
    && value <= ARCHIVE_MAX_ITEM_NUMBER
  );
}

function isValidOpaqueId(value: unknown): value is string {
  return (
    isNonBlankString(value)
    && value.length <= 200
    && !CONTROL_CHAR_PATTERN.test(value)
    && !value.includes('/')
    && !value.includes('\\')
    && !/[<>{}\[\]`]/.test(value)
    && !MARKDOWN_INLINE_LINK_PATTERN.test(value)
    && !MARKDOWN_REFERENCE_LINK_PATTERN.test(value)
    && !SCRIPT_SCHEME_PATTERN.test(value)
    && !HTML_TAG_PATTERN.test(value)
    && value !== '.'
    && value !== '..'
  );
}

function validateIndexText(value: unknown): value is string {
  return (
    isNonBlankString(value)
    && value.length <= ARCHIVE_MAX_TITLE_LENGTH
    && !CONTROL_CHAR_PATTERN.test(value)
    && !value.includes('·')
    && !value.includes('<')
    && !value.includes('>')
    && !HTML_TAG_PATTERN.test(value)
    && !SCRIPT_SCHEME_PATTERN.test(value)
    && !MARKDOWN_INLINE_LINK_PATTERN.test(value)
    && !MARKDOWN_REFERENCE_LINK_PATTERN.test(value)
    && !MARKDOWN_REFERENCE_DEFINITION_PATTERN.test(value)
  );
}

function validateSlug(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= ARCHIVE_MAX_SLUG_LENGTH
    && SLUG_PATTERN.test(value)
  );
}

function validateItem(item: VerifiedArchiveItem): ArchiveFailure | { ok: true } {
  if (!isRecord(item)) return fail('INVALID_INPUT', 'Archive item metadata is invalid.');
  if (!isValidOpaqueId(item.itemId)) {
    return fail('INVALID_INPUT', 'Archive item ID is invalid.');
  }
  if (!isValidItemNumber(item.itemNumber)) {
    return fail('INVALID_INPUT', 'Archive item number is invalid.');
  }
  if (!validateSlug(item.slug)) {
    return fail('INVALID_INPUT', 'Archive item slug is invalid.');
  }
  if (!validateIndexText(item.title)) {
    return fail('HTML_INJECTION', 'Archive title contains unsafe markup.');
  }
  if (!isValidOpaqueId(item.projectId) || !isValidOpaqueId(item.botId)) {
    return fail('INVALID_INPUT', 'Archive project or bot ID is invalid.');
  }
  if (!isNonBlankString(item.version) || item.version.length > 200 || CONTROL_CHAR_PATTERN.test(item.version)) {
    return fail('INVALID_INPUT', 'Archive item version is invalid.');
  }
  try {
    archiveLocalDate(item.closedAt, 0);
  } catch {
    return fail('INVALID_INPUT', 'Archive close timestamp is invalid.');
  }
  return { ok: true };
}

function validateVerifiedItems(
  items: readonly VerifiedArchiveItem[],
): ArchiveFailure | { ok: true } {
  if (!Array.isArray(items)) return fail('INVALID_INPUT', 'Verified item metadata must be a list.');
  if (items.length > 10_000) return fail('INVALID_INPUT', 'Too many verified items.');
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const item of items) {
    const checked = validateItem(item);
    if (!checked.ok) return checked;
    if (ids.has(item.itemId)) {
      return fail('DUPLICATE_ITEM_ID', 'Verified item metadata contains a duplicate item ID.');
    }
    if (numbers.has(item.itemNumber)) {
      return fail('DUPLICATE_ITEM_NUMBER', 'Verified item metadata contains a duplicate item number.');
    }
    ids.add(item.itemId);
    numbers.add(item.itemNumber);
  }
  return { ok: true };
}

function previewMetadataList(item: VerifiedArchiveItem, extra: readonly VerifiedArchiveItem[] | undefined): VerifiedArchiveItem[] {
  const others = (extra ?? []).filter((candidate) => candidate.itemId !== item.itemId);
  return [item, ...others];
}

function fail(
  code: ArchiveProblemCode,
  message: string,
  relativePath?: string,
): ArchiveFailure {
  return relativePath === undefined
    ? { ok: false, code, message }
    : { ok: false, code, message, relativePath };
}

function blocked(
  code: ArchiveProblemCode,
  message: string,
  requiredAction?: string,
  relativePath?: string,
  collisions?: ArchiveCollisionReport,
  effects?: ArchiveEffectReport,
  journalFailure?: ArchiveJournalFailure,
  temporaryState?: ArchiveTemporaryState,
  temporaryRetained?: boolean | null,
  detail?: ArchiveBlockedInternalDetail,
): ArchiveBlocked {
  const result: ArchiveBlocked = {
    ok: false,
    blocked: true,
    code,
    message,
    ...(requiredAction === undefined ? {} : { requiredAction }),
    ...(relativePath === undefined ? {} : { relativePath }),
    ...(collisions === undefined ? {} : { collisions }),
    ...(effects === undefined ? {} : { effects }),
    ...(journalFailure === undefined ? {} : { journalFailure }),
    ...(temporaryState === undefined ? {} : { temporaryState }),
    ...(temporaryRetained === undefined ? {} : { temporaryRetained }),
    ...(detail?.temporaryPathPresent === undefined
      ? {}
      : { temporaryPathPresent: detail.temporaryPathPresent }),
    ...(detail?.indexPublication === undefined
      ? {}
      : { indexPublication: detail.indexPublication }),
    ...(detail?.providerError === undefined
      ? journalFailure?.providerError === undefined
        ? {}
        : { providerError: journalFailure.providerError }
      : { providerError: detail.providerError }),
  };
  const inherited = journalFailure === undefined ? [] : archiveFailureCauses(journalFailure);
  return recordCauses(result, ...(detail?.causes ?? []), ...inherited);
}

interface ArchiveBlockedInternalDetail {
  readonly temporaryPathPresent?: boolean | null;
  readonly indexPublication?: ArchiveIndexPublicationState;
  readonly providerError?: ArchiveProviderErrorInfo;
  readonly causes?: readonly unknown[];
}

/**
 * Original provider errors are kept out of the public payload but preserved for
 * tests and diagnostics, so a real cause is never replaced by a generic
 * classification. A WeakMap keeps them non-serializable and absent from JSON.
 */
const FAILURE_CAUSES = new WeakMap<object, readonly unknown[]>();

function recordCauses<T extends object>(value: T, ...causes: readonly unknown[]): T {
  const kept: unknown[] = [];
  for (const cause of causes) {
    if (cause === undefined || cause === null) continue;
    if (!kept.includes(cause)) kept.push(cause);
  }
  if (kept.length > 0) FAILURE_CAUSES.set(value, kept);
  return value;
}

/** Original cause(s) retained for a failure result; primary cause first. */
export function archiveFailureCauses(value: object): readonly unknown[] {
  return FAILURE_CAUSES.get(value) ?? [];
}

/** Primary original cause retained for a failure result, if any. */
export function archiveFailureCause(value: object): unknown {
  return archiveFailureCauses(value)[0];
}

const PROVIDER_TOKEN_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;

/** Bounded provider name/code only; a message, path or payload never escapes. */
function sanitizeProviderError(error: unknown): ArchiveProviderErrorInfo | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const nameValue = (error as { name?: unknown }).name;
  const codeValue = (error as { code?: unknown }).code;
  const name = typeof nameValue === 'string' && PROVIDER_TOKEN_PATTERN.test(nameValue)
    ? nameValue
    : null;
  const code = typeof codeValue === 'string' && PROVIDER_TOKEN_PATTERN.test(codeValue)
    ? codeValue
    : null;
  if (name === null && code === null) return undefined;
  return { name, code };
}

// ---------------------------------------------------------------------------
// Injected filesystem default and journal store
// ---------------------------------------------------------------------------

function isMissingError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Walk every existing ancestor of a path and reject links/reparse points. This
 * closes the parent-swap gap that a final `realpath` check on the leaf alone
 * cannot see. Ancestors that do not exist yet are skipped; a caller that creates
 * them re-checks after creation.
 */
async function assertAncestorsSafe(
  fileSystem: ArchiveFileSystem,
  targetPath: string,
  relativePath?: string,
): Promise<ArchiveFailure | { ok: true }> {
  const volumeRoot = path.parse(path.resolve(targetPath)).root;
  let current = path.dirname(path.resolve(targetPath));
  for (let depth = 0; depth < 256; depth += 1) {
    let stats: ArchiveEntryStat | null;
    try {
      stats = await fileSystem.lstat(current);
    } catch {
      return fail('UNREADABLE_ENTRY', 'A path ancestor cannot be read.', relativePath);
    }
    if (stats !== null) {
      if (stats.kind === 'symlink' || stats.reparsePoint) {
        return fail('LINK_OR_REPARSE', 'A path ancestor is a link or reparse point.', relativePath);
      }
      if (stats.kind !== 'directory') {
        return fail('UNSAFE_ROOT', 'A path ancestor is not a directory.', relativePath);
      }
    }
    if (pathsEqual(current, volumeRoot)) return { ok: true };
    const parent = path.dirname(current);
    if (pathsEqual(parent, current)) return { ok: true };
    current = parent;
  }
  return fail('UNSAFE_ROOT', 'A path has too many ancestors.', relativePath);
}

async function assertDirectoryRealpath(
  fileSystem: ArchiveFileSystem,
  absolutePath: string,
  relativePath: string,
): Promise<ArchiveFailure | { ok: true; realPath: string }> {
  let stats: ArchiveEntryStat | null;
  try {
    stats = await fileSystem.lstat(absolutePath);
  } catch {
    return fail('UNREADABLE_ENTRY', 'A directory cannot be read.', relativePath);
  }
  if (stats === null || stats.kind !== 'directory' || stats.reparsePoint) {
    return fail('UNSAFE_ROOT', 'A directory is missing, not a directory, or a reparse point.', relativePath);
  }
  let realPath: string;
  try {
    realPath = await fileSystem.realpath(absolutePath);
  } catch {
    return fail('UNREADABLE_ENTRY', 'A directory cannot be resolved.', relativePath);
  }
  if (!pathsEqual(absolutePath, realPath)) {
    return fail('UNSAFE_ROOT', 'A directory resolves through a link or alias.', relativePath);
  }
  return { ok: true, realPath };
}

function isAbsoluteLocalPath(value: string): boolean {
  if (/^[\\/]{2}/.test(value)) return false;
  if (!path.isAbsolute(value)) return false;
  if (IS_WINDOWS && !WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(value)) return false;
  const segments = value.split(/[\\/]+/);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment.length === 0) continue;
    if (segment === '.' || segment === '..') return false;
    if (index === 0 && /^[A-Za-z]:$/.test(segment)) continue;
    if (validateSegment(segment) !== null) return false;
  }
  return true;
}

interface OwnedTemporary {
  readonly path: string;
  readonly identity: string;
  readonly realPath: string;
}

type TempFailureReason =
  | 'unsupported'
  | 'unowned'
  | 'unproven-identity'
  | 'unproven-links'
  | 'unreadable';

type TempOwnership =
  | { readonly ok: true; readonly temporary: OwnedTemporary }
  | {
      readonly ok: false;
      readonly reason: TempFailureReason;
      /**
       * Observed retention of the exact object created by this attempt: `true`
       * only when identity and safety were proven, `false` only when absence was
       * observed, `null` when an object may be present or the path could not be
       * read. Non-creation never implies absence.
       */
      readonly retained: boolean | null;
      /** Observed presence of the pathname, independent of ownership. */
      readonly pathPresent: boolean | null;
      /** Typed, path-free disposition of the temporary. */
      readonly state: ArchiveTemporaryState;
      /** Original provider error, retained internally, never serialized. */
      readonly cause?: unknown;
    };

/**
 * Cleanup records observation, not assumption. `removed` is set only when the
 * remove call resolved and absence was observed afterwards; an object that is
 * simply gone is `absent` with no removal proof. `retained` is nullable so an
 * unreadable observation is never collapsed into true or false.
 */
interface TempCleanupOutcome {
  readonly state: ArchiveTemporaryState;
  /** Exact owned retention; null when ownership/presence is unproven. */
  readonly retained: boolean | null;
  /** Observed presence of the pathname, independent of ownership. */
  readonly pathPresent: boolean | null;
  /** True only when the remove call resolved and absence was observed. */
  readonly removed: boolean;
  /** Why cleanup did not prove removal, or null for removed/already-absent. */
  readonly failure: TempFailureReason | 'cleanup-failed' | null;
  /** Original provider error from the remove call, retained internally. */
  readonly cause?: unknown;
}

type TempPathObservation =
  | { readonly kind: 'absent' }
  | { readonly kind: 'owned' }
  | { readonly kind: 'owned-unproven-links' }
  | { readonly kind: 'unproven-identity' }
  | { readonly kind: 'foreign' }
  | { readonly kind: 'unreadable' };

/** Unique per publication, so a stale object never shares the temp pathname. */
function uniqueTemporaryName(seed: string, suffix: string): string {
  return sha256Hex(`${seed}:${crypto.randomUUID()}`) + suffix;
}

/**
 * Prove that the object at `temporaryPath` is the file just created by this
 * publication. Ownership requires a regular file, not a link/reparse point, an
 * observed single hard link, a non-empty object identity, and a pathname that
 * still resolves to itself. A missing identity or link count is unproven, never
 * silently assumed; size alone is never treated as ownership proof.
 */
async function proveTemporaryOwnership(
  fileSystem: ArchiveFileSystem,
  temporaryPath: string,
): Promise<TempOwnership> {
  let stats: ArchiveEntryStat | null;
  try {
    stats = await fileSystem.lstat(temporaryPath);
  } catch {
    // The write may have created a partial object, but it cannot be observed.
    return {
      ok: false,
      reason: 'unreadable',
      retained: null,
      pathPresent: null,
      state: 'existence-unknown',
    };
  }
  if (stats === null) {
    // Absence is observed; nothing can be retained at this path.
    return { ok: false, reason: 'unowned', retained: false, pathPresent: false, state: 'absent' };
  }
  if (stats.kind !== 'file' || stats.reparsePoint) {
    // An object exists, but a non-regular or reparse object is not the file this
    // publication created; no ownership claim is possible.
    return {
      ok: false,
      reason: 'unowned',
      retained: null,
      pathPresent: true,
      state: 'unproven-owner',
    };
  }
  if (stats.nlink !== 1) {
    // A missing or unexpected link count cannot establish single-link safety, so
    // the object is never claimed as owned-retained.
    return {
      ok: false,
      reason: 'unproven-links',
      retained: null,
      pathPresent: true,
      state: 'unproven-links',
    };
  }
  if (!isNonBlankString(stats.identity)) {
    return {
      ok: false,
      reason: 'unproven-identity',
      retained: null,
      pathPresent: true,
      state: 'unproven-identity',
    };
  }
  let realPath: string;
  try {
    realPath = await fileSystem.realpath(temporaryPath);
  } catch {
    return {
      ok: false,
      reason: 'unreadable',
      retained: null,
      pathPresent: true,
      state: 'unreadable',
    };
  }
  if (!pathsEqual(realPath, temporaryPath)) {
    return {
      ok: false,
      reason: 'unowned',
      retained: null,
      pathPresent: true,
      state: 'unproven-owner',
    };
  }
  return {
    ok: true,
    temporary: {
      path: temporaryPath,
      identity: stats.identity,
      realPath,
    },
  };
}

async function observeCreationPath(
  fileSystem: ArchiveFileSystem,
  temporaryPath: string,
): Promise<boolean | null> {
  try {
    return (await fileSystem.lstat(temporaryPath)) !== null;
  } catch {
    return null;
  }
}

/**
 * Exclusively create a temp file and prove ownership before any cleanup. A
 * failed exclusive write may still have left a partial or full object; that
 * existence is observed rather than assumed, and an unproven object is never
 * cleaned up or reported as owned. Whether this attempt created/owns an object
 * is separate from whether an object is observed at the path.
 */
async function createOwnedTemporary(
  fileSystem: ArchiveFileSystem,
  temporaryPath: string,
  data: Buffer | string,
): Promise<TempOwnership> {
  if (fileSystem.createExclusive === undefined) {
    // Capability absence proves no create was attempted; it does not prove the
    // path is empty. Observe the path so a preexisting foreign object is not
    // reported as absent, and never claim ownership of it.
    const pathPresent = await observeCreationPath(fileSystem, temporaryPath);
    return {
      ok: false,
      reason: 'unsupported',
      retained: pathPresent === false ? false : null,
      pathPresent,
      state: pathPresent === false
        ? 'not-created'
        : pathPresent === true
          ? 'unproven-owner'
          : 'existence-unknown',
    };
  }
  let createError: unknown;
  try {
    await fileSystem.createExclusive(temporaryPath, data);
  } catch (error) {
    createError = error;
    const code = (error as { code?: unknown } | null)?.code;
    const pathPresent = await observeCreationPath(fileSystem, temporaryPath);
    if (code === 'EEXIST') {
      // Exclusive create proved this attempt installed nothing at the path. What
      // is there now is observed separately: absent, a foreign object, or
      // unreadable. Absence is reported only when observed; a present foreign
      // object is never ours to remove and never proves retention either way.
      return {
        ok: false,
        reason: pathPresent === null ? 'unreadable' : 'unowned',
        retained: pathPresent === false ? false : null,
        pathPresent,
        state: pathPresent === false
          ? 'absent'
          : pathPresent === true
            ? 'unproven-owner'
            : 'existence-unknown',
        cause: createError,
      };
    }
    if (pathPresent === false) {
      // The failed call left no object at its unique path; absence was observed.
      return {
        ok: false,
        reason: 'unowned',
        retained: false,
        pathPresent: false,
        state: 'absent',
        cause: createError,
      };
    }
    if (pathPresent === null) {
      return {
        ok: false,
        reason: 'unreadable',
        retained: null,
        pathPresent: null,
        state: 'existence-unknown',
        cause: createError,
      };
    }
    // A generic create error can leave a full or partial object at the unique
    // path, but no identity was returned, so ownership stays unknown. The
    // object is preserved and reported as an uncertain, unowned effect.
    return {
      ok: false,
      reason: 'unowned',
      retained: null,
      pathPresent: true,
      state: 'uncertain-effect',
      cause: createError,
    };
  }
  return proveTemporaryOwnership(fileSystem, temporaryPath);
}

/**
 * Observe the object at the recorded temporary path without mutating it. Only
 * `owned` proves the exact created object is still present; `absent` proves no
 * object is there; everything else is unknown and must not be reported as
 * retained or absent.
 */
async function observeTemporary(
  fileSystem: ArchiveFileSystem,
  temporary: OwnedTemporary,
): Promise<TempPathObservation> {
  let stats: ArchiveEntryStat | null;
  try {
    stats = await fileSystem.lstat(temporary.path);
  } catch {
    return { kind: 'unreadable' };
  }
  if (stats === null) return { kind: 'absent' };
  if (stats.kind !== 'file' || stats.reparsePoint) return { kind: 'foreign' };
  if (!isNonBlankString(stats.identity)) return { kind: 'unproven-identity' };
  if (stats.identity !== temporary.identity) return { kind: 'foreign' };
  if (stats.nlink !== 1) return { kind: 'owned-unproven-links' };
  try {
    const realPath = await fileSystem.realpath(temporary.path);
    if (!pathsEqual(realPath, temporary.realPath) || !pathsEqual(temporary.path, realPath)) {
      return { kind: 'foreign' };
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'owned' };
}

/**
 * Remove only the exact object recorded at creation. The path is observed before
 * any mutation, so an unsupported or failed removal reports what was actually
 * seen. After the remove call the path is observed again: absence is reported as
 * absent (with removal proven only when the call resolved), a still-present exact
 * object as retained, and an unreadable result as unknown.
 */
async function removeOwnedTemporary(
  fileSystem: ArchiveFileSystem,
  temporary: OwnedTemporary,
): Promise<TempCleanupOutcome> {
  const canRemove = fileSystem.remove !== undefined;
  const before = await observeTemporary(fileSystem, temporary);
  if (before.kind === 'absent') {
    return { state: 'absent', retained: false, pathPresent: false, removed: false, failure: null };
  }
  if (before.kind === 'unreadable') {
    return {
      state: 'existence-unknown',
      retained: null,
      pathPresent: null,
      removed: false,
      failure: canRemove ? 'unreadable' : 'unsupported',
    };
  }
  if (before.kind === 'unproven-identity') {
    return {
      state: 'unproven-identity',
      retained: null,
      pathPresent: true,
      removed: false,
      failure: 'unproven-identity',
    };
  }
  if (before.kind === 'foreign') {
    return {
      state: 'unproven-owner',
      retained: null,
      pathPresent: true,
      removed: false,
      failure: 'unowned',
    };
  }
  if (before.kind === 'owned-unproven-links') {
    return {
      state: 'unproven-links',
      retained: true,
      pathPresent: true,
      removed: false,
      failure: 'unproven-links',
    };
  }
  if (!canRemove) {
    // The exact owned object was observed present but cannot be removed.
    return {
      state: 'unsupported-removal',
      retained: true,
      pathPresent: true,
      removed: false,
      failure: 'unsupported',
    };
  }
  let removeError: unknown;
  try {
    await fileSystem.remove!(temporary.path);
  } catch (error) {
    removeError = error;
  }
  const removeFailed = removeError !== undefined;
  const after = await observeTemporary(fileSystem, temporary);
  if (after.kind === 'absent') {
    return removeFailed
      ? {
          state: 'absent',
          retained: false,
          pathPresent: false,
          removed: false,
          failure: 'cleanup-failed',
          cause: removeError,
        }
      : { state: 'removed', retained: false, pathPresent: false, removed: true, failure: null };
  }
  if (after.kind === 'owned' || after.kind === 'owned-unproven-links') {
    return {
      state: 'removal-failed',
      retained: true,
      pathPresent: true,
      removed: false,
      failure: 'cleanup-failed',
      cause: removeError,
    };
  }
  if (after.kind === 'unproven-identity') {
    return {
      state: 'unproven-identity',
      retained: null,
      pathPresent: true,
      removed: false,
      failure: 'unproven-identity',
      cause: removeError,
    };
  }
  if (after.kind === 'foreign') {
    // The path is known to hold a foreign object after the remove call, even
    // though it may not be the exact owned temporary. Known presence is never
    // collapsed into existence-unknown, and the replacement is never deleted.
    return {
      state: 'unproven-owner',
      retained: null,
      pathPresent: true,
      removed: false,
      failure: removeFailed ? 'cleanup-failed' : 'unowned',
      cause: removeError,
    };
  }
  return {
    state: 'existence-unknown',
    retained: null,
    pathPresent: null,
    removed: false,
    failure: removeFailed ? 'cleanup-failed' : 'unreadable',
    cause: removeError,
  };
}

function describeTempFailure(reason: TempFailureReason, state: ArchiveTemporaryState): string {
  if (reason === 'unsupported') {
    if (state === 'unproven-owner') {
      return 'the filesystem provider cannot create files exclusively and an object was observed at the temporary path; it was left untouched and its ownership could not be proven';
    }
    if (state === 'existence-unknown') {
      return 'the filesystem provider cannot create files exclusively and the temporary path could not be observed; it is unknown whether an object remains';
    }
    return 'the filesystem provider cannot create files exclusively';
  }
  if (state === 'not-created') return 'the temporary object was not created';
  if (state === 'absent') return 'the temporary object was not observed after the failed write';
  if (state === 'uncertain-effect') {
    return 'the exclusive create reported a failure after the temporary path may already have been written, so ownership is unproven and the object was left untouched; it may remain';
  }
  if (state === 'unproven-identity') {
    return 'the temporary object had no usable identity and was left untouched; it may remain';
  }
  if (state === 'unproven-links') {
    return 'the temporary object hard-link count was not proven to be one and it was left untouched; it may remain';
  }
  if (state === 'unproven-owner') {
    return 'the object at the temporary path was not proven to be owned by this publication and was left untouched; it may remain';
  }
  return 'the temporary object may remain because it could not be read back for ownership proof';
}

function describeCleanupOutcome(outcome: TempCleanupOutcome): string {
  if (outcome.state === 'removed') return 'the temporary file was removed';
  if (outcome.state === 'absent') {
    return outcome.failure === null
      ? 'the temporary object was already absent'
      : 'the temporary object was not observed after the failed operation and no removal is proven, so it is reported absent';
  }
  if (outcome.state === 'unsupported-removal') {
    return 'the temporary object was left untouched because removal is unsupported and the owned object was observed to remain';
  }
  if (outcome.state === 'removal-failed') {
    return 'the temporary object could not be removed and the exact owned object was observed to remain';
  }
  if (outcome.state === 'unproven-identity') {
    return 'the temporary object was left untouched because its identity could not be proven';
  }
  if (outcome.state === 'unproven-links') {
    return 'the temporary object was left untouched because its hard-link count could not be proven';
  }
  if (outcome.state === 'unproven-owner') {
    return 'the temporary path changed owner and was left untouched; the exact owned object was not observed there';
  }
  if (outcome.failure === 'unsupported') {
    return 'the temporary object was not observed and removal is unsupported, so it is unknown whether it remains';
  }
  if (outcome.failure === 'cleanup-failed') {
    return 'the temporary object could not be read back after the failed removal, so it is unknown whether it remains';
  }
  return 'the temporary object could not be read back, so it is unknown whether it remains';
}

function journalFailureOf(error: unknown): ArchiveJournalFailure {
  if (error instanceof ArchiveJournalStoreError) {
    const failure: ArchiveJournalFailure = {
      kind: error.code,
      temporaryRetained: error.temporaryRetained,
      temporaryState: error.temporaryState,
      temporaryPathPresent: error.temporaryPathPresent,
      ...(error.providerError === undefined ? {} : { providerError: error.providerError }),
    };
    return recordCauses(failure, ...error.causes);
  }
  // An injected/generic store failure carries no filesystem evidence. Do not
  // claim the temporary was not created; preserve the outcome as unknown.
  const providerError = sanitizeProviderError(error);
  const failure: ArchiveJournalFailure = {
    kind: 'temporary-retention-unknown',
    temporaryRetained: null,
    temporaryState: 'existence-unknown',
    temporaryPathPresent: null,
    ...(providerError === undefined ? {} : { providerError }),
  };
  return recordCauses(failure, error);
}

function journalFailureMessage(failure: ArchiveJournalFailure): string {
  if (failure.temporaryState === 'absent') {
    return 'The archive journal could not be confirmed as written and no temporary object was observed afterwards; it is reported absent without proof of removal.';
  }
  if (failure.kind === 'temporary-unowned') {
    return 'The archive journal could not be written and the temporary object was left untouched because its ownership could not be proven.';
  }
  if (failure.kind === 'temporary-unremoved') {
    if (failure.temporaryState === 'unsupported-removal') {
      return 'The archive journal could not be written and its temporary object may remain because removal is unsupported.';
    }
    return 'The archive journal could not be written and its temporary object could not be removed.';
  }
  if (failure.kind === 'temporary-retention-unknown') {
    if (failure.temporaryPathPresent === true) {
      return 'The archive journal could not be confirmed as written and an object was observed at the temporary path, but its ownership could not be proven.';
    }
    return 'The archive journal could not be confirmed as written and whether a temporary object remains is unknown.';
  }
  return 'The archive journal could not be written.';
}

/** Node-backed implementation of the injected filesystem boundary. */
export function createNodeArchiveFileSystem(): ArchiveFileSystem {
  return {
    async lstat(absolutePath) {
      try {
        const stats = await fsp.lstat(absolutePath);
        const kind: ArchiveEntryKind = stats.isSymbolicLink()
          ? 'symlink'
          : stats.isDirectory()
            ? 'directory'
            : stats.isFile()
              ? 'file'
              : 'other';
        return {
          kind,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          reparsePoint: stats.isSymbolicLink(),
          nlink: stats.nlink,
          identity: `${String(stats.dev)}:${String(stats.ino)}`,
        };
      } catch (error) {
        if (isMissingError(error)) return null;
        throw error;
      }
    },
    async realpath(absolutePath) {
      return fsp.realpath(absolutePath);
    },
    async readdir(absolutePath) {
      return fsp.readdir(absolutePath);
    },
    async readFile(absolutePath) {
      return fsp.readFile(absolutePath);
    },
    async writeFile(absolutePath, data) {
      await fsp.writeFile(absolutePath, data);
    },
    async createExclusive(absolutePath, data) {
      await fsp.writeFile(absolutePath, data, { flag: 'wx' });
    },
    async rename(fromPath, toPath) {
      await fsp.rename(fromPath, toPath);
    },
    async mkdir(absolutePath) {
      await fsp.mkdir(absolutePath, { recursive: true });
    },
    async syncFile(absolutePath) {
      const handle = await fsp.open(absolutePath, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async remove(absolutePath) {
      try {
        await fsp.unlink(absolutePath);
      } catch (error) {
        if (!isMissingError(error)) throw error;
      }
    },
    async volumeIdentity(absolutePath) {
      const stats = await fsp.stat(absolutePath);
      return String(stats.dev);
    },
  };
}

/**
 * Optional journal-store settings. The journal location is always derived from
 * the approved jobs root; an explicit directory is only accepted when it is
 * exactly `<jobs>/archive/.journal`.
 */
export interface ArchiveJournalStoreOptions {
  readonly journalDirectory?: string;
}

/**
 * Durable JSON journal bound to the approved jobs root and the archive journal
 * subpath (`<jobs>/archive/.journal`). One small file per idempotency key is
 * written with a uniquely named, exclusively created temp file + rename, so a
 * crash cannot leave a half record or overwrite an unrelated object.
 */
export function createFileArchiveJournalStore(
  fileSystem: ArchiveFileSystem,
  approvedJobsRoot: string,
  options: ArchiveJournalStoreOptions = {},
): ArchiveJournalStore {
  const rootCheck = validateApprovedRoot(approvedJobsRoot);
  if (!rootCheck.ok) throw new Error('journal store requires an approved local jobs root');
  const resolvedDirectory = path.join(rootCheck.root, ARCHIVE_DIR_NAME, ARCHIVE_JOURNAL_DIR_NAME);
  if (options.journalDirectory !== undefined) {
    if (!isNonBlankString(options.journalDirectory) || !isAbsoluteLocalPath(options.journalDirectory)) {
      throw new Error('journal directory must be an absolute local path');
    }
    if (path.basename(options.journalDirectory) !== ARCHIVE_JOURNAL_DIR_NAME) {
      throw new Error('journal directory must use the .journal basename');
    }
    if (!pathsEqual(options.journalDirectory, resolvedDirectory)) {
      throw new Error('journal directory must be the approved archive journal subpath');
    }
  }
  const safeKey = (key: string): string => {
    if (!HASH_PATTERN.test(key)) throw new Error('invalid journal key');
    return key;
  };
  const assertDirectory = async (relative: string) => {
    const ancestors = await assertAncestorsSafe(fileSystem, resolvedDirectory, relative);
    if (!ancestors.ok) throw new Error('unsafe journal ancestors');
    return assertDirectoryRealpath(fileSystem, resolvedDirectory, relative);
  };
  // Identity of the journal object observed by `load`, per key. A save may only
  // replace that exact object; an equal-size ordinary replacement is rejected.
  type JournalExpectation =
    | { readonly state: 'absent' }
    | { readonly state: 'present'; readonly identity: string | null };
  const observedJournal = new Map<string, JournalExpectation>();
  const assertJournalFile = async (
    file: string,
    directory: { ok: true; realPath: string } | ArchiveFailure,
    expected: JournalExpectation | null,
  ): Promise<ArchiveEntryStat | null> => {
    const stats = await fileSystem.lstat(file);
    if (stats === null) {
      if (expected?.state === 'present') {
        throw new ArchiveJournalStoreError(
          'journal-unavailable',
          'the journal entry disappeared before it could be replaced',
        );
      }
      return null;
    }
    if (
      stats.kind !== 'file'
      || stats.reparsePoint
      || stats.nlink !== 1
      || !isNonBlankString(stats.identity)
    ) {
      throw new ArchiveJournalStoreError('journal-unavailable', 'unexpected journal destination');
    }
    if (expected?.state === 'absent') {
      throw new ArchiveJournalStoreError(
        'journal-unavailable',
        'an unexpected journal entry appeared before it could be replaced',
      );
    }
    if (expected?.state === 'present' && expected.identity === null) {
      throw new ArchiveJournalStoreError(
        'journal-unavailable',
        'the journal entry identity could not be proven',
      );
    }
    if (
      expected?.state === 'present'
      && expected.identity !== null
      && expected.identity !== stats.identity
    ) {
      throw new ArchiveJournalStoreError('journal-unavailable', 'unexpected journal destination');
    }
    const realFile = await fileSystem.realpath(file);
    if (!directory.ok || !pathsEqual(realFile, file) || !pathsEqual(path.dirname(realFile), directory.realPath)) {
      throw new ArchiveJournalStoreError('journal-unavailable', 'unexpected journal destination');
    }
    return stats;
  };
  return {
    async load(idempotencyKey) {
      const key = safeKey(idempotencyKey);
      const file = path.join(resolvedDirectory, `${key}.json`);
      const ancestors = await assertAncestorsSafe(fileSystem, file, `${ARCHIVE_JOURNAL_DIR_NAME}/${key}.json`);
      if (!ancestors.ok) throw new Error('unsafe journal ancestors');
      const stats = await fileSystem.lstat(file);
      if (stats === null) {
        observedJournal.set(key, { state: 'absent' });
        return null;
      }
      if (stats.kind !== 'file' || stats.reparsePoint || stats.nlink !== 1) {
        throw new Error('unsafe journal entry');
      }
      const directory = await assertDirectory(`${ARCHIVE_JOURNAL_DIR_NAME}`);
      if (!directory.ok) throw new Error('unsafe journal directory');
      const realFile = await fileSystem.realpath(file);
      if (
        !isContained(directory.realPath, realFile)
        || !pathsEqual(realFile, file)
        || !pathsEqual(path.dirname(realFile), directory.realPath)
      ) {
        throw new Error('unexpected journal destination');
      }
      const text = decodeUtf8(await fileSystem.readFile(file));
      const parsed: unknown = JSON.parse(text);
      // Bind the loaded object, not just its pathname, so a replacement at the
      // same key cannot be overwritten by this save.
      observedJournal.set(key, {
        state: 'present',
        identity: isNonBlankString(stats.identity) ? stats.identity : null,
      });
      return parsed as ArchiveJournalRecord;
    },
    async save(record) {
      const key = safeKey(record.idempotencyKey);
      const ancestors = await assertAncestorsSafe(fileSystem, resolvedDirectory, ARCHIVE_JOURNAL_DIR_NAME);
      if (!ancestors.ok) throw new Error('unsafe journal ancestors');
      const directoryEntry = await fileSystem.lstat(resolvedDirectory);
      if (directoryEntry === null) {
        try {
          await fileSystem.mkdir(resolvedDirectory);
        } catch {
          throw new Error('unsafe journal directory');
        }
      } else if (directoryEntry.kind !== 'directory' || directoryEntry.reparsePoint) {
        throw new Error('unsafe journal directory');
      }
      const directory = await assertDirectory(ARCHIVE_JOURNAL_DIR_NAME);
      if (!directory.ok) throw new Error('unsafe journal directory');
      const file = path.join(resolvedDirectory, `${key}.json`);
      await assertJournalFile(
        file,
        directory,
        observedJournal.get(key) ?? null,
      );
      const temporaryPath = path.join(
        resolvedDirectory,
        `.${uniqueTemporaryName(key, '.json.tmp')}`,
      );
      const payload = `${JSON.stringify(record, null, 2)}\n`;
      const owned = await createOwnedTemporary(fileSystem, temporaryPath, payload);
      if (!owned.ok) {
        const message =
          `journal temporary object could not be created exclusively: ${describeTempFailure(owned.reason, owned.state)}`;
        const providerError = sanitizeProviderError(owned.cause);
        const options = {
          temporaryPathPresent: owned.pathPresent,
          ...(providerError === undefined ? {} : { providerError }),
          ...(owned.cause === undefined ? {} : { causes: [owned.cause] }),
        };
        if (owned.state === 'absent') {
          throw new ArchiveJournalStoreError(
            'journal-unavailable',
            message,
            false,
            'absent',
            options,
          );
        }
        if (owned.reason === 'unowned') {
          throw new ArchiveJournalStoreError(
            'temporary-unowned',
            message,
            owned.retained,
            owned.state,
            options,
          );
        }
        if (owned.retained === null) {
          throw new ArchiveJournalStoreError(
            'temporary-retention-unknown',
            message,
            null,
            owned.state,
            options,
          );
        }
        throw new ArchiveJournalStoreError(
          'journal-unavailable',
          message,
          owned.retained,
          owned.state,
          options,
        );
      }
      try {
        if (fileSystem.syncFile !== undefined) await fileSystem.syncFile(temporaryPath);
        await fileSystem.rename(temporaryPath, file);
      } catch (error) {
        const cleanup = await removeOwnedTemporary(fileSystem, owned.temporary);
        const message = `journal publication failed and ${describeCleanupOutcome(cleanup)}`;
        const providerError = sanitizeProviderError(error);
        const options = {
          temporaryPathPresent: cleanup.pathPresent,
          ...(providerError === undefined ? {} : { providerError }),
          causes: cleanup.cause === undefined ? [error] : [error, cleanup.cause],
        };
        if (cleanup.retained === true) {
          throw new ArchiveJournalStoreError(
            'temporary-unremoved',
            message,
            true,
            cleanup.state,
            options,
          );
        }
        if (cleanup.retained === null) {
          throw new ArchiveJournalStoreError(
            'temporary-retention-unknown',
            message,
            null,
            cleanup.state,
            options,
          );
        }
        throw new ArchiveJournalStoreError(
          'journal-unavailable',
          message,
          false,
          cleanup.state,
          options,
        );
      }
      observedJournal.set(key, { state: 'present', identity: owned.temporary.identity });
    },
  };
}

// ---------------------------------------------------------------------------
// Paths and UTF-8
// ---------------------------------------------------------------------------

const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

function decodeUtf8(buffer: Buffer): string {
  const text = TEXT_DECODER.decode(buffer);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function validateSegment(segment: string): ArchiveProblemCode | null {
  if (segment.length === 0 || segment.length > 255) return 'INVALID_ROOT';
  if (segment === '.' || segment === '..') return 'TRAVERSAL';
  if (CONTROL_CHAR_PATTERN.test(segment)) return 'UNSAFE_NAME';
  if (/[<>"|?*:]/.test(segment)) return 'UNSAFE_NAME';
  if (segment.endsWith('.') || segment.endsWith(' ')) return 'UNSAFE_NAME';
  if (WINDOWS_RESERVED_NAME.test(segment)) return 'UNSAFE_NAME';
  if (/~\d/.test(segment)) return 'UNSAFE_NAME';
  return null;
}

function validateApprovedRoot(
  approvedRoot: unknown,
): { ok: true; root: string } | ArchiveFailure {
  if (!isNonBlankString(approvedRoot)) {
    return fail('INVALID_ROOT', 'The archive root must be an absolute local path.');
  }
  if (approvedRoot.length > 4096 || CONTROL_CHAR_PATTERN.test(approvedRoot)) {
    return fail('INVALID_ROOT', 'The archive root is invalid.');
  }
  if (/^[\\/]{2}/.test(approvedRoot)) {
    return fail('INVALID_ROOT', 'UNC and device paths are not allowed.');
  }
  if (IS_WINDOWS && !WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(approvedRoot)) {
    return fail('INVALID_ROOT', 'The archive root must be a drive-qualified absolute path.');
  }
  if (!path.isAbsolute(approvedRoot)) {
    return fail('INVALID_ROOT', 'The archive root must be absolute.');
  }
  const rawSegments = approvedRoot.split(/[\\/]+/);
  for (let index = 0; index < rawSegments.length; index += 1) {
    const segment = rawSegments[index];
    if (segment.length === 0) continue;
    if (segment === '.' || segment === '..') {
      return fail('TRAVERSAL', 'The archive root must not contain traversal segments.');
    }
    // A leading `C:` is the drive designator, not an alternate data stream.
    if (index === 0 && /^[A-Za-z]:$/.test(segment)) continue;
    const invalid = validateSegment(segment);
    if (invalid !== null) {
      return fail(invalid, 'The archive root contains an unsafe segment.');
    }
  }
  const resolved = path.resolve(approvedRoot);
  if (resolved === path.parse(resolved).root) {
    return fail('INVALID_ROOT', 'A volume root cannot be used as the archive root.');
  }
  return { ok: true, root: resolved };
}

function validateEntryName(name: unknown): ArchiveProblemCode | null {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) return 'UNSAFE_NAME';
  return validateSegment(name);
}

async function assertRootDirectory(
  fileSystem: ArchiveFileSystem,
  root: string,
): Promise<{ ok: true; realRoot: string } | ArchiveFailure> {
  let stats: ArchiveEntryStat | null;
  try {
    stats = await fileSystem.lstat(root);
  } catch {
    return fail('UNREADABLE_ENTRY', 'The archive root cannot be read.');
  }
  if (stats === null) return fail('ROOT_MISSING', 'The archive root does not exist.');
  if (stats.kind === 'symlink' || stats.reparsePoint) {
    return fail('UNSAFE_ROOT', 'The archive root is a link or reparse point.');
  }
  if (stats.kind !== 'directory') {
    return fail('UNSAFE_ROOT', 'The archive root is not a directory.');
  }
  let realRoot: string;
  try {
    realRoot = await fileSystem.realpath(root);
  } catch {
    return fail('UNREADABLE_ENTRY', 'The archive root cannot be resolved.');
  }
  if (!pathsEqual(root, realRoot)) {
    return fail('UNSAFE_ROOT', 'The archive root resolves through a link.');
  }
  const ancestors = await assertAncestorsSafe(fileSystem, root);
  if (!ancestors.ok) {
    return fail(ancestors.code, 'An archive root ancestor is unsafe.', ancestors.relativePath);
  }
  return { ok: true, realRoot };
}

async function inspectChild(
  fileSystem: ArchiveFileSystem,
  absolutePath: string,
  realRoot: string,
  relativePath: string,
): Promise<{ ok: true; stats: ArchiveEntryStat | null; realPath: string | null } | ArchiveFailure> {
  let stats: ArchiveEntryStat | null;
  try {
    stats = await fileSystem.lstat(absolutePath);
  } catch {
    return fail('UNREADABLE_ENTRY', 'An archive entry cannot be read.', relativePath);
  }
  if (stats === null) return { ok: true, stats: null, realPath: null };
  if (stats.kind === 'symlink' || stats.reparsePoint) {
    return fail('LINK_OR_REPARSE', 'Links and reparse points are not allowed.', relativePath);
  }
  if (stats.kind === 'other') {
    return fail('UNREADABLE_ENTRY', 'The entry is not a regular file or directory.', relativePath);
  }
  if (stats.kind === 'file' && (stats.nlink ?? 1) > 1) {
    return fail('LINK_OR_REPARSE', 'Hard-linked files are not allowed.', relativePath);
  }
  let realPath: string;
  try {
    realPath = await fileSystem.realpath(absolutePath);
  } catch {
    return fail('UNREADABLE_ENTRY', 'An archive entry cannot be resolved.', relativePath);
  }
  if (!isContained(realRoot, realPath)) {
    return fail('OUT_OF_ROOT', 'An archive entry resolves outside the approved root.', relativePath);
  }
  return { ok: true, stats, realPath };
}

// ---------------------------------------------------------------------------
// Front matter and folder inspection
// ---------------------------------------------------------------------------

const ALLOWED_FRONT_MATTER_KEYS = new Set([
  'itemId',
  'projectId',
  'botId',
  'title',
  'closedAt',
  'itemNumber',
  'slug',
]);

/**
 * Strict plain-scalar front matter parser. It never accepts YAML anchors,
 * tags, flow collections, block scalars or quoted values; a report that needs
 * one of those must be fixed before it can enter the derived INDEX.
 */
export function parseArchiveFrontMatter(
  text: string,
): { ok: true; frontMatter: ArchiveFrontMatter } | ArchiveFailure {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md must start with front matter.');
  }
  let closing = -1;
  for (let index = 1; index < lines.length && index <= 400; index += 1) {
    if (lines[index] === '---') {
      closing = index;
      break;
    }
  }
  if (closing === -1) {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md front matter is not closed.');
  }
  const values = new Map<string, string>();
  for (let index = 1; index < closing; index += 1) {
    const line = lines[index];
    if (line.length === 0) continue;
    if (line.length > 2000 || CONTROL_CHAR_PATTERN.test(line)) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md front matter contains an invalid line.');
    }
    const match = /^([A-Za-z][A-Za-z0-9_]*):[ \t]+(.+)$/.exec(line);
    if (!match) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md front matter is malformed.');
    }
    const key = match[1];
    const value = match[2].trim();
    if (!ALLOWED_FRONT_MATTER_KEYS.has(key) || values.has(key)) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md front matter has unsupported or duplicate keys.');
    }
    if (value.length === 0 || /^[\[\]{|>&*!%@'"`]/.test(value)) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md front matter values must be plain scalars.');
    }
    values.set(key, value);
  }
  const itemId = values.get('itemId');
  const projectId = values.get('projectId');
  const botId = values.get('botId');
  if (!isValidOpaqueId(itemId) || !isValidOpaqueId(projectId) || !isValidOpaqueId(botId)) {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md front matter is missing required IDs.');
  }
  let itemNumber: number | undefined;
  if (values.has('itemNumber')) {
    const raw = values.get('itemNumber') as string;
    if (!/^[1-9][0-9]{0,8}$/.test(raw)) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md itemNumber is invalid.');
    }
    itemNumber = Number(raw);
    if (!isValidItemNumber(itemNumber)) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md itemNumber is invalid.');
    }
  }
  let slug: string | undefined;
  if (values.has('slug')) {
    slug = values.get('slug') as string;
    if (!validateSlug(slug)) {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md slug is invalid.');
    }
  }
  let closedAt: string | undefined;
  if (values.has('closedAt')) {
    closedAt = values.get('closedAt') as string;
    try {
      archiveLocalDate(closedAt, 0);
    } catch {
      return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md closedAt is invalid.');
    }
  }
  const title = values.get('title');
  if (title !== undefined && !validateIndexText(title)) {
    return fail('HTML_INJECTION', 'BRIEF.md title contains unsafe markup.');
  }
  return {
    ok: true,
    frontMatter: {
      itemId,
      projectId,
      botId,
      ...(title === undefined ? {} : { title }),
      ...(closedAt === undefined ? {} : { closedAt }),
      ...(itemNumber === undefined ? {} : { itemNumber }),
      ...(slug === undefined ? {} : { slug }),
    },
  };
}

function verifyFrontMatter(
  frontMatter: ArchiveFrontMatter,
  item: VerifiedArchiveItem,
): ArchiveProblemCode | null {
  if (
    frontMatter.itemId !== item.itemId
    || frontMatter.projectId !== item.projectId
    || frontMatter.botId !== item.botId
  ) {
    return 'MALFORMED_FRONT_MATTER';
  }
  if (frontMatter.title !== undefined && frontMatter.title !== item.title) {
    return 'MALFORMED_FRONT_MATTER';
  }
  if (frontMatter.itemNumber !== undefined && frontMatter.itemNumber !== item.itemNumber) {
    return 'MALFORMED_FRONT_MATTER';
  }
  if (frontMatter.slug !== undefined && frontMatter.slug !== item.slug) {
    return 'MALFORMED_FRONT_MATTER';
  }
  if (frontMatter.closedAt !== undefined) {
    let instantFromFront: number;
    let instantFromItem: number;
    try {
      instantFromFront = archiveClosedAtInstant(frontMatter.closedAt);
      instantFromItem = archiveClosedAtInstant(item.closedAt);
    } catch {
      return 'MALFORMED_FRONT_MATTER';
    }
    if (instantFromFront !== instantFromItem) return 'MALFORMED_FRONT_MATTER';
  }
  return null;
}

async function readBrief(
  fileSystem: ArchiveFileSystem,
  folderPath: string,
  realRoot: string,
  relativePath: string,
): Promise<{ ok: true; frontMatter: ArchiveFrontMatter } | ArchiveFailure> {
  const briefPath = path.join(folderPath, ARCHIVE_BRIEF_FILE_NAME);
  const inspected = await inspectChild(
    fileSystem,
    briefPath,
    realRoot,
    `${relativePath}/${ARCHIVE_BRIEF_FILE_NAME}`,
  );
  if (!inspected.ok) return inspected;
  if (inspected.stats === null) {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md is missing.', relativePath);
  }
  if (inspected.stats.kind !== 'file') {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md is not a regular file.', relativePath);
  }
  if (inspected.stats.size > ARCHIVE_MAX_BRIEF_BYTES) {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md exceeds the front matter limit.', relativePath);
  }
  let text: string;
  try {
    text = decodeUtf8(await fileSystem.readFile(briefPath));
  } catch {
    return fail('MALFORMED_FRONT_MATTER', 'BRIEF.md is not valid UTF-8.', relativePath);
  }
  const parsed = parseArchiveFrontMatter(text);
  if (!parsed.ok) return parsed;
  return { ok: true, frontMatter: parsed.frontMatter };
}

async function inspectBriefForItem(
  fileSystem: ArchiveFileSystem,
  folderPath: string,
  realRoot: string,
  item: VerifiedArchiveItem,
  relativePath: string,
): Promise<ArchiveBlocked | { ok: true }> {
  const brief = await readBrief(fileSystem, folderPath, realRoot, relativePath);
  if (!brief.ok) {
    return blocked(brief.code, brief.message, undefined, relativePath);
  }
  const mismatch = verifyFrontMatter(brief.frontMatter, item);
  if (mismatch !== null) {
    return blocked('MALFORMED_FRONT_MATTER', 'BRIEF.md does not match verified item metadata.', undefined, relativePath);
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Inventory and INDEX rendering
// ---------------------------------------------------------------------------

function compareEntries(left: ArchiveIndexEntry, right: ArchiveIndexEntry): number {
  const byDate = stableCompare(right.localDate, left.localDate);
  if (byDate !== 0) return byDate;
  if (left.itemNumber !== right.itemNumber) return right.itemNumber - left.itemNumber;
  const bySlug = stableCompare(left.slug, right.slug);
  if (bySlug !== 0) return bySlug;
  return stableCompare(left.itemId, right.itemId);
}

/** Render exact INDEX rows: `YYYY-MM-DD · title · #number · item-number-slug/`. */
export function renderArchiveIndexRows(entries: readonly ArchiveIndexEntry[]): string {
  const sorted = [...entries].sort(compareEntries);
  if (sorted.length === 0) return '';
  return `${sorted.map((entry) => entry.row).join('\n')}\n`;
}

export function renderArchiveMonthIndex(
  month: string,
  entries: readonly ArchiveIndexEntry[],
): string {
  return renderArchiveIndexRows(entries.filter((entry) => entry.month === month));
}

function makeIndexEntry(
  item: VerifiedArchiveItem,
  offsetMinutes: number,
): { ok: true; entry: ArchiveIndexEntry } | ArchiveFailure {
  const checked = validateItem(item);
  if (!checked.ok) return checked;
  let localDate: string;
  try {
    localDate = archiveLocalDate(item.closedAt, offsetMinutes);
  } catch {
    return fail('INVALID_INPUT', 'Archive close timestamp is invalid.');
  }
  const month = archiveMonthOf(localDate);
  const folderName = `item-${item.itemNumber}-${item.slug}`;
  const row = `${localDate} · ${item.title} · #${item.itemNumber} · ${folderName}/`;
  return {
    ok: true,
    entry: {
      itemId: item.itemId,
      itemNumber: item.itemNumber,
      slug: item.slug,
      title: item.title,
      projectId: item.projectId,
      botId: item.botId,
      itemVersion: item.version,
      closedAt: item.closedAt,
      localDate,
      month,
      folderName,
      relativePath: `${ARCHIVE_DIR_NAME}/${month}/${folderName}`,
      row,
    },
  };
}

async function inventoryDirectory(
  fileSystem: ArchiveFileSystem,
  directory: string,
  realRoot: string,
  relativeBase: string,
  files: ArchiveInventoryFile[],
): Promise<ArchiveFailure | { ok: true }> {
  let names: readonly string[];
  try {
    names = await fileSystem.readdir(directory);
  } catch {
    return fail('UNREADABLE_ENTRY', 'A report folder cannot be listed.', relativeBase);
  }
  const sorted = [...names].sort(stableCompare);
  const normalizedNames = new Set<string>();
  for (const name of sorted) {
    const unsafe = validateEntryName(name);
    if (unsafe !== null) {
      return fail(unsafe, 'A report folder contains an unsafe entry name.', relativeBase);
    }
    if (name.startsWith('.')) {
      return fail(
        'UNSAFE_NAME',
        'A report folder may not contain dot-prefixed internal entries.',
        relativeBase,
      );
    }
    const alias = normalizeForCompare(name);
    if (normalizedNames.has(alias)) {
      return fail('ALIAS_COLLISION', 'A report folder contains case or Unicode alias names.', relativeBase);
    }
    normalizedNames.add(alias);
    const absolute = path.join(directory, name);
    const relative = relativeBase === '' ? name : `${relativeBase}/${name}`;
    const inspected = await inspectChild(fileSystem, absolute, realRoot, relative);
    if (!inspected.ok) return inspected;
    if (inspected.stats === null) {
      return fail('UNREADABLE_ENTRY', 'A report entry disappeared during scanning.', relative);
    }
    if (inspected.stats.kind === 'directory') {
      if (relative.split('/').length > ARCHIVE_MAX_DEPTH) {
        return fail('UNREADABLE_ENTRY', 'The report folder is nested too deeply.', relative);
      }
      const nested = await inventoryDirectory(fileSystem, absolute, realRoot, relative, files);
      if (!nested.ok) return nested;
      continue;
    }
    if (inspected.stats.kind !== 'file') {
      return fail('UNREADABLE_ENTRY', 'The report entry is not a regular file.', relative);
    }
    if (inspected.stats.size > ARCHIVE_MAX_FILE_BYTES) {
      return fail('UNREADABLE_ENTRY', 'A report attachment exceeds the file limit.', relative);
    }
    if (files.length >= ARCHIVE_MAX_FILES) {
      return fail('UNREADABLE_ENTRY', 'The report folder contains too many files.', relativeBase);
    }
    let buffer: Buffer;
    try {
      buffer = await fileSystem.readFile(absolute);
    } catch {
      return fail('UNREADABLE_ENTRY', 'A report attachment cannot be read.', relative);
    }
    if (buffer.length !== inspected.stats.size) {
      return fail('INTEGRITY_MISMATCH', 'A report attachment changed while it was read.', relative);
    }
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0) + buffer.length;
    if (totalBytes > ARCHIVE_MAX_TOTAL_BYTES) {
      return fail('UNREADABLE_ENTRY', 'The report folder exceeds the total size limit.', relativeBase);
    }
    files.push({ relativePath: relative, bytes: buffer.length, sha256: sha256Hex(buffer) });
  }
  return { ok: true };
}

function inventoryDigest(files: readonly ArchiveInventoryFile[]): string {
  return sha256Hex(
    canonicalJson(
      [...files]
        .sort((left, right) => stableCompare(left.relativePath, right.relativePath))
        .map((file) => ({ path: file.relativePath, bytes: file.bytes, sha256: file.sha256 })),
    ),
  );
}

async function inspectFinalReport(
  fileSystem: ArchiveFileSystem,
  folderPath: string,
  relativeBase: string,
  inventory: readonly ArchiveInventoryFile[],
): Promise<ArchiveFinalReportInspection | ArchiveFailure> {
  const file = inventory.find((entry) => entry.relativePath === ARCHIVE_FINAL_REPORT_FILE_NAME);
  if (file === undefined) {
    return { present: false, valid: false, bytes: 0, sha256: null, problems: ['missing'] };
  }
  const absolute = path.join(folderPath, ARCHIVE_FINAL_REPORT_FILE_NAME);
  let buffer: Buffer;
  try {
    buffer = await fileSystem.readFile(absolute);
  } catch {
    return fail('UNREADABLE_ENTRY', 'FINAL_REPORT.md cannot be read.', relativeBase);
  }
  if (buffer.length !== file.bytes || sha256Hex(buffer) !== file.sha256) {
    return fail('INTEGRITY_MISMATCH', 'FINAL_REPORT.md changed during the preview.', relativeBase);
  }
  const problems: string[] = [];
  if (buffer.length === 0) problems.push('empty');
  let text = '';
  try {
    text = decodeUtf8(buffer);
  } catch {
    problems.push('not-utf8');
  }
  if (text.includes('\u0000')) problems.push('nul-byte');
  if (text.trim().length === 0 && !problems.includes('empty')) problems.push('empty');
  return {
    present: true,
    valid: problems.length === 0,
    bytes: buffer.length,
    sha256: file.sha256,
    problems,
  };
}

// ---------------------------------------------------------------------------
// Archive scan
// ---------------------------------------------------------------------------

function validateMonthName(month: unknown): month is string {
  if (typeof month !== 'string') return false;
  const match = MONTH_PATTERN.exec(month);
  if (!match) return false;
  const monthNumber = Number(match[2]);
  return monthNumber >= 1 && monthNumber <= 12;
}

async function scanMonthDirectory(
  fileSystem: ArchiveFileSystem,
  root: string,
  realRoot: string,
  month: string,
  monthPath: string,
  metadataById: ReadonlyMap<string, VerifiedArchiveItem>,
  offsetMinutes: number,
  entries: ArchiveIndexEntry[],
  quarantine: ArchiveQuarantineEntry[],
  archivedItems: ArchiveArchivedItemLocation[],
  seenIds: Set<string>,
  seenNumbers: Map<number, string>,
): Promise<ArchiveFailure | { ok: true }> {
  const monthRelative = `${ARCHIVE_DIR_NAME}/${month}`;
  let names: readonly string[];
  try {
    names = await fileSystem.readdir(monthPath);
  } catch {
    return fail('UNREADABLE_ENTRY', 'An archive month cannot be listed.', monthRelative);
  }
  const normalizedNames = new Set<string>();
  for (const name of [...names].sort(stableCompare)) {
    if (name === '.' || name === '..') {
      return fail('TRAVERSAL', 'An archive month contains a traversal entry.', monthRelative);
    }
    const entryRelative = `${monthRelative}/${name}`;
    const absolute = path.join(monthPath, name);
    if (name.startsWith('.')) {
      const inspected = await inspectChild(fileSystem, absolute, realRoot, entryRelative);
      if (!inspected.ok) return inspected;
      if (INDEX_TEMP_FILE_PATTERN.test(name)) {
        if (inspected.stats === null || inspected.stats.kind !== 'file') {
          return fail('UNSAFE_NAME', 'An INDEX temporary artifact has the wrong type.', entryRelative);
        }
        continue;
      }
      quarantine.push({ relativePath: entryRelative, reason: 'unrecognized-entry' });
      continue;
    }
    const unsafe = validateEntryName(name);
    if (unsafe !== null) {
      return fail(unsafe, 'An archive month contains an unsafe entry name.', monthRelative);
    }
    const alias = normalizeForCompare(name);
    if (normalizedNames.has(alias)) {
      return fail('ALIAS_COLLISION', 'An archive month contains case or Unicode alias names.', monthRelative);
    }
    normalizedNames.add(alias);
    if (name === ARCHIVE_INDEX_FILE_NAME) continue;
    const inspected = await inspectChild(fileSystem, absolute, realRoot, entryRelative);
    if (!inspected.ok) return inspected;
    if (inspected.stats === null) continue;
    if (inspected.stats.kind === 'file') {
      quarantine.push({ relativePath: entryRelative, reason: 'unrecognized-entry' });
      continue;
    }
    if (inspected.stats.kind !== 'directory') {
      return fail('UNREADABLE_ENTRY', 'An archive entry is not a regular file or directory.', entryRelative);
    }
    const folderMatch = FOLDER_PATTERN.exec(name);
    if (!folderMatch) {
      quarantine.push({ relativePath: entryRelative, reason: 'unrecognized-folder' });
      continue;
    }
    const folderNumber = Number(folderMatch[1]);
    const folderSlug = folderMatch[2];
    const brief = await readBrief(fileSystem, absolute, realRoot, entryRelative);
    if (!brief.ok) return brief;
    archivedItems.push({
      itemId: brief.frontMatter.itemId,
      itemNumber: folderNumber,
      month,
      folderName: name,
      relativePath: entryRelative,
    });
    const metadata = metadataById.get(brief.frontMatter.itemId);
    if (metadata === undefined) {
      quarantine.push({ relativePath: entryRelative, reason: 'unknown-item' });
      continue;
    }
    if (
      metadata.itemNumber !== folderNumber
      || metadata.slug !== folderSlug
      || verifyFrontMatter(brief.frontMatter, metadata) !== null
    ) {
      quarantine.push({ relativePath: entryRelative, reason: 'metadata-mismatch' });
      continue;
    }
    const made = makeIndexEntry(metadata, offsetMinutes);
    if (!made.ok) return made;
    if (made.entry.month !== month) {
      quarantine.push({ relativePath: entryRelative, reason: 'month-mismatch' });
      continue;
    }
    const existingId = seenIds.has(metadata.itemId);
    const existingNumber = seenNumbers.get(metadata.itemNumber);
    if (existingId) {
      return fail(
        'DUPLICATE_ITEM_ID',
        'The archive contains the same item ID more than once.',
        entryRelative,
      );
    }
    if (existingNumber !== undefined && existingNumber !== metadata.itemId) {
      return fail(
        'DUPLICATE_ITEM_NUMBER',
        'The archive contains the same item number for different items.',
        entryRelative,
      );
    }
    seenIds.add(metadata.itemId);
    seenNumbers.set(metadata.itemNumber, metadata.itemId);
    entries.push(made.entry);
  }
  return { ok: true };
}

async function performScan(request: ArchiveScanRequest): Promise<ArchiveScanResult> {
  if (!isRecord(request)) return fail('INVALID_INPUT', 'Archive scan request is invalid.');
  if (!isValidOffset(request.timeZoneOffsetMinutes)) {
    return fail('INVALID_INPUT', 'Archive local time offset is invalid.');
  }
  const metadata = validateVerifiedItems(request.verifiedItems);
  if (!metadata.ok) return metadata;
  const rootCheck = validateApprovedRoot(request.approvedJobsRoot);
  if (!rootCheck.ok) return rootCheck;
  const fileSystem = request.fileSystem ?? createNodeArchiveFileSystem();
  const rootState = await assertRootDirectory(fileSystem, rootCheck.root);
  if (!rootState.ok) return rootState;
  const archivePath = path.join(rootCheck.root, ARCHIVE_DIR_NAME);
  const archiveInspect = await inspectChild(
    fileSystem,
    archivePath,
    rootState.realRoot,
    ARCHIVE_DIR_NAME,
  );
  if (!archiveInspect.ok) return archiveInspect;
  if (archiveInspect.stats === null) {
    return { ok: true, entries: [], quarantine: [], months: [], archivedItems: [] };
  }
  if (archiveInspect.stats.kind !== 'directory') {
    return fail('UNSAFE_ROOT', 'The archive path is not a directory.', ARCHIVE_DIR_NAME);
  }
  let archiveNames: readonly string[];
  try {
    archiveNames = await fileSystem.readdir(archivePath);
  } catch {
    return fail('UNREADABLE_ENTRY', 'The archive root cannot be listed.', ARCHIVE_DIR_NAME);
  }
  const metadataById = new Map(request.verifiedItems.map((item) => [item.itemId, item]));
  const entries: ArchiveIndexEntry[] = [];
  const quarantine: ArchiveQuarantineEntry[] = [];
  const archivedItems: ArchiveArchivedItemLocation[] = [];
  const seenIds = new Set<string>();
  const seenNumbers = new Map<number, string>();
  const monthNames: string[] = [];
  const normalizedMonths = new Set<string>();
  for (const name of [...archiveNames].sort(stableCompare)) {
    if (name === '.' || name === '..') {
      return fail('TRAVERSAL', 'The archive root contains a traversal entry.', ARCHIVE_DIR_NAME);
    }
    const relative = `${ARCHIVE_DIR_NAME}/${name}`;
    const absolute = path.join(archivePath, name);
    if (name.startsWith('.')) {
      const inspected = await inspectChild(fileSystem, absolute, rootState.realRoot, relative);
      if (!inspected.ok) return inspected;
      if (name === ARCHIVE_JOURNAL_DIR_NAME) {
        if (inspected.stats === null || inspected.stats.kind !== 'directory') {
          return fail('UNSAFE_NAME', 'The internal journal path has the wrong type.', relative);
        }
        continue;
      }
      quarantine.push({ relativePath: relative, reason: 'unrecognized-entry' });
      continue;
    }
    const unsafe = validateEntryName(name);
    if (unsafe !== null) {
      return fail(unsafe, 'The archive root contains an unsafe entry name.', ARCHIVE_DIR_NAME);
    }
    const alias = normalizeForCompare(name);
    if (normalizedMonths.has(alias)) {
      return fail('ALIAS_COLLISION', 'The archive root contains case or Unicode alias names.', ARCHIVE_DIR_NAME);
    }
    normalizedMonths.add(alias);
    const inspected = await inspectChild(fileSystem, absolute, rootState.realRoot, relative);
    if (!inspected.ok) return inspected;
    if (inspected.stats === null) continue;
    if (inspected.stats.kind !== 'directory') {
      quarantine.push({ relativePath: relative, reason: 'unrecognized-entry' });
      continue;
    }
    if (!validateMonthName(name)) {
      quarantine.push({ relativePath: relative, reason: 'unrecognized-month' });
      continue;
    }
    monthNames.push(name);
    const monthResult = await scanMonthDirectory(
      fileSystem,
      rootCheck.root,
      rootState.realRoot,
      name,
      absolute,
      metadataById,
      request.timeZoneOffsetMinutes,
      entries,
      quarantine,
      archivedItems,
      seenIds,
      seenNumbers,
    );
    if (!monthResult.ok) return monthResult;
  }
  const archivedLocations = new Map<string, string>();
  for (const location of archivedItems) {
    const previous = archivedLocations.get(location.itemId);
    if (previous !== undefined && previous !== location.relativePath) {
      return fail(
        'DUPLICATE_ITEM_ID',
        'The archive contains the same item ID in more than one folder.',
        location.relativePath,
      );
    }
    archivedLocations.set(location.itemId, location.relativePath);
  }
  entries.sort(compareEntries);
  quarantine.sort((left, right) => stableCompare(left.relativePath, right.relativePath));
  const months: ArchiveMonthSummary[] = monthNames.sort(stableCompare).map((month) => {
    const monthEntries = entries.filter((entry) => entry.month === month);
    const content = renderArchiveIndexRows(monthEntries);
    return {
      month,
      indexPath: path.join(archivePath, month, ARCHIVE_INDEX_FILE_NAME),
      content,
      digest: sha256Hex(utf8Bytes(content)),
      rows: monthEntries.map((entry) => entry.row),
      entries: monthEntries,
    };
  });
  archivedItems.sort((left, right) => stableCompare(left.relativePath, right.relativePath));
  return { ok: true, entries, quarantine, months, archivedItems };
}

/** Read-only, deterministic scan of the derived archive tree. */
export async function scanArchiveIndex(request: ArchiveScanRequest): Promise<ArchiveScanResult> {
  return performScan(request);
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/**
 * Status/receipt gate shared by preview and the commit re-read. Unknown,
 * malformed and non-record states are typed `ITEM_STATE_UNKNOWN`; every gate
 * failure tells the owner the Orca action instead of implying a local fix.
 */
function evaluateArchiveItemStateGate(
  state: unknown,
): ArchiveBlocked | { ok: true } {
  if (!isRecord(state)) {
    return blocked(
      'ITEM_STATE_UNKNOWN',
      'The Orca item state could not be verified.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  if (state.status === 'unknown') {
    return blocked(
      'ITEM_STATE_UNKNOWN',
      'The Orca item state is unknown.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  if (state.status !== 'open' && state.status !== 'closing' && state.status !== 'closed') {
    return blocked(
      'ITEM_STATE_UNKNOWN',
      'The Orca item state is malformed.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  if (state.status !== 'closed') {
    return blocked(
      'ITEM_NOT_CLOSED',
      'Only an already closed item can be archived.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  if (state.closeReceipt !== 'confirmed') {
    return blocked(
      'AMBIGUOUS_UPSTREAM_RECEIPT',
      'The Orca close receipt is not confirmed, so no local archive move is allowed.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  return { ok: true };
}

export function evaluateArchiveItemState(
  item: VerifiedArchiveItem,
  state: ArchiveItemState,
): ArchiveBlocked | { ok: true } {
  const gate = evaluateArchiveItemStateGate(state);
  if (!gate.ok) return gate;
  if ((state as ArchiveItemState).version !== item.version) {
    return blocked(
      'ITEM_VERSION_MISMATCH',
      'The observed item version does not match the preview item version.',
    );
  }
  return { ok: true };
}

async function readIndexFile(
  fileSystem: ArchiveFileSystem,
  indexPath: string,
  realRoot: string,
  relativePath: string,
): Promise<{ ok: true; exists: boolean; content: string; digest: string } | ArchiveFailure> {
  const inspected = await inspectChild(fileSystem, indexPath, realRoot, relativePath);
  if (!inspected.ok) return inspected;
  if (inspected.stats === null) {
    return { ok: true, exists: false, content: '', digest: sha256Hex('') };
  }
  if (inspected.stats.kind !== 'file') {
    return fail('INVALID_INDEX', 'INDEX.md is not a regular file.', relativePath);
  }
  if (inspected.stats.size > ARCHIVE_MAX_INDEX_BYTES) {
    return fail('INVALID_INDEX', 'INDEX.md exceeds the archive limit.', relativePath);
  }
  let buffer: Buffer;
  try {
    buffer = await fileSystem.readFile(indexPath);
  } catch {
    return fail('INVALID_INDEX', 'INDEX.md cannot be read.', relativePath);
  }
  let content: string;
  try {
    content = decodeUtf8(buffer);
  } catch {
    return fail('INVALID_INDEX', 'INDEX.md is not valid UTF-8.', relativePath);
  }
  return { ok: true, exists: true, content, digest: sha256Hex(buffer) };
}

function rowsOf(content: string): string[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export async function buildArchivePreview(
  request: ArchivePreviewRequest,
): Promise<ArchivePreviewResult> {
  if (!isRecord(request)) {
    return blocked('INVALID_INPUT', 'Archive preview request is invalid.');
  }
  if (!isValidOffset(request.timeZoneOffsetMinutes)) {
    return blocked('INVALID_INPUT', 'Archive local time offset is invalid.');
  }
  const itemCheck = validateItem(request.item);
  if (!itemCheck.ok) {
    return blocked(itemCheck.code, itemCheck.message);
  }
  const stateCheck = evaluateArchiveItemState(request.item, request.observedItemState);
  if (!stateCheck.ok) return stateCheck;
  const rootCheck = validateApprovedRoot(request.approvedJobsRoot);
  if (!rootCheck.ok) return blocked(rootCheck.code, rootCheck.message);
  const fileSystem = request.fileSystem ?? createNodeArchiveFileSystem();
  const rootState = await assertRootDirectory(fileSystem, rootCheck.root);
  if (!rootState.ok) return blocked(rootState.code, rootState.message);

  const made = makeIndexEntry(request.item, request.timeZoneOffsetMinutes);
  if (!made.ok) return blocked(made.code, made.message);
  const entry = made.entry;
  const sourcePath = path.join(rootCheck.root, ARCHIVE_ACTIVE_DIR_NAME, entry.folderName);
  const destinationPath = path.join(rootCheck.root, ARCHIVE_DIR_NAME, entry.month, entry.folderName);
  const monthIndexPath = path.join(rootCheck.root, ARCHIVE_DIR_NAME, entry.month, ARCHIVE_INDEX_FILE_NAME);
  if (!isContained(rootCheck.root, sourcePath) || !isContained(rootCheck.root, destinationPath)) {
    return blocked('OUT_OF_ROOT', 'The archive paths are outside the approved root.');
  }

  const sourceRelative = `${ARCHIVE_ACTIVE_DIR_NAME}/${entry.folderName}`;
  const destinationRelative = `${ARCHIVE_DIR_NAME}/${entry.month}/${entry.folderName}`;
  const parentChecks: readonly { path: string; relative: string }[] = [
    { path: path.join(rootCheck.root, ARCHIVE_ACTIVE_DIR_NAME), relative: ARCHIVE_ACTIVE_DIR_NAME },
    { path: path.join(rootCheck.root, ARCHIVE_DIR_NAME), relative: ARCHIVE_DIR_NAME },
    {
      path: path.join(rootCheck.root, ARCHIVE_DIR_NAME, entry.month),
      relative: `${ARCHIVE_DIR_NAME}/${entry.month}`,
    },
  ];
  for (const parent of parentChecks) {
    const inspected = await inspectChild(fileSystem, parent.path, rootState.realRoot, parent.relative);
    if (!inspected.ok) {
      return blocked(inspected.code, inspected.message, undefined, inspected.relativePath);
    }
    if (inspected.stats !== null && inspected.stats.kind !== 'directory') {
      return blocked('UNSAFE_ROOT', 'An archive parent is not a directory.', undefined, parent.relative);
    }
  }
  const sourceInspected = await inspectChild(fileSystem, sourcePath, rootState.realRoot, sourceRelative);
  if (!sourceInspected.ok) return blocked(sourceInspected.code, sourceInspected.message, undefined, sourceInspected.relativePath);
  const destinationInspected = await inspectChild(
    fileSystem,
    destinationPath,
    rootState.realRoot,
    destinationRelative,
  );
  if (!destinationInspected.ok) {
    return blocked(
      destinationInspected.code,
      destinationInspected.message,
      undefined,
      destinationInspected.relativePath,
    );
  }
  const sourceExists = sourceInspected.stats !== null;
  const destinationExists = destinationInspected.stats !== null;
  if (sourceExists && sourceInspected.stats?.kind !== 'directory') {
    return blocked('SOURCE_MISSING', 'The active item folder is not a directory.');
  }
  if (destinationExists && destinationInspected.stats?.kind !== 'directory') {
    return blocked('DESTINATION_EXISTS', 'The archive destination is not a directory.');
  }

  const metadataList = previewMetadataList(request.item, request.verifiedItems);
  const metadataCheck = validateVerifiedItems(metadataList);
  if (!metadataCheck.ok) {
    return blocked(metadataCheck.code, metadataCheck.message);
  }
  const scan = await performScan({
    approvedJobsRoot: rootCheck.root,
    verifiedItems: metadataList,
    timeZoneOffsetMinutes: request.timeZoneOffsetMinutes,
    fileSystem,
  });
  if (!scan.ok) {
    return blocked(scan.code, scan.message, undefined, scan.relativePath);
  }
  let archivedElsewhere = false;
  for (const location of scan.archivedItems) {
    if (
      location.itemId === request.item.itemId
      && (location.month !== entry.month || location.folderName !== entry.folderName)
    ) {
      archivedElsewhere = true;
    }
  }
  let duplicateItemNumber = false;
  for (const existing of scan.entries) {
    if (existing.itemId !== request.item.itemId && existing.itemNumber === request.item.itemNumber) {
      duplicateItemNumber = true;
    }
  }
  for (const location of scan.archivedItems) {
    if (location.itemId !== request.item.itemId && location.itemNumber === request.item.itemNumber) {
      duplicateItemNumber = true;
    }
  }
  const collisionCodes: string[] = [];
  if (destinationExists && sourceExists) collisionCodes.push('DESTINATION_EXISTS');
  if (archivedElsewhere) collisionCodes.push('ALREADY_ARCHIVED_ELSEWHERE');
  if (duplicateItemNumber) collisionCodes.push('DUPLICATE_ITEM_NUMBER');
  let collisions: ArchiveCollisionReport = {
    destinationExists: destinationExists && sourceExists,
    archivedElsewhere,
    duplicateItemNumber,
    indexRowConflict: false,
    codes: collisionCodes,
  };
  if (archivedElsewhere) {
    return blocked(
      'ALREADY_ARCHIVED_ELSEWHERE',
      'This item already exists in another archive month or folder.',
      undefined,
      undefined,
      collisions,
    );
  }
  if (duplicateItemNumber) {
    return blocked(
      'DUPLICATE_ITEM_NUMBER',
      'Another archived item already uses this item number.',
      undefined,
      undefined,
      collisions,
    );
  }
  if (!sourceExists && !destinationExists) {
    return blocked('SOURCE_MISSING', 'The active item folder does not exist.', undefined, undefined, collisions);
  }
  if (sourceExists && destinationExists) {
    return blocked('DESTINATION_EXISTS', 'The archive destination already exists.', undefined, undefined, collisions);
  }
  const status: ArchivePreview['status'] = sourceExists ? 'ready' : 'already-archived';
  const folderPath = sourceExists ? sourcePath : destinationPath;
  const folderRelative = sourceExists ? sourceRelative : destinationRelative;
  const briefCheck = await inspectBriefForItem(
    fileSystem,
    folderPath,
    rootState.realRoot,
    request.item,
    folderRelative,
  );
  if (!briefCheck.ok) return briefCheck;

  const inventory: ArchiveInventoryFile[] = [];
  const inventoried = await inventoryDirectory(
    fileSystem,
    folderPath,
    rootState.realRoot,
    '',
    inventory,
  );
  if (!inventoried.ok) {
    return blocked(inventoried.code, inventoried.message, undefined, inventoried.relativePath);
  }
  inventory.sort((left, right) => stableCompare(left.relativePath, right.relativePath));
  const digest = inventoryDigest(inventory);
  const finalReport = await inspectFinalReport(fileSystem, folderPath, folderRelative, inventory);
  if (!('present' in finalReport)) {
    return blocked(
      finalReport.code,
      finalReport.message,
      undefined,
      finalReport.relativePath,
    );
  }
  if (!finalReport.present) {
    return blocked(
      'FINAL_REPORT_MISSING',
      'FINAL_REPORT.md is required before an item can be archived.',
    );
  }
  if (!finalReport.valid) {
    return blocked(
      'FINAL_REPORT_INVALID',
      'FINAL_REPORT.md failed archive validation.',
    );
  }

  const indexRead = await readIndexFile(
    fileSystem,
    monthIndexPath,
    rootState.realRoot,
    `${ARCHIVE_DIR_NAME}/${entry.month}/${ARCHIVE_INDEX_FILE_NAME}`,
  );
  if (!indexRead.ok) {
    return blocked(indexRead.code, indexRead.message, undefined, indexRead.relativePath);
  }
  const monthEntries = scan.entries.filter(
    (existing) => existing.month === entry.month && existing.itemId !== request.item.itemId,
  );
  monthEntries.push(entry);
  const after = renderArchiveIndexRows(monthEntries);
  const beforeRows = rowsOf(indexRead.content);
  const afterRows = rowsOf(after);
  const beforeSet = new Set(beforeRows);
  const afterSet = new Set(afterRows);
  const addedRows = afterRows.filter((row) => !beforeSet.has(row)).sort(stableCompare);
  const removedRows = beforeRows.filter((row) => !afterSet.has(row)).sort(stableCompare);
  const indexRowConflict = beforeRows.some(
    (row) => row.includes(` · #${request.item.itemNumber} · `) && row !== entry.row,
  );
  if (indexRowConflict) {
    collisionCodes.push('INDEX_ROW_CONFLICT');
    collisions = { ...collisions, indexRowConflict: true, codes: collisionCodes };
    return blocked(
      'INDEX_CONFLICT',
      'The month INDEX already contains a conflicting row for this item number.',
      undefined,
      undefined,
      collisions,
    );
  }
  collisions = { ...collisions, codes: collisionCodes };

  const metadataDigest = sha256Hex(
    canonicalJson(
      [...metadataList]
        .sort((left, right) => stableCompare(left.itemId, right.itemId))
        .map((metadataItem) => ({
          itemId: metadataItem.itemId,
          itemNumber: metadataItem.itemNumber,
          slug: metadataItem.slug,
          title: metadataItem.title,
          projectId: metadataItem.projectId,
          botId: metadataItem.botId,
          version: metadataItem.version,
          closedAt: metadataItem.closedAt,
        })),
    ),
  );
  const idempotencyKey = sha256Hex(
    canonicalJson({
      schemaVersion: ARCHIVE_INDEX_SCHEMA_VERSION,
      kind: 'oabc-archive-idempotency',
      itemId: request.item.itemId,
      itemNumber: request.item.itemNumber,
      slug: request.item.slug,
      itemVersion: request.item.version,
      closedAt: request.item.closedAt,
      inventoryDigest: digest,
      destinationPath,
      row: entry.row,
    }),
  );
  const beforeDigest = indexRead.digest;
  const afterDigest = sha256Hex(utf8Bytes(after));
  const previewDigest = sha256Hex(
    canonicalJson({
      schemaVersion: ARCHIVE_INDEX_SCHEMA_VERSION,
      kind: 'oabc-archive-preview',
      item: {
        itemId: request.item.itemId,
        itemNumber: request.item.itemNumber,
        slug: request.item.slug,
        title: request.item.title,
        projectId: request.item.projectId,
        botId: request.item.botId,
        version: request.item.version,
        closedAt: request.item.closedAt,
      },
      sourcePath,
      destinationPath,
      month: entry.month,
      monthIndexPath,
      localDate: entry.localDate,
      folderName: entry.folderName,
      row: entry.row,
      timeZoneOffsetMinutes: request.timeZoneOffsetMinutes,
      inventory,
      inventoryDigest: digest,
      finalReport: {
        present: finalReport.present,
        valid: finalReport.valid,
        bytes: finalReport.bytes,
        sha256: finalReport.sha256,
      },
      indexAfterDigest: afterDigest,
      indexBefore: {
        exists: indexRead.exists,
        content: indexRead.content,
        digest: beforeDigest,
      },
      indexDiff: {
        addedRows,
        removedRows,
        afterDigest,
      },
      collisions,
      quarantine: scan.quarantine,
      status,
      archiveMetadataDigest: metadataDigest,
      idempotencyKey,
    }),
  );
  const indexNeedsUpdate = indexRead.content !== after;
  return {
    ok: true,
    status,
    item: request.item,
    sourcePath,
    destinationPath,
    month: entry.month,
    monthIndexPath,
    localDate: entry.localDate,
    folderName: entry.folderName,
    row: entry.row,
    finalReport,
    inventory,
    inventoryDigest: digest,
    itemVersion: request.item.version,
    indexDiff: {
      path: monthIndexPath,
      exists: indexRead.exists,
      before: indexRead.content,
      after,
      beforeDigest,
      afterDigest,
      addedRows,
      removedRows,
    },
    indexNeedsUpdate,
    collisions,
    quarantine: scan.quarantine,
    previewDigest,
    idempotencyKey,
  };
}

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

async function ensureDirectory(
  fileSystem: ArchiveFileSystem,
  root: string,
  realRoot: string,
  absolutePath: string,
  relativePath: string,
): Promise<ArchiveBlocked | { ok: true }> {
  if (!isContained(root, absolutePath)) {
    return blocked('OUT_OF_ROOT', 'The archive directory is outside the approved root.', undefined, relativePath);
  }
  const existing = await inspectChild(fileSystem, absolutePath, realRoot, relativePath);
  if (!existing.ok) return blocked(existing.code, existing.message, undefined, existing.relativePath);
  if (existing.stats === null) {
    try {
      await fileSystem.mkdir(absolutePath);
    } catch {
      return blocked('WRITE_FAILED', 'The archive directory could not be created.', undefined, relativePath);
    }
    const created = await inspectChild(fileSystem, absolutePath, realRoot, relativePath);
    if (!created.ok) return blocked(created.code, created.message, undefined, created.relativePath);
    if (created.stats === null || created.stats.kind !== 'directory') {
      return blocked('WRITE_FAILED', 'The archive directory could not be created.', undefined, relativePath);
    }
    return { ok: true };
  }
  if (existing.stats.kind !== 'directory') {
    return blocked('UNSAFE_ROOT', 'An archive parent is not a directory.', undefined, relativePath);
  }
  return { ok: true };
}

export interface ArchiveIndexWriteResult {
  readonly ok: true;
  readonly updated: boolean;
}

type ArchiveIndexWriteOutcome =
  | ArchiveIndexWriteResult
  | (ArchiveBlocked & { readonly publicationState: ArchiveIndexPublicationState });

function indexWriteOutcome(
  result: ArchiveBlocked,
  publication: ArchiveIndexPublicationState,
): ArchiveIndexWriteOutcome {
  // Spreading drops WeakMap-registered causes, so carry them to the new object.
  return recordCauses({ ...result, publicationState: publication }, ...archiveFailureCauses(result));
}

function indexTemporaryAction(pathPresent: boolean | null): string {
  if (pathPresent === true) {
    return 'A temporary object was observed at the INDEX publication path but its ownership could not be proven, so it was left untouched; inspect the archive month and remove it only after confirming it is not the month INDEX, then retry the same commit confirmation.';
  }
  if (pathPresent === null) {
    return 'Whether a temporary INDEX object remains could not be observed; inspect the archive month and retry the same commit confirmation once its state is known.';
  }
  return 'No temporary INDEX object was observed after the failed write; retry the same commit confirmation.';
}

async function writeIndexAtomically(
  fileSystem: ArchiveFileSystem,
  indexPath: string,
  content: string,
  key: string,
  relativePath: string,
  realRoot: string,
): Promise<ArchiveIndexWriteOutcome> {
  const current = await readIndexFile(fileSystem, indexPath, realRoot, relativePath);
  if (!current.ok) {
    return indexWriteOutcome(
      blocked(current.code, current.message, undefined, current.relativePath),
      'not-published',
    );
  }
  if (current.content === content) return { ok: true, updated: false };
  const temporaryPath = path.join(
    path.dirname(indexPath),
    `.INDEX.${uniqueTemporaryName(key, '.tmp')}`,
  );
  const owned = await createOwnedTemporary(fileSystem, temporaryPath, content);
  if (!owned.ok) {
    const unknownOwnership = owned.retained === null && owned.state !== 'not-created';
    const providerError = sanitizeProviderError(owned.cause);
    return indexWriteOutcome(
      blocked(
        unknownOwnership ? 'RECOVERY_REQUIRED' : 'WRITE_FAILED',
        `INDEX.md could not be written: ${describeTempFailure(owned.reason, owned.state)}.`,
        unknownOwnership ? indexTemporaryAction(owned.pathPresent) : undefined,
        relativePath,
        undefined,
        undefined,
        undefined,
        owned.state,
        owned.retained,
        {
          temporaryPathPresent: owned.pathPresent,
          indexPublication: 'not-published',
          ...(providerError === undefined ? {} : { providerError }),
          ...(owned.cause === undefined ? {} : { causes: [owned.cause] }),
        },
      ),
      'not-published',
    );
  }
  try {
    if (fileSystem.syncFile !== undefined) await fileSystem.syncFile(temporaryPath);
    await fileSystem.rename(temporaryPath, indexPath);
  } catch (error) {
    const cleanup = await removeOwnedTemporary(fileSystem, owned.temporary);
    // The publication call threw, but it may already have renamed the object
    // into place. Observe the destination instead of assuming either outcome.
    const observed = await readIndexFile(fileSystem, indexPath, realRoot, relativePath);
    const verified = observed.ok && observed.exists && observed.content === content;
    const mismatched = observed.ok && observed.exists && observed.content !== content;
    const publicationState: ArchiveIndexPublicationState = verified
      ? 'verified'
      : mismatched
        ? 'mismatched'
        : observed.ok
          ? 'not-published'
          : 'unverified';
    const unknownOwnership = !verified && cleanup.retained === null;
    const message = verified
      ? `INDEX.md reported a publication failure but the expected content was observed at the INDEX path; ${describeCleanupOutcome(cleanup)}.`
      : mismatched
        ? `INDEX.md could not be written and the INDEX path holds different content; ${describeCleanupOutcome(cleanup)}.`
        : `INDEX.md could not be written; ${describeCleanupOutcome(cleanup)}.`;
    const providerError = sanitizeProviderError(error);
    return indexWriteOutcome(
      blocked(
        unknownOwnership ? 'RECOVERY_REQUIRED' : 'WRITE_FAILED',
        message,
        unknownOwnership ? indexTemporaryAction(cleanup.pathPresent) : undefined,
        relativePath,
        undefined,
        undefined,
        undefined,
        cleanup.state,
        cleanup.retained,
        {
          temporaryPathPresent: cleanup.pathPresent,
          indexPublication: publicationState,
          ...(providerError === undefined ? {} : { providerError }),
          causes: cleanup.cause === undefined ? [error] : [error, cleanup.cause],
        },
      ),
      publicationState,
    );
  }
  const readback = await readIndexFile(fileSystem, indexPath, realRoot, relativePath);
  if (!readback.ok) {
    return indexWriteOutcome(
      blocked(
        'INTEGRITY_MISMATCH',
        'INDEX.md was published but cannot be read back.',
        'The month INDEX was published but its content could not be read back to verify it; inspect the month INDEX and retry the same commit confirmation to republish it.',
        readback.relativePath,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { indexPublication: 'unverified' },
      ),
      'unverified',
    );
  }
  if (readback.content !== content) {
    return indexWriteOutcome(
      blocked(
        'INTEGRITY_MISMATCH',
        'INDEX.md readback did not match the rebuilt content.',
        'The month INDEX exists but its content does not match the rebuilt archive INDEX; inspect the month INDEX and retry the same commit confirmation to republish it.',
        relativePath,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { indexPublication: 'mismatched' },
      ),
      'mismatched',
    );
  }
  return { ok: true, updated: true };
}

function nowIso(now?: () => string): string {
  if (now !== undefined) {
    const value = now();
    if (!isNonBlankString(value) || value.length > 64 || CONTROL_CHAR_PATTERN.test(value)) {
      throw new Error('invalid clock');
    }
    return value;
  }
  return new Date().toISOString();
}

async function volumeIdentityOf(
  fileSystem: ArchiveFileSystem,
  absolutePath: string,
): Promise<string | null> {
  if (fileSystem.volumeIdentity === undefined) return null;
  try {
    return await fileSystem.volumeIdentity(absolutePath);
  } catch {
    return null;
  }
}

function sameVolume(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && left === right;
}

function isJournalPhase(value: unknown): value is ArchiveJournalPhase {
  return typeof value === 'string' && JOURNAL_PHASES.includes(value as ArchiveJournalPhase);
}

function isJournalInventory(value: unknown): value is readonly ArchiveInventoryFile[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) {
    if (!isRecord(entry)) return false;
    if (
      typeof entry.relativePath !== 'string'
      || entry.relativePath.length === 0
      || entry.relativePath.length > 4096
      || entry.relativePath.startsWith('/')
      || entry.relativePath.includes('\\')
      || entry.relativePath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
      || typeof entry.bytes !== 'number'
      || !Number.isInteger(entry.bytes)
      || entry.bytes < 0
      || typeof entry.sha256 !== 'string'
      || !HASH_PATTERN.test(entry.sha256)
    ) {
      return false;
    }
  }
  return true;
}

function parseJournalRecord(value: unknown): ArchiveJournalRecord | null {
  if (!isRecord(value)) return null;
  if (value.schemaVersion !== 1) return null;
  if (typeof value.idempotencyKey !== 'string' || !HASH_PATTERN.test(value.idempotencyKey)) return null;
  if (typeof value.previewDigest !== 'string' || !HASH_PATTERN.test(value.previewDigest)) return null;
  if (typeof value.itemId !== 'string' || !isValidOpaqueId(value.itemId)) return null;
  if (!isValidItemNumber(value.itemNumber)) return null;
  if (typeof value.itemVersion !== 'string' || !isNonBlankString(value.itemVersion)) return null;
  if (typeof value.sourcePath !== 'string' || !isAbsoluteLocalPath(value.sourcePath)) return null;
  if (typeof value.destinationPath !== 'string' || !isAbsoluteLocalPath(value.destinationPath)) return null;
  if (typeof value.indexPath !== 'string' || !isAbsoluteLocalPath(value.indexPath)) return null;
  if (typeof value.month !== 'string' || !validateMonthName(value.month)) return null;
  if (typeof value.row !== 'string' || value.row.length === 0 || value.row.length > 4096) return null;
  if (!isJournalInventory(value.inventory)) return null;
  if (!isJournalPhase(value.phase)) return null;
  if (typeof value.updatedAt !== 'string') return null;
  try {
    archiveClosedAtInstant(value.updatedAt);
  } catch {
    return null;
  }
  if (value.lastError !== undefined && (typeof value.lastError !== 'string' || value.lastError.length > 500)) {
    return null;
  }
  return value as unknown as ArchiveJournalRecord;
}

function journalMatchesPreview(
  record: ArchiveJournalRecord,
  preview: ArchivePreview,
): boolean {
  try {
    const parsed = parseJournalRecord(record);
    if (parsed === null) return false;
    // The preview digest binds mutable INDEX/quarantine/collision state. A
    // resumed journal is matched by immutable identity only; the commit entry
    // point has already rebuilt the preview and rejected a stale confirmation.
    return (
      parsed.idempotencyKey === preview.idempotencyKey
      && parsed.itemId === preview.item.itemId
      && parsed.itemNumber === preview.item.itemNumber
      && parsed.itemVersion === preview.itemVersion
      && pathsEqual(parsed.sourcePath, preview.sourcePath)
      && pathsEqual(parsed.destinationPath, preview.destinationPath)
      && pathsEqual(parsed.indexPath, preview.monthIndexPath)
      && parsed.month === preview.month
      && parsed.row === preview.row
      && inventoryDigest(parsed.inventory) === preview.inventoryDigest
    );
  } catch {
    return false;
  }
}

const JOURNAL_TRANSITIONS: Readonly<Record<ArchiveJournalPhase, readonly ArchiveJournalPhase[]>> = {
  prepared: ['moving', 'moved', 'failed'],
  moving: ['moving', 'moved', 'failed'],
  moved: ['moved', 'indexing', 'complete', 'failed'],
  indexing: ['indexing', 'complete', 'failed'],
  failed: ['prepared', 'moving', 'moved', 'indexing', 'complete', 'failed'],
  complete: [],
};

function isLegalJournalTransition(from: ArchiveJournalPhase, to: ArchiveJournalPhase): boolean {
  return JOURNAL_TRANSITIONS[from].includes(to);
}

/**
 * Phases this attempt would write, starting from the persisted phase. Returns
 * `null` when the observed state cannot legally reach completion, which lets
 * the commit reject before creating any directory or moving anything.
 */
function plannedJournalPhases(
  current: ArchiveJournalPhase | null,
  sourceExists: boolean,
): ArchiveJournalPhase[] | null {
  const phases: ArchiveJournalPhase[] = [];
  const push = (phase: ArchiveJournalPhase): void => {
    const last = phases.length === 0 ? current : phases[phases.length - 1];
    if (last === phase) return;
    phases.push(phase);
  };
  if (sourceExists) {
    if (current === null) push('prepared');
    push('moving');
    push('moved');
  } else if (current !== 'indexing') {
    push('moved');
  }
  push('indexing');
  push('complete');
  let from = current;
  for (const phase of phases) {
    if (from !== null && !isLegalJournalTransition(from, phase)) return null;
    from = phase;
  }
  return phases;
}

/** Deepest existing ancestor, so a volume can be proven before mkdir. */
async function volumeAnchor(
  fileSystem: ArchiveFileSystem,
  targetPath: string,
): Promise<string> {
  let current = path.resolve(targetPath);
  for (let depth = 0; depth < 256; depth += 1) {
    let stats: ArchiveEntryStat | null;
    try {
      stats = await fileSystem.lstat(current);
    } catch {
      stats = null;
    }
    if (stats !== null) return current;
    const parent = path.dirname(current);
    if (pathsEqual(parent, current)) return current;
    current = parent;
  }
  return current;
}

async function verifyInventoryAt(
  fileSystem: ArchiveFileSystem,
  folderPath: string,
  realRoot: string,
  expected: readonly ArchiveInventoryFile[],
): Promise<ArchiveFailure | { ok: true }> {
  const actual: ArchiveInventoryFile[] = [];
  const result = await inventoryDirectory(fileSystem, folderPath, realRoot, '', actual);
  if (!result.ok) return result;
  actual.sort((left, right) => stableCompare(left.relativePath, right.relativePath));
  if (actual.length !== expected.length) {
    return fail('INTEGRITY_MISMATCH', 'The destination inventory does not match the preview.');
  }
  for (let index = 0; index < actual.length; index += 1) {
    const left = actual[index];
    const right = expected[index];
    if (
      left.relativePath !== right.relativePath
      || left.bytes !== right.bytes
      || left.sha256 !== right.sha256
    ) {
      return fail('INTEGRITY_MISMATCH', 'The destination bytes do not match the preview.');
    }
  }
  return { ok: true };
}

export async function commitArchiveMove(
  request: ArchiveCommitRequest,
): Promise<ArchiveCommitResult> {
  if (!isRecord(request)) return blocked('INVALID_INPUT', 'Archive commit request is invalid.');
  if (!HASH_PATTERN.test(request.previewDigest) || !HASH_PATTERN.test(request.idempotencyKey)) {
    return blocked('CONFIRMATION_INVALID', 'The archive confirmation is malformed.');
  }
  if (!isNonBlankString(request.itemVersion) || request.itemVersion.length > 200) {
    return blocked('CONFIRMATION_INVALID', 'The archive confirmation item version is invalid.');
  }
  if (
    !request.ownerConfirmation
    || typeof request.ownerConfirmation.confirm !== 'function'
    || !request.itemStateReader
    || typeof request.itemStateReader.read !== 'function'
    || !request.journal
    || typeof request.journal.load !== 'function'
    || typeof request.journal.save !== 'function'
  ) {
    return blocked('INVALID_INPUT', 'Archive commit ports are incomplete.');
  }
  const fileSystem = request.fileSystem
    ?? request.previewRequest.fileSystem
    ?? createNodeArchiveFileSystem();
  const preview = await buildArchivePreview({ ...request.previewRequest, fileSystem });
  if (!preview.ok) return preview;
  if (preview.previewDigest !== request.previewDigest) {
    return blocked('PREVIEW_STALE', 'The archive preview changed; build a new preview before committing.');
  }
  if (preview.itemVersion !== request.itemVersion) {
    return blocked('ITEM_VERSION_MISMATCH', 'The item version changed since the preview.');
  }
  if (preview.idempotencyKey !== request.idempotencyKey) {
    return blocked('CONFIRMATION_INVALID', 'The archive idempotency key does not match the preview.');
  }
  let confirmed = false;
  try {
    confirmed = await request.ownerConfirmation.confirm({
      previewDigest: preview.previewDigest,
      itemVersion: preview.itemVersion,
      idempotencyKey: preview.idempotencyKey,
      itemId: preview.item.itemId,
      sourcePath: preview.sourcePath,
      destinationPath: preview.destinationPath,
    });
  } catch {
    confirmed = false;
  }
  if (!confirmed) {
    return blocked('CONFIRMATION_REJECTED', 'The owner did not confirm the archive move.');
  }
  let currentStateValue: unknown;
  try {
    currentStateValue = await request.itemStateReader.read(preview.item.itemId);
  } catch {
    return blocked(
      'ITEM_STATE_UNKNOWN',
      'The Orca item state could not be re-read before commit.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  if (!isRecord(currentStateValue)) {
    return blocked(
      'ITEM_STATE_UNKNOWN',
      'The Orca item state could not be re-read before commit.',
      ARCHIVE_FINISH_IN_ORCA_ACTION,
    );
  }
  // Status/receipt validity is checked before the version comparison so a
  // malformed object is never shadowed as ITEM_CHANGED.
  const stateGate = evaluateArchiveItemStateGate(currentStateValue);
  if (!stateGate.ok) return stateGate;
  if ((currentStateValue as unknown as ArchiveItemState).version !== preview.itemVersion) {
    return blocked('ITEM_CHANGED', 'The item version changed before the archive move started.');
  }

  const rootCheck = validateApprovedRoot(request.previewRequest.approvedJobsRoot);
  if (!rootCheck.ok) return blocked(rootCheck.code, rootCheck.message);
  const rootState = await assertRootDirectory(fileSystem, rootCheck.root);
  if (!rootState.ok) return blocked(rootState.code, rootState.message);

  const monthDirectory = path.join(rootCheck.root, ARCHIVE_DIR_NAME, preview.month);
  for (const parent of [
    { path: path.join(rootCheck.root, ARCHIVE_ACTIVE_DIR_NAME), relative: ARCHIVE_ACTIVE_DIR_NAME },
    { path: path.join(rootCheck.root, ARCHIVE_DIR_NAME), relative: ARCHIVE_DIR_NAME },
    {
      path: monthDirectory,
      relative: `${ARCHIVE_DIR_NAME}/${preview.month}`,
    },
  ]) {
    const inspected = await inspectChild(fileSystem, parent.path, rootState.realRoot, parent.relative);
    if (!inspected.ok) return blocked(inspected.code, inspected.message, undefined, inspected.relativePath);
    if (inspected.stats !== null && inspected.stats.kind !== 'directory') {
      return blocked('UNSAFE_ROOT', 'An archive parent is not a directory.', undefined, parent.relative);
    }
  }
  let journalRecord: ArchiveJournalRecord | null = null;
  try {
    journalRecord = await request.journal.load(preview.idempotencyKey);
  } catch {
    return blocked('JOURNAL_UNAVAILABLE', 'The archive journal cannot be read.');
  }
  if (journalRecord !== null) {
    const parsedJournal = parseJournalRecord(journalRecord);
    if (parsedJournal === null || !journalMatchesPreview(parsedJournal, preview)) {
      return blocked('JOURNAL_UNAVAILABLE', 'The archive journal does not match this preview.');
    }
    journalRecord = parsedJournal;
  }

  const sourceRelative = `${ARCHIVE_ACTIVE_DIR_NAME}/${preview.folderName}`;
  const destinationRelative = `${ARCHIVE_DIR_NAME}/${preview.month}/${preview.folderName}`;
  const indexRelative = `${ARCHIVE_DIR_NAME}/${preview.month}/${ARCHIVE_INDEX_FILE_NAME}`;
  const effectState = { moved: false, indexUpdated: false };
  // A persisted `moved`/`indexing`/`complete` record is durable evidence that an
  // earlier invocation completed the rename. `complete` also implies an INDEX
  // publication, but its current presence is observed rather than assumed.
  // Effects are reported for the whole operation (prior + current), so a retry
  // never claims that no archive effect occurred.
  if (journalRecord !== null) {
    if (
      journalRecord.phase === 'moved'
      || journalRecord.phase === 'indexing'
      || journalRecord.phase === 'complete'
    ) {
      effectState.moved = true;
    }
  }
  let movedThisInvocation = false;
  const recoveryAction = (
    moved: boolean | null,
    indexUpdated: boolean,
    indexExists: boolean | null,
  ): string => {
    if (moved === null) {
      return 'Whether the item folder is at the archive destination could not be verified from the observed paths; inspect the active and archive locations, preserve both, and retry the same commit confirmation once the folder state is known.';
    }
    if (!moved && !indexUpdated) {
      return 'No archive effect completed; resolve the reported problem and retry the commit with the same preview confirmation.';
    }
    if (!indexUpdated) {
      if (journalRecord?.phase === 'complete' && indexExists === false) {
        return 'The item folder is at the archive destination but the month INDEX is missing and could not be repaired; retry the same commit confirmation to rebuild the INDEX from the archive contents.';
      }
      if (indexExists === true) {
        return 'The item folder is at the archive destination and a month INDEX file exists, but its content is not confirmed to match the archive; inspect and republish the INDEX by retrying the same commit confirmation.';
      }
      return 'The item folder is already at the archive destination but the month INDEX is not confirmed; retry the same commit confirmation so the journal resumes without a duplicate move.';
    }
    return 'The item folder and month INDEX are already in their archive state; retry the same commit confirmation so the journal resumes without a duplicate move or row.';
  };
  interface ObservedPath {
    readonly exists: boolean | null;
    readonly kind: ArchiveEntryKind | null;
  }
  const observeAt = async (absolutePath: string, relative: string): Promise<ObservedPath> => {
    const inspected = await inspectChild(fileSystem, absolutePath, rootState.realRoot, relative);
    if (!inspected.ok) return { exists: null, kind: null };
    return {
      exists: inspected.stats !== null,
      kind: inspected.stats?.kind ?? null,
    };
  };
  const currentEffects = async (
    requiredAction?: string | ((indexExists: boolean | null) => string),
    options: { readonly indexUpdatedFromComplete?: boolean } = {},
  ): Promise<ArchiveEffectReport> => {
    const source = await observeAt(preview.sourcePath, sourceRelative);
    const destination = await observeAt(preview.destinationPath, destinationRelative);
    const index = await observeAt(preview.monthIndexPath, indexRelative);
    // Only an observed directory at the destination together with an observed
    // absence at the source proves the folder is archived. A non-directory or
    // unreadable destination stays unknown; it is never described as moved.
    const moved = source.exists === false && destination.kind === 'directory'
      ? true
      : source.exists === true
        ? false
        : source.exists === false && destination.exists === false
          ? false
          : null;
    // A persisted `complete` record is evidence of a prior INDEX publication, but
    // only an observed INDEX may be reported as updated/present. A missing or
    // mismatching INDEX that failed repair must not be described as already in
    // its archive state.
    const completeIndexObserved = options.indexUpdatedFromComplete !== false
      && journalRecord?.phase === 'complete'
      && index.exists === true;
    const indexUpdated = effectState.indexUpdated || completeIndexObserved;
    const indexExists = index.exists;
    return {
      moved,
      indexUpdated,
      sourceExists: source.exists,
      destinationExists: destination.exists,
      indexExists,
      journalPhase: journalRecord?.phase ?? null,
      requiredAction: typeof requiredAction === 'function'
        ? requiredAction(indexExists)
        : requiredAction ?? recoveryAction(moved, indexUpdated, indexExists),
    };
  };
  const postMoveBlocked = async (
    code: ArchiveProblemCode,
    message: string,
    relativePath?: string,
    journalFailure?: ArchiveJournalFailure,
    requiredAction?: string,
  ): Promise<ArchiveBlocked> =>
    blocked(
      code,
      message,
      requiredAction,
      relativePath,
      undefined,
      await currentEffects(requiredAction),
      journalFailure,
    );
  // A retry can fail after the folder was already moved by an earlier attempt.
  // Those exits must report the prior/current effects; pre-move exits keep the
  // lean block shape.
  const movedBlocked = async (
    code: ArchiveProblemCode,
    message: string,
    relativePath?: string,
    requiredAction?: string,
  ): Promise<ArchiveBlocked> => (
    effectState.moved
      ? postMoveBlocked(code, message, relativePath, undefined, requiredAction)
      : blocked(code, message, requiredAction, relativePath)
  );

  if (journalRecord !== null && journalRecord.phase === 'complete') {
    const verified = await verifyInventoryAt(
      fileSystem,
      preview.destinationPath,
      rootState.realRoot,
      preview.inventory,
    );
    if (!verified.ok) {
      return blocked(
        verified.code,
        verified.message,
        undefined,
        undefined,
        undefined,
        await currentEffects(
          'The folder is present at the archive destination but its contents could not be verified as the archived item; resolve the integrity problem and retry the same commit confirmation. The terminal journal record remains complete.',
        ),
      );
    }
    const completeScan = await performScan({
      approvedJobsRoot: rootCheck.root,
      verifiedItems: previewMetadataList(preview.item, request.previewRequest.verifiedItems),
      timeZoneOffsetMinutes: request.previewRequest.timeZoneOffsetMinutes,
      fileSystem,
    });
    if (!completeScan.ok) {
      return blocked(
        completeScan.code,
        completeScan.message,
        undefined,
        completeScan.relativePath,
        undefined,
        await currentEffects(
          'The folder is present at the archive destination but the month INDEX could not be rebuilt from the archive contents; resolve the reported problem and retry the same commit confirmation. The terminal journal record remains complete.',
        ),
      );
    }
    const content = renderArchiveIndexRows(
      completeScan.entries.filter((entry) => entry.month === preview.month),
    );
    const repaired = await writeIndexAtomically(
      fileSystem,
      preview.monthIndexPath,
      content,
      preview.idempotencyKey,
      indexRelative,
      rootState.realRoot,
    );
    if (!repaired.ok) {
      const publication = repaired.publicationState;
      if (publication === 'verified') effectState.indexUpdated = true;
      return blocked(
        repaired.code,
        repaired.message,
        undefined,
        repaired.relativePath,
        undefined,
        await currentEffects(
          publication === 'verified'
            ? 'The month INDEX was published with the expected content for the completed archive, but the write call reported a failure; retry the same commit confirmation to finish the journal.'
            : publication === 'unverified' || publication === 'mismatched'
              ? 'The terminal journal says complete, but the month INDEX exists and could not be verified to match the archive (its content could not be read or does not match); inspect the INDEX, rebuild it, and retry the same commit confirmation.'
              : (indexExists) => {
                  if (indexExists === false) {
                    return 'The terminal journal says complete, but the month INDEX is missing and could not be repaired; rebuild the INDEX and retry the same commit confirmation.';
                  }
                  if (indexExists === true) {
                    return 'The terminal journal says complete, but the month INDEX exists and could not be verified to match the archive; rebuild the INDEX and retry the same commit confirmation.';
                  }
                  return 'The terminal journal says complete, but whether the month INDEX exists could not be observed and repair failed; inspect the archive month, rebuild the INDEX, and retry the same commit confirmation.';
                },
          { indexUpdatedFromComplete: publication === 'verified' },
        ),
        undefined,
        repaired.temporaryState,
        repaired.temporaryRetained,
        {
          temporaryPathPresent: repaired.temporaryPathPresent,
          indexPublication: publication,
          ...(repaired.providerError === undefined
            ? {}
            : { providerError: repaired.providerError }),
          ...(archiveFailureCauses(repaired).length === 0
            ? {}
            : { causes: archiveFailureCauses(repaired) }),
        },
      );
    }
    // Replaying a complete journal reports the effects that were already
    // completed by the earlier invocation, not a fresh no-op. Reaching here
    // proves the INDEX is present and matches the rebuilt content.
    effectState.indexUpdated = true;
    return {
      ok: true,
      status: 'already-archived',
      moved: effectState.moved,
      indexUpdated: effectState.indexUpdated,
      itemId: preview.item.itemId,
      destinationPath: preview.destinationPath,
      monthIndexPath: preview.monthIndexPath,
      previewDigest: preview.previewDigest,
      idempotencyKey: preview.idempotencyKey,
      journalPhase: 'complete',
    };
  }

  const sourceInspected = await inspectChild(
    fileSystem,
    preview.sourcePath,
    rootState.realRoot,
    sourceRelative,
  );
  if (!sourceInspected.ok) {
    return movedBlocked(sourceInspected.code, sourceInspected.message, sourceInspected.relativePath);
  }
  const destinationInspected = await inspectChild(
    fileSystem,
    preview.destinationPath,
    rootState.realRoot,
    destinationRelative,
  );
  if (!destinationInspected.ok) {
    return movedBlocked(
      destinationInspected.code,
      destinationInspected.message,
      destinationInspected.relativePath,
    );
  }
  const sourceExists = sourceInspected.stats !== null;
  const destinationExists = destinationInspected.stats !== null;
  // Only a verified directory at the archive destination, with an observed
  // absence at the source, proves an earlier move. A foreign or non-directory
  // destination never becomes a moved claim.
  if (!sourceExists && destinationInspected.stats?.kind === 'directory') effectState.moved = true;
  if (sourceExists && destinationExists) {
    return movedBlocked('DESTINATION_EXISTS', 'Both the active and archive folders exist.');
  }
  if (!sourceExists && !destinationExists) {
    return movedBlocked('SOURCE_MISSING', 'Neither the active nor archive folder exists.');
  }
  if (sourceExists && sourceInspected.stats?.kind !== 'directory') {
    return movedBlocked('SOURCE_MISSING', 'The active item folder is not a directory.');
  }
  if (!sourceExists && destinationInspected.stats?.kind !== 'directory') {
    // A non-directory destination is a conflict, not evidence of a completed
    // move. Report the observed paths even when no journal records a move.
    return postMoveBlocked(
      'INTEGRITY_MISMATCH',
      'The archive destination exists but is not a directory; the item folder is not verified there.',
      destinationRelative,
      undefined,
      'The archive destination path exists but is not a directory, so the item folder cannot be confirmed there. Resolve the conflicting object at the archive destination and retry the same commit confirmation once the destination is a directory. The item is not reported as moved.',
    );
  }
  if (sourceExists) {
    const sourceVerify = await verifyInventoryAt(
      fileSystem,
      preview.sourcePath,
      rootState.realRoot,
      preview.inventory,
    );
    if (!sourceVerify.ok) {
      return blocked(sourceVerify.code, sourceVerify.message);
    }
  } else {
    const destinationVerify = await verifyInventoryAt(
      fileSystem,
      preview.destinationPath,
      rootState.realRoot,
      preview.inventory,
    );
    if (!destinationVerify.ok) {
      return movedBlocked(destinationVerify.code, destinationVerify.message);
    }
  }

  // Reject an illegal journal plan before any archive/month directory, move or
  // INDEX write happens, so a rejected transition has no filesystem effects.
  const plannedPhases = plannedJournalPhases(journalRecord?.phase ?? null, sourceExists);
  if (plannedPhases === null) {
    return movedBlocked(
      'JOURNAL_UNAVAILABLE',
      'The persisted archive journal phase cannot legally reach completion from the observed folder state; no preparatory directory, move or INDEX write was attempted in this attempt.',
    );
  }

  // Prove the volume of the actual source directory (not its parent) against
  // the destination volume before creating directories or moving anything.
  const destinationVolume = await volumeIdentityOf(
    fileSystem,
    await volumeAnchor(fileSystem, monthDirectory),
  );
  const sourceVolume = await volumeIdentityOf(
    fileSystem,
    sourceExists ? preview.sourcePath : preview.destinationPath,
  );
  if (!sameVolume(sourceVolume, destinationVolume)) {
    return movedBlocked(
      'VOLUME_MISMATCH',
      effectState.moved
        ? 'The archive destination volume identity is not proven equal to the required volume; the folder was already moved by an earlier attempt and no INDEX was published in this attempt. Retry/recovery is required.'
        : 'The actual source directory and destination volume identities are not proven equal; no move or INDEX publication was attempted.',
    );
  }
  let provenVolume: string | null = destinationVolume;

  const ensuredArchive = await ensureDirectory(
    fileSystem,
    rootCheck.root,
    rootState.realRoot,
    path.join(rootCheck.root, ARCHIVE_DIR_NAME),
    ARCHIVE_DIR_NAME,
  );
  if (!ensuredArchive.ok) {
    return movedBlocked(ensuredArchive.code, ensuredArchive.message, ensuredArchive.relativePath);
  }
  const ensuredMonth = await ensureDirectory(
    fileSystem,
    rootCheck.root,
    rootState.realRoot,
    monthDirectory,
    `${ARCHIVE_DIR_NAME}/${preview.month}`,
  );
  if (!ensuredMonth.ok) {
    return movedBlocked(ensuredMonth.code, ensuredMonth.message, ensuredMonth.relativePath);
  }

  const baseRecord: Omit<ArchiveJournalRecord, 'phase'> = {
    schemaVersion: 1,
    idempotencyKey: preview.idempotencyKey,
    previewDigest: preview.previewDigest,
    itemId: preview.item.itemId,
    itemNumber: preview.item.itemNumber,
    itemVersion: preview.itemVersion,
    sourcePath: preview.sourcePath,
    destinationPath: preview.destinationPath,
    month: preview.month,
    indexPath: preview.monthIndexPath,
    row: preview.row,
    inventory: preview.inventory,
    updatedAt: nowIso(request.now),
  };
  const saveJournal = async (
    phase: ArchiveJournalPhase,
    lastError?: string,
  ): Promise<ArchiveBlocked | { ok: true }> => {
    if (journalRecord !== null) {
      if (journalRecord.phase === phase) return { ok: true };
      if (!isLegalJournalTransition(journalRecord.phase, phase)) {
        return blocked(
          'JOURNAL_UNAVAILABLE',
          'The archive journal phase transition is not allowed.',
        );
      }
    }
    const record: ArchiveJournalRecord = {
      ...baseRecord,
      phase,
      updatedAt: nowIso(request.now),
      ...(lastError === undefined ? {} : { lastError }),
    };
    try {
      await request.journal.save(record);
      journalRecord = record;
      return { ok: true };
    } catch (error) {
      const failure = journalFailureOf(error);
      return blocked(
        'JOURNAL_UNAVAILABLE',
        journalFailureMessage(failure),
        undefined,
        undefined,
        undefined,
        undefined,
        failure,
        undefined,
        undefined,
        {
          ...(failure.providerError === undefined ? {} : { providerError: failure.providerError }),
          ...(archiveFailureCauses(failure).length === 0
            ? {}
            : { causes: archiveFailureCauses(failure) }),
        },
      );
    }
  };
  const journalFailureNote = (failure: ArchiveBlocked | { ok: true }): string => {
    if (failure.ok) return '';
    const detail = failure.journalFailure;
    if (detail?.kind === 'temporary-unowned') {
      return ' The corresponding failure journal record also could not be written; its temporary object was left untouched because ownership could not be proven.';
    }
    if (detail?.kind === 'temporary-unremoved') {
      if (detail.temporaryState === 'unsupported-removal') {
        return ' The corresponding failure journal record also could not be written; its temporary object may remain because removal is unsupported.';
      }
      return ' The corresponding failure journal record also could not be written; its temporary object could not be removed.';
    }
    if (detail?.kind === 'temporary-retention-unknown') {
      return ' The corresponding failure journal record also could not be written and whether its temporary object remains is unknown.';
    }
    return ' The corresponding failure journal record also could not be written.';
  };
  const journalFailureTag = (
    failure: ArchiveBlocked | { ok: true },
  ): ArchiveJournalFailure | undefined => (failure.ok ? undefined : failure.journalFailure);

  if (sourceExists) {
    if (journalRecord === null) {
      const prepared = await saveJournal('prepared');
      if (!prepared.ok) return prepared;
    }
    const moving = await saveJournal('moving');
    if (!moving.ok) return moving;
    try {
      await fileSystem.rename(preview.sourcePath, preview.destinationPath);
    } catch {
      const failureJournal = await saveJournal('failed', 'move');
      return blocked(
        'WRITE_FAILED',
        `The archive folder could not be moved.${journalFailureNote(failureJournal)}`,
        undefined,
        undefined,
        undefined,
        undefined,
        journalFailureTag(failureJournal),
      );
    }
    movedThisInvocation = true;
    effectState.moved = true;
    const destinationVerify = await verifyInventoryAt(
      fileSystem,
      preview.destinationPath,
      rootState.realRoot,
      preview.inventory,
    );
    if (!destinationVerify.ok) {
      const failureJournal = await saveJournal('failed', 'integrity');
      return postMoveBlocked(
        destinationVerify.code,
        `${destinationVerify.message}${journalFailureNote(failureJournal)}`,
        undefined,
        journalFailureTag(failureJournal),
      );
    }
    const movedVolume = await volumeIdentityOf(fileSystem, preview.destinationPath);
    if (!sameVolume(provenVolume, movedVolume)) {
      const failureJournal = await saveJournal('failed', 'volume');
      return postMoveBlocked(
        'VOLUME_MISMATCH',
        `The destination volume identity does not match the proven source volume after the move; retry/recovery is required.${journalFailureNote(failureJournal)}`,
        undefined,
        journalFailureTag(failureJournal),
      );
    }
    provenVolume = movedVolume;
  }

  // A crash can persist `indexing` with the source gone and the destination
  // present. That state resumes the index/complete step directly; issuing
  // `indexing -> moved` would be illegal and would wedge the retry.
  if (journalRecord === null || journalRecord.phase !== 'indexing') {
    const movedJournal = await saveJournal('moved');
    if (!movedJournal.ok) {
      return postMoveBlocked(
        'JOURNAL_UNAVAILABLE',
        movedJournal.message,
        undefined,
        movedJournal.journalFailure,
      );
    }
  }

  const indexing = await saveJournal('indexing');
  if (!indexing.ok) {
    return postMoveBlocked(
      'JOURNAL_UNAVAILABLE',
      indexing.message,
      undefined,
      indexing.journalFailure,
    );
  }
  const indexVolume = await volumeIdentityOf(
    fileSystem,
    await volumeAnchor(fileSystem, preview.monthIndexPath),
  );
  if (!sameVolume(provenVolume, indexVolume)) {
    const failureJournal = await saveJournal('failed', 'volume');
    return postMoveBlocked(
      'VOLUME_MISMATCH',
      `The INDEX volume identity does not match the moved item; retry/recovery is required.${journalFailureNote(failureJournal)}`,
      undefined,
      journalFailureTag(failureJournal),
    );
  }
  const scan = await performScan({
    approvedJobsRoot: rootCheck.root,
    verifiedItems: previewMetadataList(preview.item, request.previewRequest.verifiedItems),
    timeZoneOffsetMinutes: request.previewRequest.timeZoneOffsetMinutes,
    fileSystem,
  });
  if (!scan.ok) {
    const failureJournal = await saveJournal('failed', 'index-scan');
    return postMoveBlocked(
      scan.code,
      `${scan.message}${journalFailureNote(failureJournal)}`,
      scan.relativePath,
      journalFailureTag(failureJournal),
    );
  }
  const monthEntries = scan.entries.filter((entry) => entry.month === preview.month);
  const expectedContent = renderArchiveIndexRows(monthEntries);
  const rebuilt = scan.months.find((month) => month.month === preview.month);
  if (
    rebuilt === undefined
    || !monthEntries.some(
      (entry) => entry.itemId === preview.item.itemId && entry.row === preview.row,
    )
    || rebuilt.content !== expectedContent
  ) {
    const failureJournal = await saveJournal('failed', 'index-rebuild');
    return postMoveBlocked(
      'INDEX_REBUILD_FAILED',
      `The derived INDEX did not include the archived item.${journalFailureNote(failureJournal)}`,
      undefined,
      journalFailureTag(failureJournal),
    );
  }
  const indexResult = await writeIndexAtomically(
    fileSystem,
    preview.monthIndexPath,
    expectedContent,
    preview.idempotencyKey,
    indexRelative,
    rootState.realRoot,
  );
  if (!indexResult.ok) {
    if (indexResult.publicationState === 'verified') effectState.indexUpdated = true;
    const failureJournal = await saveJournal('failed', 'index-write');
    const publicationAction = indexResult.publicationState === 'verified'
      ? 'The month INDEX was published with the expected content; retry the same commit confirmation to finish the journal.'
      : indexResult.publicationState === 'mismatched'
        ? 'The month INDEX exists but its content does not match the rebuilt archive INDEX; inspect the month INDEX and retry the same commit confirmation to republish it.'
        : indexResult.publicationState === 'unverified'
          ? 'The month INDEX was published but its content could not be read back to verify it; inspect the month INDEX and retry the same commit confirmation to republish it.'
          : undefined;
    return blocked(
      indexResult.code,
      `${indexResult.message}${journalFailureNote(failureJournal)}`,
      publicationAction ?? indexResult.requiredAction,
      indexResult.relativePath,
      undefined,
      await currentEffects(publicationAction ?? indexResult.requiredAction),
      journalFailureTag(failureJournal),
      indexResult.temporaryState,
      indexResult.temporaryRetained,
      {
        temporaryPathPresent: indexResult.temporaryPathPresent,
        indexPublication: indexResult.publicationState,
        ...(indexResult.providerError === undefined
          ? {}
          : { providerError: indexResult.providerError }),
        ...(archiveFailureCauses(indexResult).length === 0
          ? {}
          : { causes: archiveFailureCauses(indexResult) }),
      },
    );
  }
  // A successful write proves the INDEX is present and matches the rebuilt
  // content, whether this invocation published it or the verified file already
  // matched. Both post-INDEX failures and a later retry success must report
  // that prior+current state rather than `updated: false`.
  effectState.indexUpdated = true;
  const publishedIndexVolume = await volumeIdentityOf(fileSystem, preview.monthIndexPath);
  if (!sameVolume(provenVolume, publishedIndexVolume)) {
    const failureJournal = await saveJournal('failed', 'volume');
    return postMoveBlocked(
      'VOLUME_MISMATCH',
      `The published INDEX volume identity does not match the moved item; retry/recovery is required.${journalFailureNote(failureJournal)}`,
      undefined,
      journalFailureTag(failureJournal),
    );
  }
  const complete = await saveJournal('complete');
  if (!complete.ok) {
    return postMoveBlocked(
      'JOURNAL_UNAVAILABLE',
      `${complete.message} The item and INDEX were committed but the terminal archive journal record is not durable; retry the same confirmation to finish the journal.`,
      undefined,
      complete.journalFailure,
    );
  }
  return {
    ok: true,
    status: movedThisInvocation ? 'archived' : 'already-archived',
    moved: effectState.moved,
    indexUpdated: effectState.indexUpdated,
    itemId: preview.item.itemId,
    destinationPath: preview.destinationPath,
    monthIndexPath: preview.monthIndexPath,
    previewDigest: preview.previewDigest,
    idempotencyKey: preview.idempotencyKey,
    journalPhase: 'complete',
  };
}

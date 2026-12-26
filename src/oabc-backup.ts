// OABC P1 local foundation — backup manifests and safe snapshot creation.
//
// This is an unwired foundation slice: nothing here is imported by routes, the
// broker, the scheduler, the desktop shell or any live quota path. It provides
// the typed schema-1 manifest, canonical `manifest.sha256`, a strict portable
// path/inventory validator, an allowlisted content filter (supported file kinds
// and parsed settings only), and a same-volume staged snapshot writer that
// re-reads and verifies every byte before atomically publishing.
//
// Safety rules:
//   - A backup root can only be used through an opaque capability produced by
//     `validateBackupRoot` and registered in an unexported in-process WeakSet.
//     A caller-created object literal, clone or serialized copy is not valid;
//     actual ACL attestation lives behind `oabc-backup-acl.ts`, whose
//     production implementation always fails closed.
//   - Snapshot payloads pass the allowlist/content filter before any file is
//     created. Unknown kinds, unscannable bytes, forbidden names and detected
//     secrets fail closed; no staging directory is created in that case.
//   - Staging works only under `<root>/.staging` on the same volume as the
//     validated root. There is no fallback to another drive or root.
//   - A failed attempt removes only that attempt's own staging directory. A
//     published snapshot is never deleted, and an existing target path is never
//     overwritten.
//   - Paths inside the manifest are normalized portable relative paths. Local
//     machine-private metadata (`local.rootPath`, `local.machineId`) lives only
//     in the local manifest and is dropped by `projectPortableManifest`.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  checkContainedPath,
  inspectLocalPathSpelling,
  resolveLocalRoot,
} from './oabc-path-guard';
import { withProcessLock, type LockLease } from './oabc-locks';
import { inspectBackupRootAcl, type BackupProtectedRoots } from './oabc-backup-acl';

export type { BackupProtectedRoots } from './oabc-backup-acl';

export const BACKUP_MANIFEST_SCHEMA_VERSION = 1;
export const BACKUP_MANIFEST_FILE = 'manifest.json';
export const BACKUP_MANIFEST_HASH_FILE = 'manifest.sha256';
export const BACKUP_PAYLOAD_DIR = 'payload';
export const BACKUP_STAGING_DIR = '.staging';
export const BACKUP_EXPORTER_VERSION = '1.0.0';

// Shared writer/verifier limits (DESIGN A "Files"): update together.
export const BACKUP_MAX_ENTRIES = 8192;
export const BACKUP_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const BACKUP_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const BACKUP_MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export const BACKUP_SECRET_SCANNER_REVISION = 'oabc-secret-v1';
export const BACKUP_SECRET_APPROVAL_STORE_SCHEMA_VERSION = 1;
export const BACKUP_MAX_SECRET_APPROVALS = 8192;
export const BACKUP_MAX_SECRET_APPROVAL_FILE_BYTES = 4 * 1024 * 1024;

const MAX_MANIFEST_BYTES = BACKUP_MAX_MANIFEST_BYTES;
const MAX_MANIFEST_HASH_BYTES = 256;
const MAX_FILE_BYTES = BACKUP_MAX_FILE_BYTES;
const MAX_TOTAL_BYTES = BACKUP_MAX_TOTAL_BYTES;
const MAX_FILES = BACKUP_MAX_ENTRIES;
const MAX_MISSING_OPTIONAL = BACKUP_MAX_ENTRIES;
const MAX_PORTABLE_PATH_LENGTH = 512;
const MAX_PORTABLE_SEGMENT_LENGTH = 200;
const MAX_REASON_LENGTH = 500;
const CAPABILITY_MAX_AGE_MS = 5 * 60 * 1000;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
const BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const EXPORTER_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const SCANNER_REVISION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._:-]{0,63}$/;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_INVALID_CHARS = /[<>"|?*]/;
const WINDOWS_SHORT_NAME = /~\d/;

export type BackupCategory =
  | 'daily-bots'
  | 'pre-change'
  | 'update'
  | 'pre-delete'
  | 'migration'
  | 'git-bundles';

export const BACKUP_CATEGORIES: readonly BackupCategory[] = [
  'daily-bots',
  'pre-change',
  'update',
  'pre-delete',
  'migration',
  'git-bundles',
];

export type BackupSourceKind = 'local' | 'imported' | 'mixed';
export type BackupConsistency = 'stable' | 'partial';

export const BACKUP_OMISSION_REASONS = [
  'binary',
  'unreadable',
  'linked',
  'unknown-entry',
  'over-limit',
  'unsafe-name',
  'alias-collision',
  'changed-during-read',
  'unapproved-secret',
  'name-secret',
] as const;

export type BackupOmissionReason = (typeof BACKUP_OMISSION_REASONS)[number];

/**
 * One file or folder left out of a pack. `path` is present only when a safe
 * portable relative path can be recorded; otherwise `folder` names the nearest
 * safe enclosing folder (an empty string is the home root) and `unrecordable`
 * marks the pack as unable to record that name. Secret omissions carry only
 * line numbers, never matched values.
 */
export interface BackupOmission {
  readonly path: string | null;
  readonly folder: string | null;
  readonly reason: BackupOmissionReason;
  readonly lines?: readonly number[];
  /** True when more matched lines existed than were retained in `lines`. */
  readonly linesTruncated?: true;
  readonly unrecordable?: true;
}

export type BackupExclusionReason =
  | 'managed-file'
  | 'auth-path'
  | 'credential-key'
  | 'login-session'
  | 'cache'
  | 'raw-log'
  | 'temporary'
  | 'backup-internal';

/** Known scope exclusions are reported separately from omissions. */
export interface BackupExclusion {
  readonly path: string;
  readonly reason: BackupExclusionReason;
  readonly kind: 'file' | 'directory';
  readonly masked?: true;
}

export interface BackupManifestSource {
  readonly kind: BackupSourceKind;
}

/** Machine-private metadata. Never part of a portable export. */
export interface BackupLocalMetadata {
  readonly rootPath?: string;
  readonly machineId?: string;
}

export interface BackupFileEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface BackupManifest {
  readonly schemaVersion: 1;
  readonly backupId: string;
  readonly category: BackupCategory;
  readonly createdAt: string;
  readonly reason: string;
  readonly source: BackupManifestSource;
  readonly bytes: number;
  readonly files: readonly BackupFileEntry[];
  readonly missingOptional: readonly string[];
  readonly exporterVersion: string;
  readonly consistency: BackupConsistency;
  /** Local bot identity for scoped bot packs (optional for legacy snapshots). */
  readonly botId?: string;
  /** Validated home segment of the bot for removed-bot restore previews. */
  readonly botName?: string;
  /** Structured omissions stored with the pack; no secret values are kept. */
  readonly omissions: readonly BackupOmission[];
  /** True when more omission detail existed than could be recorded; pack stays partial. */
  readonly omissionsTruncated?: true;
  readonly local?: BackupLocalMetadata;
}

// ---------------------------------------------------------------------------
// Portable relative paths
// ---------------------------------------------------------------------------

export type PortablePathReason =
  | 'invalid-input'
  | 'empty-path'
  | 'too-long'
  | 'not-relative'
  | 'backslash'
  | 'drive-letter'
  | 'traversal'
  | 'empty-segment'
  | 'control-character'
  | 'invalid-character'
  | 'trailing-dot-space'
  | 'reserved-name'
  | 'short-name'
  | 'ads-stream'
  | 'not-nfc';

export type PortablePathResult =
  | { ok: true; path: string }
  | { ok: false; reason: PortablePathReason; message: string };

function portablePathFailure(reason: PortablePathReason, message: string): PortablePathResult {
  return { ok: false, reason, message };
}

/**
 * Validates one normalized portable relative path (POSIX separators). Absolute
 * paths, drives, traversal, empty/dot segments, ADS, Windows aliases and
 * non-NFC spellings are rejected.
 */
export function validatePortableRelativePath(input: unknown): PortablePathResult {
  if (typeof input !== 'string') return portablePathFailure('invalid-input', 'path must be a string');
  if (!input) return portablePathFailure('empty-path', 'path is empty');
  if (input !== input.trim()) return portablePathFailure('not-relative', 'leading/trailing whitespace is not allowed');
  if (input.length > MAX_PORTABLE_PATH_LENGTH) return portablePathFailure('too-long', 'path is too long');
  if (CONTROL_CHAR_PATTERN.test(input)) return portablePathFailure('control-character', 'path contains control characters');
  if (input.includes('\\')) return portablePathFailure('backslash', 'paths use forward slashes');
  if (input.startsWith('/')) return portablePathFailure('not-relative', 'path must be relative');
  if (/^[A-Za-z]:/.test(input)) return portablePathFailure('drive-letter', 'drive letter is not allowed');
  if (input !== input.normalize('NFC')) return portablePathFailure('not-nfc', 'path must be NFC-normalized');
  const segments = input.split('/');
  if (segments.some((segment) => segment === '')) return portablePathFailure('empty-segment', 'empty path segments are not allowed');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return portablePathFailure('traversal', 'relative traversal is not allowed');
    if (segment.length > MAX_PORTABLE_SEGMENT_LENGTH) return portablePathFailure('too-long', 'path segment is too long');
    if (segment.includes(':')) return portablePathFailure('ads-stream', 'alternate data streams are not allowed');
    if (WINDOWS_INVALID_CHARS.test(segment)) return portablePathFailure('invalid-character', 'path segment contains invalid characters');
    if (/[. ]$/.test(segment)) return portablePathFailure('trailing-dot-space', 'trailing dot or space is not allowed');
    if (WINDOWS_RESERVED_NAME.test(segment)) return portablePathFailure('reserved-name', 'reserved device names are not allowed');
    if (WINDOWS_SHORT_NAME.test(segment)) return portablePathFailure('short-name', '8.3 short names are not allowed');
  }
  return { ok: true, path: input };
}

/**
 * Case/Unicode insensitive key used only to detect aliases. NFKC folds
 * compatibility spellings; the raw path is still required to be NFC.
 */
export function portablePathAliasKey(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

/**
 * True when one path is also an ancestor directory of another path. Such a
 * pair cannot exist on disk (a file and a directory at the same path), so it
 * is rejected during pure validation instead of failing mid-write.
 */
export function hasPathPrefixCollision(paths: readonly string[]): boolean {
  const aliases = new Set(paths.map((value) => portablePathAliasKey(value)));
  for (const value of paths) {
    let ancestor = portablePathAliasKey(value);
    let separator = ancestor.lastIndexOf('/');
    while (separator > 0) {
      ancestor = ancestor.slice(0, separator);
      if (aliases.has(ancestor)) return true;
      separator = ancestor.lastIndexOf('/');
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Manifest parsing / canonical hashing
// ---------------------------------------------------------------------------

export type ManifestFailureReason =
  | 'not-object'
  | 'unknown-field'
  | 'missing-field'
  | 'schema-version'
  | 'backup-id'
  | 'category'
  | 'created-at'
  | 'reason'
  | 'source'
  | 'bytes'
  | 'files'
  | 'file-path'
  | 'file-bytes'
  | 'file-hash'
  | 'duplicate-path'
  | 'path-prefix'
  | 'missing-optional'
  | 'exporter-version'
  | 'consistency'
  | 'bot-id'
  | 'bot-name'
  | 'omissions'
  | 'too-many-omissions'
  | 'local'
  | 'total-bytes'
  | 'too-many-files';

export type ManifestResult =
  | { ok: true; manifest: BackupManifest }
  | { ok: false; reason: ManifestFailureReason; message: string };

function manifestFailure(reason: ManifestFailureReason, message: string): ManifestResult {
  return { ok: false, reason, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const MANIFEST_ROOT_FIELDS = new Set([
  'schemaVersion',
  'backupId',
  'category',
  'createdAt',
  'reason',
  'source',
  'bytes',
  'files',
  'missingOptional',
  'exporterVersion',
  'consistency',
  'botId',
  'botName',
  'omissions',
  'omissionsTruncated',
  'local',
]);

const MANIFEST_FILE_FIELDS = new Set(['path', 'bytes', 'sha256']);
const MANIFEST_SOURCE_FIELDS = new Set(['kind']);
const MANIFEST_LOCAL_FIELDS = new Set(['rootPath', 'machineId']);
const OMISSION_FIELDS = new Set(['path', 'folder', 'reason', 'lines', 'linesTruncated', 'unrecordable']);
const SOURCE_KINDS: readonly BackupSourceKind[] = ['local', 'imported', 'mixed'];
const CONSISTENCY_VALUES: readonly BackupConsistency[] = ['stable', 'partial'];
const OMISSION_REASON_SET = new Set<string>(BACKUP_OMISSION_REASONS);

export function isValidBackupBotId(value: unknown): value is string {
  return typeof value === 'string' && BOT_ID_PATTERN.test(value);
}

/** A bot home segment: one NFC portable path segment, not a dotfile. */
export function isValidBackupBotName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const parsed = validatePortableRelativePath(value);
  if (!parsed.ok) return false;
  return !parsed.path.includes('/') && !parsed.path.startsWith('.');
}

function parseOmissionEntry(raw: unknown): BackupOmission | { invalid: string } {
  if (!isPlainObject(raw)) return { invalid: 'omission entry is invalid' };
  for (const key of Object.keys(raw)) {
    if (!OMISSION_FIELDS.has(key)) return { invalid: 'omission entry contains an unsupported field' };
  }
  if (typeof raw.reason !== 'string' || !OMISSION_REASON_SET.has(raw.reason)) {
    return { invalid: 'omission reason is invalid' };
  }
  let omissionPath: string | null = null;
  if (raw.path !== null && raw.path !== undefined) {
    const parsedPath = validatePortableRelativePath(raw.path);
    if (!parsedPath.ok) return { invalid: 'omission path is invalid' };
    omissionPath = parsedPath.path;
  }
  if (raw.path === undefined) return { invalid: 'omission path is required' };
  let folder: string | null = null;
  if (raw.folder !== null && raw.folder !== undefined) {
    if (raw.folder === '') {
      folder = '';
    } else {
      const parsedFolder = validatePortableRelativePath(raw.folder);
      if (!parsedFolder.ok) return { invalid: 'omission folder is invalid' };
      folder = parsedFolder.path;
    }
  }
  const unrecordableRaw = raw.unrecordable;
  if (unrecordableRaw !== undefined && unrecordableRaw !== true) {
    return { invalid: 'omission unrecordable flag is invalid' };
  }
  if (omissionPath === null && unrecordableRaw !== true) {
    return { invalid: 'an unrecordable omission must set unrecordable' };
  }
  if (omissionPath !== null && unrecordableRaw === true) {
    return { invalid: 'a recorded omission path cannot be unrecordable' };
  }
  let lines: readonly number[] | undefined;
  if (raw.lines !== undefined) {
    if (raw.reason !== 'unapproved-secret') return { invalid: 'omission lines are only valid for secret omissions' };
    if (!Array.isArray(raw.lines) || raw.lines.length === 0 || raw.lines.length > MAX_MISSING_OPTIONAL) {
      return { invalid: 'omission lines are invalid' };
    }
    const unique = new Set<number>();
    for (const line of raw.lines) {
      if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) {
        return { invalid: 'omission line number is invalid' };
      }
      unique.add(line);
    }
    lines = Object.freeze([...unique].sort((left, right) => left - right));
  }
  const linesTruncatedRaw = raw.linesTruncated;
  if (linesTruncatedRaw !== undefined) {
    if (raw.reason !== 'unapproved-secret' || linesTruncatedRaw !== true) {
      return { invalid: 'omission lines truncation flag is invalid' };
    }
  }
  const base = {
    path: omissionPath,
    folder,
    reason: raw.reason as BackupOmissionReason,
    ...(lines ? { lines } : {}),
    ...(linesTruncatedRaw === true ? { linesTruncated: true as const } : {}),
    ...(unrecordableRaw === true ? { unrecordable: true as const } : {}),
  };
  return Object.freeze(base);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function validateLocalMetadata(raw: unknown): BackupLocalMetadata | null | 'invalid' {
  if (raw === undefined) return null;
  if (!isPlainObject(raw)) return 'invalid';
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_LOCAL_FIELDS.has(key)) return 'invalid';
  }
  const local: { rootPath?: string; machineId?: string } = {};
  if (raw.rootPath !== undefined) {
    if (typeof raw.rootPath !== 'string') return 'invalid';
    const spelling = inspectLocalPathSpelling(raw.rootPath);
    if (!spelling.ok) return 'invalid';
    local.rootPath = raw.rootPath;
  }
  if (raw.machineId !== undefined) {
    if (typeof raw.machineId !== 'string' || !raw.machineId.trim() || raw.machineId.length > 200) return 'invalid';
    if (CONTROL_CHAR_PATTERN.test(raw.machineId)) return 'invalid';
    local.machineId = raw.machineId;
  }
  return Object.keys(local).length === 0 ? null : local;
}

/**
 * Strict schema-1 manifest parser. Unknown fields (including unknown `local`
 * keys) fail closed. `bytes` must equal the exact sum of file bytes and
 * `consistency` must agree with `missingOptional`.
 */
export function parseBackupManifest(raw: unknown): ManifestResult {
  if (!isPlainObject(raw)) return manifestFailure('not-object', 'manifest must be an object');
  for (const key of Object.keys(raw)) {
    if (!MANIFEST_ROOT_FIELDS.has(key)) return manifestFailure('unknown-field', 'manifest contains an unsupported field');
  }
  if (raw.schemaVersion !== BACKUP_MANIFEST_SCHEMA_VERSION) {
    return manifestFailure('schema-version', 'unsupported manifest schema version');
  }
  const backupId = raw.backupId;
  if (typeof backupId !== 'string' || !BACKUP_ID_PATTERN.test(backupId)) {
    return manifestFailure('backup-id', 'backup id is invalid');
  }
  const category = raw.category;
  if (typeof category !== 'string' || !(BACKUP_CATEGORIES as readonly string[]).includes(category)) {
    return manifestFailure('category', 'backup category is invalid');
  }
  if (!isValidIsoUtc(raw.createdAt)) return manifestFailure('created-at', 'createdAt must be canonical ISO UTC');
  const reason = raw.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > MAX_REASON_LENGTH || CONTROL_CHAR_PATTERN.test(reason)) {
    return manifestFailure('reason', 'reason is invalid');
  }
  const source = raw.source;
  if (!isPlainObject(source)) return manifestFailure('source', 'source is invalid');
  for (const key of Object.keys(source)) {
    if (!MANIFEST_SOURCE_FIELDS.has(key)) return manifestFailure('source', 'source contains an unsupported field');
  }
  if (typeof source.kind !== 'string' || !(SOURCE_KINDS as readonly string[]).includes(source.kind)) {
    return manifestFailure('source', 'source kind is invalid');
  }
  let botId: string | undefined;
  if (raw.botId !== undefined) {
    if (!isValidBackupBotId(raw.botId)) return manifestFailure('bot-id', 'bot id is invalid');
    botId = raw.botId;
  }
  let botName: string | undefined;
  if (raw.botName !== undefined) {
    if (!isValidBackupBotName(raw.botName)) return manifestFailure('bot-name', 'bot name is invalid');
    botName = raw.botName;
  }
  if (!isSafeNonNegativeInteger(raw.bytes)) return manifestFailure('bytes', 'bytes must be a non-negative safe integer');
  if (!Array.isArray(raw.files)) return manifestFailure('files', 'files must be an array');
  if (raw.files.length > MAX_FILES) return manifestFailure('too-many-files', 'too many files');
  const files: BackupFileEntry[] = [];
  const seenAliases = new Map<string, string>();
  let total = 0;
  for (const entry of raw.files) {
    if (!isPlainObject(entry)) return manifestFailure('files', 'file entry is invalid');
    for (const key of Object.keys(entry)) {
      if (!MANIFEST_FILE_FIELDS.has(key)) return manifestFailure('unknown-field', 'file entry contains an unsupported field');
    }
    const parsedPath = validatePortableRelativePath(entry.path);
    if (!parsedPath.ok) return manifestFailure('file-path', 'file path is invalid');
    const aliasKey = portablePathAliasKey(parsedPath.path);
    if (seenAliases.has(aliasKey)) return manifestFailure('duplicate-path', 'duplicate/case/Unicode file path alias');
    seenAliases.set(aliasKey, parsedPath.path);
    if (!isSafeNonNegativeInteger(entry.bytes)) return manifestFailure('file-bytes', 'file size is invalid');
    if (typeof entry.sha256 !== 'string' || !HASH_PATTERN.test(entry.sha256)) {
      return manifestFailure('file-hash', 'file hash is invalid');
    }
    total += entry.bytes;
    if (!Number.isSafeInteger(total)) return manifestFailure('total-bytes', 'total size overflowed');
    if (total > MAX_TOTAL_BYTES) return manifestFailure('total-bytes', 'manifest payload exceeds the total size limit');
    files.push({ path: parsedPath.path, bytes: entry.bytes, sha256: entry.sha256 });
  }
  if (hasPathPrefixCollision(files.map((file) => file.path))) {
    return manifestFailure('path-prefix', 'a file path is also an ancestor directory of another file');
  }
  const preliminaryOmissions = Array.isArray(raw.omissions) ? raw.omissions.length : 0;
  const preliminaryMissing = Array.isArray(raw.missingOptional) ? raw.missingOptional.length : 0;
  const rawOmissionsTruncated = raw.omissionsTruncated;
  if (rawOmissionsTruncated !== undefined && rawOmissionsTruncated !== true) {
    return manifestFailure('omissions', 'omissionsTruncated flag is invalid');
  }
  if (files.length === 0 && preliminaryOmissions === 0 && preliminaryMissing === 0 && rawOmissionsTruncated !== true) {
    return manifestFailure('files', 'files must be a non-empty array');
  }
  if (total !== raw.bytes) return manifestFailure('bytes', 'manifest bytes do not match the file inventory');
  if (!Array.isArray(raw.missingOptional)) return manifestFailure('missing-optional', 'missingOptional must be an array');
  if (raw.missingOptional.length > MAX_MISSING_OPTIONAL) return manifestFailure('missing-optional', 'too many missing optional entries');
  const missingAliases = new Set<string>();
  const missingOptional: string[] = [];
  for (const entry of raw.missingOptional) {
    const parsedPath = validatePortableRelativePath(entry);
    if (!parsedPath.ok) return manifestFailure('missing-optional', 'missing optional path is invalid');
    const aliasKey = portablePathAliasKey(parsedPath.path);
    if (missingAliases.has(aliasKey)) return manifestFailure('missing-optional', 'duplicate missing optional path');
    if (seenAliases.has(aliasKey)) return manifestFailure('missing-optional', 'missing optional path is also present');
    missingAliases.add(aliasKey);
    missingOptional.push(parsedPath.path);
  }
  const omissions: BackupOmission[] = [];
  if (raw.omissions !== undefined) {
    if (!Array.isArray(raw.omissions)) return manifestFailure('omissions', 'omissions must be an array');
    if (raw.omissions.length > MAX_MISSING_OPTIONAL) return manifestFailure('too-many-omissions', 'too many omission entries');
    const omissionAliases = new Set<string>();
    for (const rawOmission of raw.omissions) {
      const parsedOmission = parseOmissionEntry(rawOmission);
      if ('invalid' in parsedOmission) return manifestFailure('omissions', parsedOmission.invalid);
      if (parsedOmission.path !== null) {
        const aliasKey = portablePathAliasKey(parsedOmission.path);
        if (omissionAliases.has(aliasKey) || seenAliases.has(aliasKey) || missingAliases.has(aliasKey)) {
          return manifestFailure('omissions', 'omission path duplicates another manifest path');
        }
        omissionAliases.add(aliasKey);
      }
      omissions.push(parsedOmission);
    }
  }
  if (hasPathPrefixCollision([
    ...files.map((file) => file.path),
    ...missingOptional,
    ...omissions.flatMap((entry) => (entry.path === null ? [] : [entry.path])),
  ])) {
    return manifestFailure('path-prefix', 'a path is also an ancestor directory of another path');
  }
  if (files.length === 0 && missingOptional.length === 0 && omissions.length === 0 && rawOmissionsTruncated !== true) {
    return manifestFailure('files', 'files must be a non-empty array');
  }
  if (typeof raw.exporterVersion !== 'string' || !EXPORTER_PATTERN.test(raw.exporterVersion)) {
    return manifestFailure('exporter-version', 'exporter version is invalid');
  }
  if (typeof raw.consistency !== 'string' || !(CONSISTENCY_VALUES as readonly string[]).includes(raw.consistency)) {
    return manifestFailure('consistency', 'consistency is invalid');
  }
  const expectedConsistency: BackupConsistency = missingOptional.length > 0 || omissions.length > 0 || rawOmissionsTruncated === true
    ? 'partial'
    : 'stable';
  if (raw.consistency !== expectedConsistency) return manifestFailure('consistency', 'consistency does not match omissions or missingOptional');
  const local = validateLocalMetadata(raw.local);
  if (local === 'invalid') return manifestFailure('local', 'local metadata is invalid');

  const manifest: BackupManifest = {
    schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
    backupId,
    category: category as BackupCategory,
    createdAt: raw.createdAt,
    reason,
    source: { kind: source.kind as BackupSourceKind },
    bytes: raw.bytes,
    files,
    missingOptional,
    exporterVersion: raw.exporterVersion,
    consistency: expectedConsistency,
    ...(botId !== undefined ? { botId } : {}),
    ...(botName !== undefined ? { botName } : {}),
    omissions: Object.freeze(omissions),
    ...(rawOmissionsTruncated === true ? { omissionsTruncated: true as const } : {}),
    ...(local ? { local } : {}),
  };
  return { ok: true, manifest: freezeManifest(manifest) };
}

function freezeManifest(manifest: BackupManifest): BackupManifest {
  for (const file of manifest.files) Object.freeze(file);
  Object.freeze(manifest.files);
  Object.freeze(manifest.missingOptional);
  for (const omission of manifest.omissions) {
    if (omission.lines) Object.freeze(omission.lines);
    Object.freeze(omission);
  }
  Object.freeze(manifest.omissions);
  Object.freeze(manifest.source);
  if (manifest.local) Object.freeze(manifest.local);
  return Object.freeze(manifest);
}

function comparePortablePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Fixed-order canonical object. `files` and `missingOptional` are sorted so two
 * manifests with the same content always produce the same bytes/hash.
 */
function canonicalManifestObject(manifest: BackupManifest): Record<string, unknown> {
  const files = [...manifest.files]
    .sort((left, right) => comparePortablePaths(left.path, right.path))
    .map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 }));
  const missingOptional = [...manifest.missingOptional].sort(comparePortablePaths);
  const canonical: Record<string, unknown> = {
    schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
    backupId: manifest.backupId,
    category: manifest.category,
    createdAt: manifest.createdAt,
    reason: manifest.reason,
    source: { kind: manifest.source.kind },
    bytes: manifest.bytes,
    files,
    missingOptional,
    exporterVersion: manifest.exporterVersion,
    consistency: manifest.consistency,
  };
  if (manifest.botId !== undefined) canonical.botId = manifest.botId;
  if (manifest.botName !== undefined) canonical.botName = manifest.botName;
  if (manifest.omissions.length > 0) {
    canonical.omissions = [...manifest.omissions]
      .sort((left, right) => {
        const leftKey = `${left.path ?? ''}\u0000${left.folder ?? ''}\u0000${left.reason}\u0000${(left.lines ?? []).join(',')}`;
        const rightKey = `${right.path ?? ''}\u0000${right.folder ?? ''}\u0000${right.reason}\u0000${(right.lines ?? []).join(',')}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      })
      .map((omission) => ({
        path: omission.path,
        folder: omission.folder,
        reason: omission.reason,
        ...(omission.lines ? { lines: [...omission.lines].sort((left, right) => left - right) } : {}),
        ...(omission.linesTruncated ? { linesTruncated: true } : {}),
        ...(omission.unrecordable ? { unrecordable: true } : {}),
      }));
  }
  if (manifest.omissionsTruncated === true) canonical.omissionsTruncated = true;
  if (manifest.local) {
    const local: Record<string, string> = {};
    if (manifest.local.rootPath !== undefined) local.rootPath = manifest.local.rootPath;
    if (manifest.local.machineId !== undefined) local.machineId = manifest.local.machineId;
    if (Object.keys(local).length > 0) canonical.local = local;
  }
  return canonical;
}

/** Canonical UTF-8 JSON bytes of a manifest, with no trailing newline. */
export function canonicalManifestJson(manifest: BackupManifest): string {
  return JSON.stringify(canonicalManifestObject(manifest));
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function manifestSha256(manifest: BackupManifest): string {
  return sha256Hex(canonicalManifestJson(manifest));
}

/**
 * Portable projection: drops machine-private `local` metadata. Callers that
 * write a portable file must re-hash it; the returned object has no hash.
 */
export function projectPortableManifest(manifest: BackupManifest): BackupManifest {
  const { local: _local, ...portable } = manifest;
  return deepFreeze(portable);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Payload inventory verification
// ---------------------------------------------------------------------------

export type InventoryFailureReason =
  | 'missing-file'
  | 'unexpected-file'
  | 'size-mismatch'
  | 'hash-mismatch'
  | 'duplicate-path'
  | 'path-prefix'
  | 'invalid-path';

export interface ActualPayloadFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export type InventoryResult = { ok: true } | { ok: false; reason: InventoryFailureReason; message: string };

/**
 * Validates that `actual` is exactly the manifest inventory: no missing files,
 * no extra files, no size/hash drift, and no duplicate/case/Unicode aliases.
 */
export function verifyPayloadInventory(
  files: readonly BackupFileEntry[],
  actual: readonly ActualPayloadFile[],
): InventoryResult {
  if (hasPathPrefixCollision(files.map((file) => file.path)) || hasPathPrefixCollision(actual.map((file) => file.path))) {
    return { ok: false, reason: 'path-prefix', message: 'a file path is also an ancestor directory of another path' };
  }
  const expected = new Map<string, BackupFileEntry>();
  for (const file of files) {
    const parsed = validatePortableRelativePath(file.path);
    if (!parsed.ok) return { ok: false, reason: 'invalid-path', message: 'manifest path is invalid' };
    const key = portablePathAliasKey(parsed.path);
    if (expected.has(key)) return { ok: false, reason: 'duplicate-path', message: 'manifest contains a duplicate path alias' };
    expected.set(key, file);
  }
  const seen = new Set<string>();
  for (const file of actual) {
    const parsed = validatePortableRelativePath(file.path);
    if (!parsed.ok) return { ok: false, reason: 'invalid-path', message: 'payload path is invalid' };
    const key = portablePathAliasKey(parsed.path);
    if (seen.has(key)) return { ok: false, reason: 'duplicate-path', message: 'payload contains a duplicate path alias' };
    seen.add(key);
    const match = expected.get(key);
    if (!match) return { ok: false, reason: 'unexpected-file', message: 'payload contains an unexpected file' };
    // Raw spelling must match exactly, not only the alias key.
    if (match.path !== parsed.path) return { ok: false, reason: 'invalid-path', message: 'payload path spelling differs from manifest' };
    if (file.bytes !== match.bytes) return { ok: false, reason: 'size-mismatch', message: 'payload size differs from manifest' };
    if (file.sha256 !== match.sha256) return { ok: false, reason: 'hash-mismatch', message: 'payload hash differs from manifest' };
  }
  if (seen.size !== expected.size) return { ok: false, reason: 'missing-file', message: 'payload is missing a manifest file' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Allowlisted content filter / serializer
// ---------------------------------------------------------------------------

export type SnapshotFileKind = 'markdown' | 'text' | 'settings-json';

export interface SnapshotFileInput {
  readonly kind: SnapshotFileKind;
  readonly path: string;
  readonly content: string | Buffer;
}

export interface SerializedSnapshotFile {
  readonly kind: SnapshotFileKind;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Exact bytes written to the payload. */
  readonly buffer: Buffer;
}

export type SnapshotFilterReason =
  | 'invalid-input'
  | 'unsupported-kind'
  | 'invalid-path'
  | 'forbidden-path'
  | 'path-prefix'
  | 'invalid-content'
  | 'unscannable-content'
  | 'detected-secret'
  | 'json-invalid'
  | 'settings-not-allowed'
  | 'too-large'
  | 'too-many-files'
  | 'duplicate-path';

export type SnapshotFilterResult =
  | { ok: true; files: readonly SerializedSnapshotFile[]; bytes: number }
  | { ok: false; reason: SnapshotFilterReason; message: string };

const SNAPSHOT_KINDS: readonly SnapshotFileKind[] = ['markdown', 'text', 'settings-json'];
const KIND_EXTENSIONS: Record<SnapshotFileKind, readonly string[]> = {
  markdown: ['.md', '.markdown'],
  text: ['.txt'],
  'settings-json': ['.json'],
};

const FORBIDDEN_SEGMENT = /(?:^|[._-])(auth|auths|session|sessions|pairing|password|passwords|passwd|credential|credentials|secret|secrets|token|tokens|device|devices|audit|cookie|cookies|apikey|api_key|private_key)(?:[._-]|$)/i;
const FORBIDDEN_BASENAME = /^(?:sessions|devices|pending-pairing|security-audit|credentials|auth|secrets|tokens|passwords|settings\.local|local\.settings)(?:\.[A-Za-z0-9]+)*$/i;
const FORBIDDEN_EXTENSIONS = new Set([
  '.pem', '.key', '.pfx', '.p12', '.kdbx', '.env', '.log', '.bak', '.db', '.sqlite',
  '.sqlite3', '.zip', '.tar', '.gz', '.7z', '.rar', '.exe', '.dll', '.bin',
]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/,
  /\b(?:api[_-]?key|secret|token|password|passwd|client[_-]?secret)\b\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{8,}/i,
];

function filterFailure(reason: SnapshotFilterReason, message: string): SnapshotFilterResult {
  return { ok: false, reason, message };
}

function pathExtension(name: string): string {
  const index = name.lastIndexOf('.');
  return index <= 0 ? '' : name.slice(index).toLowerCase();
}

function isForbiddenPath(portablePath: string): boolean {
  const segments = portablePath.split('/');
  for (const segment of segments) {
    if (segment.startsWith('.')) return true; // arbitrary dotfiles are never allowlisted
    if (FORBIDDEN_BASENAME.test(segment)) return true;
    if (FORBIDDEN_SEGMENT.test(segment)) return true;
    if (FORBIDDEN_EXTENSIONS.has(pathExtension(segment))) return true;
  }
  return false;
}

function decodeUtf8(buffer: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return text;
  } catch {
    return null;
  }
}

function decodeUtf8Exact(buffer: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return null;
  }
}

function hasUnsafeControlCharacters(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function detectSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

type SettingsValidation =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string };

const NOTIFICATION_KEYS = new Set(['backupFailure', 'quotaStop', 'updateAvailable', 'conflicts', 'needsYou', 'all']);
const BACKUP_SETTING_KEYS = new Set([
  'enabled', 'time', 'cadenceDays', 'dailyKeepDays', 'weeklyCheckpoints',
  'updateCheckpoints', 'preChangeKeepDays', 'preDeleteKeepDays', 'migrationKeepDays',
]);

function validateIntegerInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/**
 * Rejects duplicate object keys before `JSON.parse` silently keeps the last
 * value. This is a conservative scanner, not a full parser: it only tracks
 * string/escape state and object nesting well enough to identify key strings.
 */
function hasDuplicateJsonKeys(text: string): boolean {
  type Context = { type: 'object' | 'array'; keys?: Set<string>; expectKey?: boolean };
  const stack: Context[] = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
        const top = stack[stack.length - 1];
        if (top && top.type === 'object' && top.expectKey) {
          const token = text.slice(stringStart, index + 1);
          let key: string;
          try {
            const parsedKey: unknown = JSON.parse(token);
            if (typeof parsedKey !== 'string') return true;
            key = parsedKey;
          } catch {
            return true;
          }
          if (!top.keys) continue;
          if (top.keys.has(key)) return true;
          top.keys.add(key);
          top.expectKey = false;
        }
      }
      continue;
    }
    if (character === '"') {
      inString = true;
      stringStart = index;
    } else if (character === '{') {
      stack.push({ type: 'object', keys: new Set<string>(), expectKey: true });
    } else if (character === '[') {
      stack.push({ type: 'array' });
    } else if (character === '}' || character === ']') {
      stack.pop();
    } else if (character === ',') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'object') top.expectKey = true;
    }
  }
  return false;
}

/**
 * Only the explicitly supported portable settings subset is accepted. Unknown
 * keys/values fail closed rather than being silently dropped.
 */
function validateSettingsDocument(value: unknown): SettingsValidation {
  if (!isPlainObject(value)) return { ok: false, message: 'settings must be an object' };
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const setting = value[key];
    if (key === 'language') {
      if (setting !== 'en' && setting !== 'th') return { ok: false, message: 'language is not supported' };
      result.language = setting;
    } else if (key === 'theme') {
      if (setting !== 'system' && setting !== 'light' && setting !== 'dark') return { ok: false, message: 'theme is not supported' };
      result.theme = setting;
    } else if (key === 'notifications') {
      if (!isPlainObject(setting)) return { ok: false, message: 'notifications must be an object' };
      const notifications: Record<string, boolean> = {};
      for (const notificationKey of Object.keys(setting)) {
        if (!NOTIFICATION_KEYS.has(notificationKey)) return { ok: false, message: 'notification setting is not supported' };
        if (typeof setting[notificationKey] !== 'boolean') return { ok: false, message: 'notification setting must be a boolean' };
        notifications[notificationKey] = setting[notificationKey] as boolean;
      }
      result.notifications = notifications;
    } else if (key === 'backup') {
      if (!isPlainObject(setting)) return { ok: false, message: 'backup settings must be an object' };
      const backup: Record<string, unknown> = {};
      for (const backupKey of Object.keys(setting)) {
        if (!BACKUP_SETTING_KEYS.has(backupKey)) return { ok: false, message: 'backup setting is not supported' };
        const backupValue = setting[backupKey];
        if (backupKey === 'enabled') {
          if (typeof backupValue !== 'boolean') return { ok: false, message: 'backup enabled must be a boolean' };
        } else if (backupKey === 'time') {
          if (typeof backupValue !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(backupValue)) {
            return { ok: false, message: 'backup time is invalid' };
          }
        } else {
          const ranges: Record<string, [number, number]> = {
            cadenceDays: [1, 30],
            dailyKeepDays: [1, 365],
            weeklyCheckpoints: [0, 52],
            updateCheckpoints: [1, 20],
            preChangeKeepDays: [1, 365],
            preDeleteKeepDays: [1, 365],
            migrationKeepDays: [1, 365],
          };
          const range = ranges[backupKey];
          if (!range || !validateIntegerInRange(backupValue, range[0], range[1])) {
            return { ok: false, message: 'backup range is invalid' };
          }
        }
        backup[backupKey] = backupValue;
      }
      result.backup = backup;
    } else {
      return { ok: false, message: 'setting is not supported' };
    }
  }
  return { ok: true, value: result };
}

/**
 * Applies the snapshot allowlist: strict kinds, normalized relative paths,
 * forbidden credential/auth/pairing/dotfile names, valid UTF-8, no control
 * bytes, parsed settings allowlist and a secret scan. Nothing is written here.
 */
export function serializeSnapshotFiles(inputs: readonly SnapshotFileInput[]): SnapshotFilterResult {
  if (!Array.isArray(inputs) || inputs.length === 0) return filterFailure('invalid-input', 'at least one snapshot file is required');
  if (inputs.length > MAX_FILES) return filterFailure('too-many-files', 'too many snapshot files');
  const seen = new Map<string, string>();
  const files: SerializedSnapshotFile[] = [];
  let total = 0;

  for (const input of inputs) {
    if (!isPlainObject(input)) return filterFailure('invalid-input', 'snapshot file input is invalid');
    const kind = input.kind;
    if (typeof kind !== 'string' || !(SNAPSHOT_KINDS as readonly string[]).includes(kind)) {
      return filterFailure('unsupported-kind', 'snapshot file kind is not supported');
    }
    const parsedPath = validatePortableRelativePath(input.path);
    if (!parsedPath.ok) return filterFailure('invalid-path', 'snapshot file path is invalid');
    const portablePath = parsedPath.path;
    const aliasKey = portablePathAliasKey(portablePath);
    if (seen.has(aliasKey)) return filterFailure('duplicate-path', 'duplicate/case/Unicode snapshot path alias');
    seen.set(aliasKey, portablePath);
    if (isForbiddenPath(portablePath)) return filterFailure('forbidden-path', 'snapshot path is not allowlisted');
    const extensions = KIND_EXTENSIONS[kind as SnapshotFileKind];
    if (!extensions.includes(pathExtension(portablePath))) {
      return filterFailure('forbidden-path', 'snapshot file extension does not match its kind');
    }

    let buffer: Buffer;
    if (typeof input.content === 'string') {
      buffer = Buffer.from(input.content, 'utf8');
    } else if (Buffer.isBuffer(input.content)) {
      buffer = Buffer.from(input.content);
    } else {
      return filterFailure('invalid-content', 'snapshot content must be a string or Buffer');
    }
    if (buffer.length > MAX_FILE_BYTES) return filterFailure('too-large', 'snapshot file is too large');

    const text = decodeUtf8(buffer);
    if (text === null) return filterFailure('unscannable-content', 'snapshot content is not valid UTF-8');
    if (hasUnsafeControlCharacters(text)) return filterFailure('unscannable-content', 'snapshot content contains control characters');

    if (kind === 'settings-json') {
      if (hasDuplicateJsonKeys(text)) return filterFailure('json-invalid', 'settings document contains duplicate keys');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return filterFailure('json-invalid', 'settings document is not valid JSON');
      }
      const validated = validateSettingsDocument(parsed);
      if (!validated.ok) return filterFailure('settings-not-allowed', validated.message);
      buffer = Buffer.from(`${stableStringify(validated.value)}\n`, 'utf8');
      if (buffer.length > MAX_FILE_BYTES) return filterFailure('too-large', 'serialized settings file is too large');
    }
    total += buffer.length;
    if (total > MAX_TOTAL_BYTES) return filterFailure('too-large', 'snapshot payload is too large');

    const outputText = buffer.toString('utf8');
    if (detectSecret(portablePath) || detectSecret(outputText)) {
      return filterFailure('detected-secret', 'snapshot content appears to contain secret material');
    }

    files.push({
      kind: kind as SnapshotFileKind,
      path: portablePath,
      bytes: buffer.length,
      sha256: sha256Hex(buffer),
      buffer,
    });
  }
  if (hasPathPrefixCollision(files.map((entry) => entry.path))) {
    return filterFailure('path-prefix', 'a snapshot file path is also an ancestor directory of another file');
  }
  return { ok: true, files, bytes: total };
}

// ---------------------------------------------------------------------------
// Backup root capability (unexported in-process registry)
// ---------------------------------------------------------------------------

export type BackupAclSource = 'native-dacl';

export interface BackupRootCapability {
  readonly root: string;
  readonly volumeRoot: string;
  readonly aclSource: BackupAclSource;
  readonly validatedAt: number;
}

// Only exact objects granted by `validateBackupRoot` are registered. This set
// is deliberately module private: no caller can grant a capability and a
// clone/serialized copy is not the same object, so it can never pass.
const grantedBackupRootCapabilities = new WeakSet<object>();
const CAPABILITY_FIELDS = new Set(['root', 'volumeRoot', 'aclSource', 'validatedAt']);

/**
 * True only for the exact frozen object granted in-process by
 * `validateBackupRoot`. Structural look-alikes, object literals and parsed
 * JSON copies fail because they were never registered.
 */
export function isBackupRootCapability(value: unknown): value is BackupRootCapability {
  if (!isPlainObject(value)) return false;
  if (!grantedBackupRootCapabilities.has(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== CAPABILITY_FIELDS.size || keys.some((key) => !CAPABILITY_FIELDS.has(key))) return false;
  const { root, volumeRoot, aclSource, validatedAt } = value;
  if (typeof root !== 'string' || typeof volumeRoot !== 'string') return false;
  if (aclSource !== 'native-dacl') return false;
  if (typeof validatedAt !== 'number' || !Number.isFinite(validatedAt) || validatedAt < 0) return false;
  const spelling = inspectLocalPathSpelling(root);
  if (!spelling.ok) return false;
  if (volumeRoot !== path.parse(root).root) return false;
  return true;
}

function backupRootCapabilityFailure(capability: BackupRootCapability): 'capability-expired' | 'root-changed' | null {
  if (Date.now() - capability.validatedAt > CAPABILITY_MAX_AGE_MS || capability.validatedAt > Date.now() + 1_000) return 'capability-expired';
  const rootCheck = resolveLocalRoot(capability.root, { mustExist: true, rejectLinkInAncestors: true });
  if (!rootCheck.ok || !rootCheck.isDirectory || normalizePathForCompare(rootCheck.realPath) !== normalizePathForCompare(capability.root)) return 'root-changed';
  return null;
}

export type BackupRootFailureReason =
  | 'invalid-root'
  | 'root-missing'
  | 'root-not-directory'
  | 'unsafe-root'
  | 'protected-overlap'
  | 'acl-capability-unavailable';

export type BackupRootResult =
  | { ok: true; capability: BackupRootCapability }
  | { ok: false; reason: BackupRootFailureReason; message: string };

export interface ValidateBackupRootOptions {
  readonly root: string;
  readonly protectedRoots: BackupProtectedRoots;
}

const VALIDATE_BACKUP_ROOT_FIELDS = new Set(['root', 'protectedRoots']);
const PROTECTED_ROOT_KEYS = ['botHomes', 'install', 'sharedOrSynced', 'checkout'] as const;

function isCompleteProtectedRoots(raw: unknown): raw is BackupProtectedRoots {
  if (!isPlainObject(raw)) return false;
  const keys = Object.keys(raw);
  if (keys.length !== PROTECTED_ROOT_KEYS.length) return false;
  for (const key of PROTECTED_ROOT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) return false;
    const value = raw[key];
    if (!Array.isArray(value)) return false;
    if (value.some((entry) => typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry)) return false;
  }
  if ((raw.botHomes as readonly string[]).length === 0
    || (raw.install as readonly string[]).length === 0
    || (raw.checkout as readonly string[]).length === 0) return false;
  return true;
}

/**
 * Validates the backup root through the single production boundary in
 * `oabc-backup-acl.ts`: a fixed local NTFS directory that does not overlap the
 * complete server-built protected-root set (bot homes, install, shared/synced
 * roots, checkout). The original selected path is passed unchanged so that the
 * boundary can reject non-canonical spellings; `access` is ordinary inherited
 * access with no owner-only ACL requirement. Legacy ACL-injection fields are
 * rejected rather than honoured.
 */
export async function validateBackupRoot(options: ValidateBackupRootOptions): Promise<BackupRootResult> {
  if (!options || typeof options !== 'object') {
    return { ok: false, reason: 'invalid-root', message: 'backup root options are required' };
  }
  for (const key of Object.keys(options)) {
    if (!VALIDATE_BACKUP_ROOT_FIELDS.has(key)) {
      return { ok: false, reason: 'invalid-root', message: 'unsupported backup root option' };
    }
  }
  if (!isCompleteProtectedRoots(options.protectedRoots)) {
    return { ok: false, reason: 'invalid-root', message: 'complete protected roots are required' };
  }
  const resolved = resolveLocalRoot(options.root, {
    mustExist: true,
    rejectLinkInAncestors: true,
  });
  if (!resolved.ok) {
    const reason: BackupRootFailureReason = resolved.reason === 'root-missing'
      ? 'root-missing'
      : resolved.reason === 'root-not-directory'
        ? 'root-not-directory'
        : resolved.reason === 'invalid-input' || resolved.reason === 'empty-path' || resolved.reason === 'not-absolute'
          ? 'invalid-root'
          : 'unsafe-root';
    return { ok: false, reason, message: resolved.message };
  }
  if (!resolved.isDirectory) return { ok: false, reason: 'root-not-directory', message: 'backup root must be a directory' };
  const volumeRoot = path.parse(resolved.realPath).root;
  const inspection = inspectBackupRootAcl({
    root: options.root,
    volumeRoot,
    protectedRoots: options.protectedRoots,
  });
  if (!inspection.ok) {
    return { ok: false, reason: inspection.reason, message: inspection.message };
  }
  const capability: BackupRootCapability = Object.freeze({
    root: resolved.realPath,
    volumeRoot,
    aclSource: inspection.aclSource,
    validatedAt: inspection.validatedAt,
  });
  grantedBackupRootCapabilities.add(capability);
  return { ok: true, capability };
}

// ---------------------------------------------------------------------------
// Snapshot creation
// ---------------------------------------------------------------------------

export type CreateSnapshotFailureCode =
  | 'INVALID_INPUT'
  | 'HOME_INVALID'
  | 'ROOT_CAPABILITY_REQUIRED'
  | 'UNSAFE_ROOT'
  | 'FILTER_REJECTED'
  | 'LOCKED'
  | 'LOCK_UNSAFE'
  | 'RELEASE_FAILED'
  | 'TARGET_EXISTS'
  | 'WRITE_FAILED'
  | 'VERIFY_FAILED'
  | 'PUBLISH_FAILED'
  | 'CLEANUP_FAILED';

export type CreateBackupSnapshotResult =
  | {
    ok: true;
    backupId: string;
    category: BackupCategory;
    directory: string;
    manifest: BackupManifest;
    manifestSha256: string;
    bytes: number;
    files: number;
  }
  | {
    ok: false;
    code: CreateSnapshotFailureCode;
    reason: string;
    message: string;
    stagedCleaned: boolean;
    published: boolean;
  };

export interface CreateBackupSnapshotOptions {
  readonly capability: BackupRootCapability;
  readonly category: BackupCategory;
  readonly reason: string;
  readonly files: readonly SnapshotFileInput[];
  readonly missingOptional?: readonly string[];
  readonly sourceKind?: BackupSourceKind;
  readonly local?: BackupLocalMetadata;
  readonly backupId?: string;
  readonly slug?: string;
  readonly createdAt?: string;
  readonly exporterVersion?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly omissions?: readonly BackupOmission[];
}

const CREATE_SNAPSHOT_OPTION_KEYS = new Set([
  'capability',
  'category',
  'reason',
  'files',
  'missingOptional',
  'sourceKind',
  'local',
  'backupId',
  'slug',
  'createdAt',
  'exporterVersion',
  'botId',
  'botName',
  'omissions',
]);

class SnapshotEngineError extends Error {
  readonly code: CreateSnapshotFailureCode;
  readonly reason: string;

  constructor(code: CreateSnapshotFailureCode, reason: string, message: string) {
    super(message);
    this.name = 'SnapshotEngineError';
    this.code = code;
    this.reason = reason;
  }
}

function snapshotFailure(
  code: CreateSnapshotFailureCode,
  reason: string,
  message: string,
  stagedCleaned = true,
  published = false,
): Extract<CreateBackupSnapshotResult, { ok: false }> {
  return { ok: false, code, reason, message, stagedCleaned, published };
}

function normalizePathForCompare(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function utcStamp(createdAt: string): string {
  return createdAt.replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function writeFileDurable(filePath: string, data: Buffer): Promise<void> {
  const handle = await fsp.open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function assertGuarded(root: string, target: string): void {
  const checked = checkContainedPath(target, { approvedRoots: [root], allowMissingLeaf: true });
  if (!checked.ok) throw new SnapshotEngineError('UNSAFE_ROOT', checked.reason, 'path failed the local path guard');
}

/** Creates every missing directory below `root` after per-level path validation. */
async function ensureDirectories(root: string, relativeDirectory: string): Promise<void> {
  if (!relativeDirectory) return;
  let current = root;
  for (const segment of relativeDirectory.split('/')) {
    current = path.join(current, segment);
    const checked = checkContainedPath(current, { approvedRoots: [root], allowMissingLeaf: true });
    if (!checked.ok) throw new SnapshotEngineError('UNSAFE_ROOT', checked.reason, 'path failed the local path guard');
    if (checked.exists) {
      if (!checked.isDirectory) throw new SnapshotEngineError('WRITE_FAILED', 'not-a-directory', 'path component is not a directory');
      continue;
    }
    await fsp.mkdir(current);
  }
}

interface PayloadOnDisk {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * A sealed proof object produced only by full on-disk local snapshot
 * verification (`verifySnapshotDirectory` / `verifyBackupSnapshot`). Restore
 * and retention inputs require this object instead of caller-supplied manifest
 * and payload arrays. Clones, object literals and serialized copies fail.
 */
export interface VerifiedLocalCopy {
  readonly contract: 'verified-local-copy';
  readonly root: string;
  readonly directory: string;
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly manifest: BackupManifest;
  readonly manifestSha256: string;
  readonly payload: readonly ActualPayloadFile[];
  readonly verifiedAt: number;
}

/** B2 supplies the active repository lock lease; ownership must remain true
 * before and after disk verification so the returned proof is tied to the lock window. */
export type BackupOperationLockBinding = LockLease;

const verifiedLocalCopyContracts = new WeakSet<object>();
const VERIFIED_LOCAL_COPY_FIELDS = new Set([
  'contract', 'root', 'directory', 'category', 'backupId', 'manifest', 'manifestSha256', 'payload', 'verifiedAt',
]);

export function isVerifiedLocalCopy(value: unknown): value is VerifiedLocalCopy {
  if (!isPlainObject(value)) return false;
  if (!verifiedLocalCopyContracts.has(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== VERIFIED_LOCAL_COPY_FIELDS.size || keys.some((key) => !VERIFIED_LOCAL_COPY_FIELDS.has(key))) return false;
  if (value.contract !== 'verified-local-copy') return false;
  if (typeof value.root !== 'string' || typeof value.directory !== 'string') return false;
  if (typeof value.category !== 'string' || typeof value.backupId !== 'string') return false;
  if (typeof value.manifestSha256 !== 'string' || !HASH_PATTERN.test(value.manifestSha256)) return false;
  if (typeof value.verifiedAt !== 'number' || !Number.isFinite(value.verifiedAt) || value.verifiedAt < 0) return false;
  if (!Array.isArray(value.payload)) return false;
  if (!isPlainObject(value.manifest)) return false;
  return true;
}

function sealVerifiedLocalCopy(input: {
  root: string;
  directory: string;
  manifest: BackupManifest;
  manifestSha256: string;
  payload: readonly ActualPayloadFile[];
}): VerifiedLocalCopy {
  const payload = Object.freeze(input.payload.map((entry) => Object.freeze({
    path: entry.path,
    bytes: entry.bytes,
    sha256: entry.sha256,
  })));
  const contract: VerifiedLocalCopy = Object.freeze({
    contract: 'verified-local-copy' as const,
    root: input.root,
    directory: input.directory,
    category: input.manifest.category,
    backupId: input.manifest.backupId,
    manifest: input.manifest,
    manifestSha256: input.manifestSha256,
    payload,
    verifiedAt: Date.now(),
  });
  verifiedLocalCopyContracts.add(contract);
  return contract;
}

function sameBigStatsIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs;
}

const NODE_O_NOFOLLOW = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW;

/**
 * Opens a leaf with no-follow flags where the runtime exposes them, checks the
 * opened handle's identity against the pre-open lstat before reading any byte,
 * reads only from the handle, then rechecks the handle and leaf path so a
 * replacement is refused instead of silently followed.
 */
function readRegularFileNoFollowSync(
  absolute: string,
  approvedRoot: string,
  maxBytes: number,
): { readonly buffer: Buffer; readonly stats: fs.BigIntStats } {
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(absolute, { bigint: true });
  } catch {
    throw new SnapshotEngineError('VERIFY_FAILED', 'unreadable', 'file could not be inspected');
  }
  if (before.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'file is a link');
  if (!before.isFile()) throw new SnapshotEngineError('VERIFY_FAILED', 'unexpected-entry-type', 'entry is not a regular file');
  if (before.nlink > 1n) throw new SnapshotEngineError('VERIFY_FAILED', 'hardlink', 'file is hard-linked');
  if (before.size > BigInt(maxBytes)) throw new SnapshotEngineError('VERIFY_FAILED', 'too-large', 'file exceeds the size limit');
  const guarded = checkContainedPath(absolute, { approvedRoots: [approvedRoot] });
  if (!guarded.ok) throw new SnapshotEngineError('VERIFY_FAILED', guarded.reason, 'file path failed the local path guard');
  const flags = NODE_O_NOFOLLOW !== undefined ? (fs.constants.O_RDONLY | NODE_O_NOFOLLOW) : fs.constants.O_RDONLY;
  let fd: number;
  try {
    fd = fs.openSync(absolute, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new SnapshotEngineError('VERIFY_FAILED', code === 'ELOOP' ? 'link' : 'unreadable', 'file could not be opened');
  }
  try {
    const handleBefore = fs.fstatSync(fd, { bigint: true });
    if (!handleBefore.isFile()) throw new SnapshotEngineError('VERIFY_FAILED', 'unexpected-entry-type', 'opened handle is not a regular file');
    if (handleBefore.nlink > 1n) throw new SnapshotEngineError('VERIFY_FAILED', 'hardlink', 'opened file is hard-linked');
    if (handleBefore.size > BigInt(maxBytes)) throw new SnapshotEngineError('VERIFY_FAILED', 'too-large', 'opened file exceeds the size limit');
    if (!sameBigStatsIdentity(before, handleBefore)) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'opened file identity changed before read');
    }
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(fd);
    } catch {
      throw new SnapshotEngineError('VERIFY_FAILED', 'unreadable', 'file could not be read');
    }
    if (buffer.length > maxBytes) throw new SnapshotEngineError('VERIFY_FAILED', 'too-large', 'file exceeds the size limit');
    const handleAfter = fs.fstatSync(fd, { bigint: true });
    if (!sameBigStatsIdentity(before, handleAfter) || BigInt(buffer.length) !== before.size) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'file changed during read');
    }
    let after: fs.BigIntStats;
    try {
      after = fs.lstatSync(absolute, { bigint: true });
    } catch {
      throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'file disappeared during read');
    }
    if (after.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'file was replaced by a link');
    if (!after.isFile() || !sameBigStatsIdentity(before, after)) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'file path changed during read');
    }
    return { buffer, stats: after };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // handle close best effort; the read already succeeded or threw
    }
  }
}

function inspectStableDirectorySync(directory: string): fs.BigIntStats {
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(directory, { bigint: true });
  } catch {
    throw new SnapshotEngineError('VERIFY_FAILED', 'payload-unreadable', 'directory could not be inspected');
  }
  if (before.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'directory is a link');
  if (!before.isDirectory()) throw new SnapshotEngineError('VERIFY_FAILED', 'payload-unreadable', 'directory is not a directory');
  return before;
}

function listDirectorySyncStable(directory: string, unreadableReason: string): fs.Dirent[] {
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(directory, { bigint: true });
  } catch {
    throw new SnapshotEngineError('VERIFY_FAILED', unreadableReason, 'directory could not be read');
  }
  if (before.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'directory is a link');
  if (!before.isDirectory()) throw new SnapshotEngineError('VERIFY_FAILED', unreadableReason, 'path is not a directory');
  let dir: fs.Dir;
  try {
    dir = fs.opendirSync(directory);
  } catch {
    throw new SnapshotEngineError('VERIFY_FAILED', unreadableReason, 'directory could not be opened');
  }
  try {
    const afterOpen = fs.lstatSync(directory, { bigint: true });
    if (afterOpen.isSymbolicLink() || !afterOpen.isDirectory()
      || afterOpen.dev !== before.dev || afterOpen.ino !== before.ino) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'directory changed while opening');
    }
    const entries: fs.Dirent[] = [];
    let entry: fs.Dirent | null;
    while ((entry = dir.readSync()) !== null) entries.push(entry);
    return entries;
  } finally {
    try {
      dir.closeSync();
    } catch {
      // best effort close after directory iteration
    }
  }
}

function readPayloadDirectorySync(payloadDir: string, approvedRoot: string): ActualPayloadFile[] {
  const output: ActualPayloadFile[] = [];
  const seenByDirectory = new Map<string, Set<string>>();
  let totalBytes = 0;

  function walk(directory: string, prefix: string): void {
    const directoryBefore = inspectStableDirectorySync(directory);
    const entries = listDirectorySyncStable(directory, 'payload-unreadable');
    const seen = seenByDirectory.get(directory) ?? new Set<string>();
    seenByDirectory.set(directory, seen);
    for (const entry of entries) {
      const aliasKey = entry.name.normalize('NFKC').toLowerCase();
      if (seen.has(aliasKey)) throw new SnapshotEngineError('VERIFY_FAILED', 'alias-collision', 'payload contains alias names');
      seen.add(aliasKey);
      const absolute = path.join(directory, entry.name);
      let stats: fs.BigIntStats;
      try {
        stats = fs.lstatSync(absolute, { bigint: true });
      } catch {
        throw new SnapshotEngineError('VERIFY_FAILED', 'payload-unreadable', 'payload entry could not be inspected');
      }
      if (stats.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'payload contains a link');
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (stats.isDirectory()) {
        walk(absolute, relativePath);
      } else if (stats.isFile()) {
        if (stats.nlink > 1n) throw new SnapshotEngineError('VERIFY_FAILED', 'hardlink', 'payload contains a hard-linked file');
        if (stats.size > BigInt(MAX_FILE_BYTES)) throw new SnapshotEngineError('VERIFY_FAILED', 'too-large', 'payload file exceeds the size limit');
        if (output.length >= MAX_FILES) throw new SnapshotEngineError('VERIFY_FAILED', 'too-many-files', 'payload contains too many files');
        if (BigInt(totalBytes) + stats.size > BigInt(MAX_TOTAL_BYTES)) {
          throw new SnapshotEngineError('VERIFY_FAILED', 'too-large', 'payload exceeds the total size limit');
        }
        let read: { buffer: Buffer; stats: fs.BigIntStats };
        try {
          read = readRegularFileNoFollowSync(absolute, approvedRoot, MAX_FILE_BYTES);
        } catch (error) {
          if (error instanceof SnapshotEngineError) throw error;
          throw new SnapshotEngineError('VERIFY_FAILED', 'payload-unreadable', 'payload file could not be read');
        }
        if (read.buffer.length > MAX_FILE_BYTES || totalBytes + read.buffer.length > MAX_TOTAL_BYTES) {
          throw new SnapshotEngineError('VERIFY_FAILED', 'too-large', 'payload file exceeds the size limit');
        }
        totalBytes += read.buffer.length;
        output.push({ path: relativePath, bytes: read.buffer.length, sha256: sha256Hex(read.buffer) });
      } else {
        throw new SnapshotEngineError('VERIFY_FAILED', 'unexpected-entry-type', 'payload contains a non-regular entry');
      }
    }
    const directoryAfter = inspectStableDirectorySync(directory);
    if (directoryBefore.dev !== directoryAfter.dev || directoryBefore.ino !== directoryAfter.ino) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'payload directory changed during verification');
    }
  }

  walk(payloadDir, '');
  return output;
}

/**
 * Fully verifies a local snapshot directory synchronously: canonical manifest,
 * hash file, local-only source kind and exact payload inventory. Also returns
 * the sealed local-copy verification contract consumed by restore and
 * retention.
 */
interface SnapshotDirectoryVerification {
  readonly root: string;
  readonly directory: string;
  readonly manifest: BackupManifest;
  readonly manifestSha256: string;
  readonly payload: readonly ActualPayloadFile[];
}

function verifySnapshotDirectoryAtPathSync(directory: string, approvedRoot: string): SnapshotDirectoryVerification {
  const guarded = checkContainedPath(directory, { approvedRoots: [approvedRoot] });
  if (!guarded.ok) throw new SnapshotEngineError('UNSAFE_ROOT', guarded.reason, 'snapshot path failed the local path guard');
  const directoryBefore = inspectStableDirectorySync(directory);

  let entries: string[];
  try {
    entries = listDirectorySyncStable(directory, 'snapshot-unreadable').map((entry) => entry.name);
  } catch (error) {
    if (error instanceof SnapshotEngineError) throw error;
    throw new SnapshotEngineError('VERIFY_FAILED', 'snapshot-unreadable', 'snapshot directory could not be read');
  }
  const allowedEntries = new Set([BACKUP_MANIFEST_FILE, BACKUP_MANIFEST_HASH_FILE, BACKUP_PAYLOAD_DIR]);
  for (const entry of entries) {
    if (!allowedEntries.has(entry)) throw new SnapshotEngineError('VERIFY_FAILED', 'unexpected-entry', 'snapshot contains an unexpected entry');
  }
  if (!entries.includes(BACKUP_MANIFEST_FILE) || !entries.includes(BACKUP_MANIFEST_HASH_FILE) || !entries.includes(BACKUP_PAYLOAD_DIR)) {
    throw new SnapshotEngineError('VERIFY_FAILED', 'missing-entry', 'snapshot is incomplete');
  }

  let manifestBytes: Buffer;
  let hashText: string;
  const manifestPath = path.join(directory, BACKUP_MANIFEST_FILE);
  const hashPath = path.join(directory, BACKUP_MANIFEST_HASH_FILE);
  const manifestGuard = checkContainedPath(manifestPath, { approvedRoots: [directory] });
  const hashGuard = checkContainedPath(hashPath, { approvedRoots: [directory] });
  if (!manifestGuard.ok) throw new SnapshotEngineError('VERIFY_FAILED', manifestGuard.reason, 'manifest path failed the local path guard');
  if (!hashGuard.ok) throw new SnapshotEngineError('VERIFY_FAILED', hashGuard.reason, 'manifest hash path failed the local path guard');
  try {
    const manifestStats = fs.lstatSync(manifestPath, { bigint: true });
    if (manifestStats.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'manifest file is a link');
    if (!manifestStats.isFile() || manifestStats.nlink > 1n || manifestStats.size > BigInt(MAX_MANIFEST_BYTES)) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'manifest-size', 'manifest file is not a valid regular file');
    }
    const hashStats = fs.lstatSync(hashPath, { bigint: true });
    if (hashStats.isSymbolicLink()) throw new SnapshotEngineError('VERIFY_FAILED', 'link', 'manifest.sha256 is a link');
    if (!hashStats.isFile() || hashStats.nlink > 1n || hashStats.size > BigInt(MAX_MANIFEST_HASH_BYTES)) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'hash-size', 'manifest.sha256 is not a valid regular file');
    }
    manifestBytes = readRegularFileNoFollowSync(manifestPath, directory, MAX_MANIFEST_BYTES).buffer;
    hashText = readRegularFileNoFollowSync(hashPath, directory, MAX_MANIFEST_HASH_BYTES).buffer.toString('utf8');
    if (manifestBytes.length > MAX_MANIFEST_BYTES) {
      throw new SnapshotEngineError('VERIFY_FAILED', 'manifest-size', 'manifest file is too large');
    }
  } catch (error) {
    if (error instanceof SnapshotEngineError) throw error;
    throw new SnapshotEngineError('VERIFY_FAILED', 'manifest-unreadable', 'manifest files could not be read');
  }
  const expectedHash = hashText.trim();
  if (!HASH_PATTERN.test(expectedHash)) throw new SnapshotEngineError('VERIFY_FAILED', 'hash-format', 'manifest.sha256 is invalid');
  const actualHash = sha256Hex(manifestBytes);
  if (actualHash !== expectedHash) throw new SnapshotEngineError('VERIFY_FAILED', 'hash-mismatch', 'manifest hash does not match');

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new SnapshotEngineError('VERIFY_FAILED', 'manifest-json', 'manifest is not valid JSON');
  }
  const manifestResult = parseBackupManifest(parsed);
  if (!manifestResult.ok) throw new SnapshotEngineError('VERIFY_FAILED', manifestResult.reason, 'manifest failed schema validation');
  const manifest = manifestResult.manifest;
  if (manifest.source.kind !== 'local') {
    throw new SnapshotEngineError('VERIFY_FAILED', 'source-not-local', 'snapshot is not a verified local copy');
  }
  const canonicalBytes = Buffer.from(canonicalManifestJson(manifest), 'utf8');
  if (!canonicalBytes.equals(manifestBytes)) {
    throw new SnapshotEngineError('VERIFY_FAILED', 'manifest-not-canonical', 'manifest is not canonical');
  }
  if (manifestSha256(manifest) !== expectedHash) {
    throw new SnapshotEngineError('VERIFY_FAILED', 'hash-mismatch', 'canonical manifest hash does not match');
  }

  const payloadDir = path.join(directory, BACKUP_PAYLOAD_DIR);
  const payloadGuard = checkContainedPath(payloadDir, { approvedRoots: [directory] });
  if (!payloadGuard.ok || !payloadGuard.isDirectory) {
    throw new SnapshotEngineError('VERIFY_FAILED', 'payload-link', 'payload directory is not a plain directory');
  }
  const actual = readPayloadDirectorySync(payloadDir, directory);
  const inventory = verifyPayloadInventory(manifest.files, actual);
  if (!inventory.ok) throw new SnapshotEngineError('VERIFY_FAILED', inventory.reason, inventory.message);
  const directoryAfter = inspectStableDirectorySync(directory);
  if (directoryBefore.dev !== directoryAfter.dev || directoryBefore.ino !== directoryAfter.ino) {
    throw new SnapshotEngineError('VERIFY_FAILED', 'changed-during-read', 'snapshot directory changed during verification');
  }
  return {
    root: approvedRoot,
    directory,
    manifest,
    manifestSha256: expectedHash,
    payload: actual,
  };
}

/** Verifies a snapshot below a previously validated root capability. */
export function verifySnapshotDirectorySync(capability: BackupRootCapability, directory: string): VerifiedLocalCopy {
  if (!isBackupRootCapability(capability)) throw new SnapshotEngineError('UNSAFE_ROOT', 'capability-required', 'validated backup root capability is required');
  const failure = backupRootCapabilityFailure(capability);
  if (failure) throw new SnapshotEngineError('UNSAFE_ROOT', failure, 'backup root capability is no longer valid');
  return sealVerifiedLocalCopy(verifySnapshotDirectoryAtPathSync(directory, capability.root));
}

export async function verifySnapshotDirectory(capability: BackupRootCapability, directory: string): Promise<VerifiedLocalCopy> {
  return verifySnapshotDirectorySync(capability, directory);
}

interface PreparedSnapshotFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly buffer: Buffer;
}

interface PublishSnapshotParams {
  readonly root: string;
  readonly category: BackupCategory;
  readonly reason: string;
  readonly createdAt: string;
  readonly backupId: string;
  readonly slug: string;
  readonly exporterVersion: string;
  readonly sourceKind: BackupSourceKind;
  readonly local?: BackupLocalMetadata;
  readonly files: readonly PreparedSnapshotFile[];
  readonly missingOptional: readonly string[];
  readonly omissions: readonly BackupOmission[];
  readonly omissionsTruncated?: boolean;
  readonly botId?: string;
  readonly botName?: string;
  readonly publishFence?: BackupOperationLockBinding;
}

/**
 * Shared staged publisher used by both the Console settings snapshot writer
 * and the bot text pack writer. It publishes one canonical manifest and its
 * payload under `<root>/.staging`, verifies the staged copy, then renames the
 * staged directory into place without overwriting an existing target.
 */
async function publishPreparedSnapshot(params: PublishSnapshotParams): Promise<CreateBackupSnapshotResult> {
  const manifest: BackupManifest = {
    schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
    backupId: params.backupId,
    category: params.category,
    createdAt: params.createdAt,
    reason: params.reason,
    source: { kind: params.sourceKind },
    bytes: params.files.reduce((sum, file) => sum + file.bytes, 0),
    files: params.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })),
    missingOptional: [...params.missingOptional],
    exporterVersion: params.exporterVersion,
    consistency: params.missingOptional.length > 0 || params.omissions.length > 0 || params.omissionsTruncated === true
      ? 'partial'
      : 'stable',
    ...(params.botId !== undefined ? { botId: params.botId } : {}),
    ...(params.botName !== undefined ? { botName: params.botName } : {}),
    omissions: [...params.omissions],
    ...(params.omissionsTruncated === true ? { omissionsTruncated: true as const } : {}),
    ...(params.local ? { local: params.local } : {}),
  };
  const parsedManifest = parseBackupManifest(manifest);
  if (!parsedManifest.ok) {
    return snapshotFailure('INVALID_INPUT', parsedManifest.reason, parsedManifest.message);
  }
  const finalManifest = parsedManifest.manifest;
  const manifestBody = Buffer.from(canonicalManifestJson(finalManifest), 'utf8');
  if (manifestBody.length > MAX_MANIFEST_BYTES) {
    return snapshotFailure('FILTER_REJECTED', 'manifest-too-large', 'snapshot manifest exceeds the size limit');
  }
  const manifestHash = sha256Hex(manifestBody);

  const root = params.root;
  const { backupId, category, createdAt, slug } = params;
  const stagingBase = path.join(root, BACKUP_STAGING_DIR);
  try {
    assertGuarded(root, stagingBase);
    await fsp.mkdir(stagingBase, { recursive: true });
    const stagingBaseCheck = checkContainedPath(stagingBase, { approvedRoots: [root] });
    if (!stagingBaseCheck.ok) {
      return snapshotFailure('UNSAFE_ROOT', stagingBaseCheck.reason, 'staging directory failed the local path guard');
    }
  } catch (error) {
    return snapshotFailure('WRITE_FAILED', 'staging-unavailable', error instanceof SnapshotEngineError ? error.message : 'staging directory could not be created');
  }
  const lockRoot = path.join(stagingBase, 'locks');
  try {
    await fsp.mkdir(lockRoot, { recursive: true });
  } catch {
    return snapshotFailure('WRITE_FAILED', 'lock-unavailable', 'lock directory could not be created');
  }

  const targetDirectory = path.join(root, category, `${utcStamp(createdAt)}--${slug}--${backupId}`);
  const stagingAttempt = path.join(stagingBase, `${utcStamp(createdAt)}--${slug}--${backupId}.partial`);

  const locked = await withProcessLock(
    { root: lockRoot, name: 'backup-snapshot', kind: 'process', label: 'snapshot', timeoutMs: 0 },
    async (): Promise<CreateBackupSnapshotResult> => {
      let attemptCreated = false;
      try {
        if (await pathExists(targetDirectory)) {
          return snapshotFailure('TARGET_EXISTS', 'target-exists', 'a snapshot already exists at the target path');
        }
        if (await pathExists(stagingAttempt)) {
          return snapshotFailure('TARGET_EXISTS', 'staging-exists', 'a staging attempt already exists');
        }
        await ensureDirectories(root, category);
        assertGuarded(root, targetDirectory);
        assertGuarded(root, stagingAttempt);
        await fsp.mkdir(stagingAttempt);
        attemptCreated = true;

        const payloadRoot = path.join(stagingAttempt, BACKUP_PAYLOAD_DIR);
        await fsp.mkdir(payloadRoot);

        for (const file of params.files) {
          const segments = file.path.split('/');
          const parentRelative = segments.slice(0, -1).join('/');
          if (parentRelative) await ensureDirectories(stagingAttempt, `${BACKUP_PAYLOAD_DIR}/${parentRelative}`);
          const target = path.join(payloadRoot, ...segments);
          assertGuarded(stagingAttempt, target);
          if (await pathExists(target)) throw new SnapshotEngineError('WRITE_FAILED', 'duplicate-write', 'payload target already exists');
          await writeFileDurable(target, file.buffer);
        }

        const manifestPath = path.join(stagingAttempt, BACKUP_MANIFEST_FILE);
        const hashPath = path.join(stagingAttempt, BACKUP_MANIFEST_HASH_FILE);
        assertGuarded(stagingAttempt, manifestPath);
        assertGuarded(stagingAttempt, hashPath);
        await writeFileDurable(manifestPath, manifestBody);
        await writeFileDurable(hashPath, Buffer.from(`${manifestHash}\n`, 'utf8'));

        const staged = verifySnapshotDirectoryAtPathSync(stagingAttempt, stagingAttempt);
        if (staged.manifestSha256 !== manifestHash) {
          throw new SnapshotEngineError('VERIFY_FAILED', 'hash-mismatch', 'staged manifest hash differs');
        }

        if (await pathExists(targetDirectory)) {
          throw new SnapshotEngineError('TARGET_EXISTS', 'target-exists', 'a snapshot appeared at the target path');
        }
        if (params.publishFence !== undefined) {
          let fenceOwned = false;
          try {
            fenceOwned = await params.publishFence.assertOwned() === true;
          } catch {
            fenceOwned = false;
          }
          if (!fenceOwned) {
            throw new SnapshotEngineError('LOCKED', 'lock-lost', 'backup operation lock was lost before publication');
          }
        }
        try {
          await fsp.rename(stagingAttempt, targetDirectory);
          attemptCreated = false;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const reason = code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM' ? 'target-exists' : 'publish';
          throw new SnapshotEngineError('PUBLISH_FAILED', reason, 'snapshot could not be published atomically');
        }
        if (params.publishFence !== undefined) {
          let fenceOwned = false;
          try {
            fenceOwned = await params.publishFence.assertOwned() === true;
          } catch {
            fenceOwned = false;
          }
          if (!fenceOwned) {
            let rolledBack = false;
            try {
              await fsp.rename(targetDirectory, stagingAttempt);
              attemptCreated = true;
              rolledBack = true;
            } catch {
              rolledBack = false;
            }
            if (!rolledBack) {
              return snapshotFailure('LOCKED', 'lock-lost', 'backup operation lock was lost during publication',
                true, true);
            }
            throw new SnapshotEngineError('LOCKED', 'lock-lost', 'backup operation lock was lost during publication');
          }
        }

        try {
          verifySnapshotDirectoryAtPathSync(targetDirectory, root);
        } catch (error) {
          const reason = error instanceof SnapshotEngineError ? error.reason : 'verify';
          return snapshotFailure('VERIFY_FAILED', reason, 'published snapshot failed verification and was left in place', true, true);
        }

        return {
          ok: true,
          backupId,
          category: finalManifest.category,
          directory: targetDirectory,
          manifest: finalManifest,
          manifestSha256: manifestHash,
          bytes: finalManifest.bytes,
          files: finalManifest.files.length,
        };
      } catch (error) {
        let stagedCleaned = true;
        if (attemptCreated) {
          try {
            await fsp.rm(stagingAttempt, { recursive: true, force: true });
          } catch {
            stagedCleaned = false;
          }
        }
        if (error instanceof SnapshotEngineError) {
          if (!stagedCleaned) {
            return snapshotFailure('CLEANUP_FAILED', 'cleanup', 'snapshot failed and the staging attempt could not be removed', false, false);
          }
          return snapshotFailure(error.code, error.reason, error.message, true, false);
        }
        return snapshotFailure(
          stagedCleaned ? 'WRITE_FAILED' : 'CLEANUP_FAILED',
          stagedCleaned ? 'write' : 'cleanup',
          stagedCleaned ? 'snapshot could not be written' : 'snapshot failed and the staging attempt could not be removed',
          stagedCleaned,
          false,
        );
      }
    },
  );

  if (!locked.ok) {
    const code: CreateSnapshotFailureCode = locked.code === 'LOCKED' || locked.code === 'LOCK_TIMEOUT'
      ? 'LOCKED'
      : locked.code === 'LOCK_UNSAFE'
        ? 'LOCK_UNSAFE'
        : locked.code === 'RELEASE_FAILED'
          ? 'RELEASE_FAILED'
          : 'WRITE_FAILED';
    return snapshotFailure(code, locked.reason ?? locked.code.toLowerCase(), 'snapshot lock could not be acquired or released');
  }
  return locked.value;
}

/**
 * Creates one snapshot. The payload filter runs first, then a process lock
 * serializes publication, then the exact attempt is staged under
 * `<root>/.staging`, re-read and verified, and finally renamed into place.
 * An existing snapshot path is never overwritten or removed.
 */
export async function createBackupSnapshot(options: CreateBackupSnapshotOptions): Promise<CreateBackupSnapshotResult> {
  if (!options || typeof options !== 'object') {
    return snapshotFailure('INVALID_INPUT', 'invalid-input', 'snapshot options are required');
  }
  for (const key of Object.keys(options)) {
    if (!CREATE_SNAPSHOT_OPTION_KEYS.has(key)) {
      return snapshotFailure('INVALID_INPUT', 'unsupported-option', 'snapshot option is not supported');
    }
  }
  const capability = options.capability;
  if (!isBackupRootCapability(capability)) {
    return snapshotFailure('ROOT_CAPABILITY_REQUIRED', 'capability-required', 'a validated backup root capability is required');
  }
  if (Date.now() - capability.validatedAt > CAPABILITY_MAX_AGE_MS || capability.validatedAt > Date.now() + 1_000) {
    return snapshotFailure('ROOT_CAPABILITY_REQUIRED', 'capability-expired', 'backup root capability has expired');
  }
  const rootCheck = resolveLocalRoot(capability.root, { mustExist: true, rejectLinkInAncestors: true });
  if (!rootCheck.ok || !rootCheck.isDirectory) {
    return snapshotFailure('UNSAFE_ROOT', 'root-invalid', 'backup root is not usable');
  }
  if (normalizePathForCompare(rootCheck.realPath) !== normalizePathForCompare(capability.root)) {
    return snapshotFailure('UNSAFE_ROOT', 'root-changed', 'backup root no longer matches the validated capability');
  }
  if (typeof options.category !== 'string' || !(BACKUP_CATEGORIES as readonly string[]).includes(options.category)) {
    return snapshotFailure('INVALID_INPUT', 'category', 'backup category is invalid');
  }
  const reason = options.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > MAX_REASON_LENGTH || CONTROL_CHAR_PATTERN.test(reason)) {
    return snapshotFailure('INVALID_INPUT', 'reason', 'reason is invalid');
  }
  const createdAt = options.createdAt ?? new Date().toISOString();
  if (!isValidIsoUtc(createdAt)) {
    return snapshotFailure('INVALID_INPUT', 'created-at', 'createdAt must be canonical ISO UTC');
  }
  const backupId = options.backupId ?? randomBytes(16).toString('hex');
  if (!BACKUP_ID_PATTERN.test(backupId)) return snapshotFailure('INVALID_INPUT', 'backup-id', 'backup id is invalid');
  const slug = options.slug ?? options.category;
  if (!SLUG_PATTERN.test(slug)) return snapshotFailure('INVALID_INPUT', 'slug', 'slug is invalid');
  if (detectSecret(reason) || detectSecret(slug)) {
    return snapshotFailure('FILTER_REJECTED', 'detected-secret', 'snapshot metadata appears to contain secret material');
  }
  const exporterVersion = options.exporterVersion ?? BACKUP_EXPORTER_VERSION;
  if (!EXPORTER_PATTERN.test(exporterVersion)) {
    return snapshotFailure('INVALID_INPUT', 'exporter-version', 'exporter version is invalid');
  }
  const sourceKind = options.sourceKind ?? 'local';
  if (!(SOURCE_KINDS as readonly string[]).includes(sourceKind)) {
    return snapshotFailure('INVALID_INPUT', 'source', 'source kind is invalid');
  }
  if (sourceKind !== 'local') {
    return snapshotFailure('INVALID_INPUT', 'source', 'snapshots must be verified local copies');
  }

  const filter = serializeSnapshotFiles(options.files);
  if (!filter.ok) {
    return snapshotFailure('FILTER_REJECTED', filter.reason, filter.message, true, false);
  }

  const missingOptional: string[] = [];
  if (options.missingOptional !== undefined) {
    if (!Array.isArray(options.missingOptional) || options.missingOptional.length > MAX_MISSING_OPTIONAL) {
      return snapshotFailure('INVALID_INPUT', 'missing-optional', 'missingOptional is invalid');
    }
    const fileAliases = new Set(filter.files.map((file) => portablePathAliasKey(file.path)));
    const seen = new Set<string>();
    for (const entry of options.missingOptional) {
      const parsed = validatePortableRelativePath(entry);
      if (!parsed.ok) return snapshotFailure('INVALID_INPUT', 'missing-optional', 'missing optional path is invalid');
      const aliasKey = portablePathAliasKey(parsed.path);
      if (seen.has(aliasKey) || fileAliases.has(aliasKey)) {
        return snapshotFailure('INVALID_INPUT', 'missing-optional', 'missing optional path conflicts with another path');
      }
      if (isForbiddenPath(parsed.path)) {
        return snapshotFailure('FILTER_REJECTED', 'forbidden-path', 'missing optional path is not allowlisted');
      }
      if (detectSecret(parsed.path)) {
        return snapshotFailure('FILTER_REJECTED', 'detected-secret', 'missing optional path appears to contain secret material');
      }
      seen.add(aliasKey);
      missingOptional.push(parsed.path);
    }
  }
  if (hasPathPrefixCollision([...filter.files.map((entry) => entry.path), ...missingOptional])) {
    return snapshotFailure('FILTER_REJECTED', 'path-prefix', 'a path is also an ancestor directory of another path');
  }

  return publishPreparedSnapshot({
    root: rootCheck.realPath,
    category: options.category as BackupCategory,
    reason,
    createdAt,
    backupId,
    slug,
    exporterVersion,
    sourceKind,
    local: options.local,
    files: filter.files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      buffer: file.buffer,
    })),
    missingOptional,
    omissions: options.omissions ?? [],
    botId: options.botId,
    botName: options.botName,
  });
}

export interface VerifyBackupSnapshotOptions {
  readonly capability: BackupRootCapability;
  readonly category: BackupCategory;
  readonly backupId: string;
}

const VERIFY_BACKUP_SNAPSHOT_OPTION_KEYS = new Set(['capability', 'category', 'backupId']);

export type VerifyBackupSnapshotResult =
  | {
    ok: true;
    directory: string;
    manifest: BackupManifest;
    manifestSha256: string;
    verifiedCopy: VerifiedLocalCopy;
  }
  | { ok: false; code: 'INVALID_INPUT' | 'ROOT_CAPABILITY_REQUIRED' | 'NOT_FOUND' | 'VERIFY_FAILED'; reason: string; message: string };

/**
 * Locates one published snapshot by category + backup id and fully verifies it.
 */
export async function verifyBackupSnapshot(options: VerifyBackupSnapshotOptions): Promise<VerifyBackupSnapshotResult> {
  if (!options || typeof options !== 'object') {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-input', message: 'verify options are required' };
  }
  for (const key of Object.keys(options)) {
    if (!VERIFY_BACKUP_SNAPSHOT_OPTION_KEYS.has(key)) {
      return { ok: false, code: 'INVALID_INPUT', reason: 'unsupported-option', message: 'verify option is not supported' };
    }
  }
  const capability = options.capability;
  if (!isBackupRootCapability(capability)) {
    return { ok: false, code: 'ROOT_CAPABILITY_REQUIRED', reason: 'capability-required', message: 'a validated backup root capability is required' };
  }
  const capabilityFailure = backupRootCapabilityFailure(capability);
  if (capabilityFailure) return { ok: false, code: 'ROOT_CAPABILITY_REQUIRED', reason: capabilityFailure, message: 'backup root capability is no longer valid' };
  if (typeof options.category !== 'string' || !(BACKUP_CATEGORIES as readonly string[]).includes(options.category)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'category', message: 'backup category is invalid' };
  }
  if (typeof options.backupId !== 'string' || !BACKUP_ID_PATTERN.test(options.backupId)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'backup-id', message: 'backup id is invalid' };
  }
  const categoryDirectory = path.join(capability.root, options.category);
  const guarded = checkContainedPath(categoryDirectory, { approvedRoots: [capability.root] });
  if (!guarded.ok) {
    if (guarded.reason === 'not-found') {
      return { ok: false, code: 'NOT_FOUND', reason: 'not-found', message: 'snapshot was not found' };
    }
    return { ok: false, code: 'VERIFY_FAILED', reason: guarded.reason, message: 'snapshot path failed the local path guard' };
  }
  let names: string[];
  try {
    names = (await readDirectoryEntriesStable(categoryDirectory)).map((entry) => entry.name);
  } catch {
    return { ok: false, code: 'NOT_FOUND', reason: 'not-found', message: 'snapshot was not found' };
  }
  const suffix = `--${options.backupId}`;
  const matches = names.filter((name) => name.endsWith(suffix));
  if (matches.length !== 1) {
    return { ok: false, code: 'NOT_FOUND', reason: matches.length === 0 ? 'not-found' : 'ambiguous', message: 'snapshot was not found unambiguously' };
  }
  const directory = path.join(categoryDirectory, matches[0]);
  try {
    const verified = await verifySnapshotDirectory(capability, directory);
    if (verified.manifest.backupId !== options.backupId || verified.manifest.category !== options.category) {
      return { ok: false, code: 'VERIFY_FAILED', reason: 'identity-mismatch', message: 'snapshot manifest identity does not match the requested lookup' };
    }
    return {
      ok: true,
      directory,
      manifest: verified.manifest,
      manifestSha256: verified.manifestSha256,
      verifiedCopy: verified,
    };
  } catch (error) {
    const reason = error instanceof SnapshotEngineError ? error.reason : 'verify';
    return { ok: false, code: 'VERIFY_FAILED', reason, message: 'snapshot failed verification' };
  }
}

export type ReverifyLocalCopyResult =
  | { ok: true; verifiedCopy: VerifiedLocalCopy }
  | { ok: false; code: 'INVALID_INPUT' | 'ROOT_CAPABILITY_REQUIRED' | 'VERIFY_FAILED'; reason: string; message: string };

/** Rechecks the real snapshot bytes under the caller's active operation lock.
 * Accepts only a root capability and sealed local-copy contract, never a path string. */
export async function reverifyLocalCopyUnderLock(options: {
  readonly capability: BackupRootCapability;
  readonly localCopy: VerifiedLocalCopy;
  readonly operationLock: BackupOperationLockBinding;
}): Promise<ReverifyLocalCopyResult> {
  if (!options || typeof options !== 'object' || typeof options.operationLock?.assertOwned !== 'function'
    || !isVerifiedLocalCopy(options.localCopy)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-input', message: 'a sealed copy and active operation lock are required' };
  }
  if (!isBackupRootCapability(options.capability)) {
    return { ok: false, code: 'ROOT_CAPABILITY_REQUIRED', reason: 'capability-required', message: 'a validated backup root capability is required' };
  }
  try {
    if (await options.operationLock.assertOwned() !== true) return { ok: false, code: 'VERIFY_FAILED', reason: 'lock-not-owned', message: 'backup operation lock is no longer owned' };
    const copy = options.localCopy;
    if (normalizePathForCompare(copy.root) !== normalizePathForCompare(options.capability.root)) {
      return { ok: false, code: 'VERIFY_FAILED', reason: 'root-mismatch', message: 'snapshot does not belong to the validated backup root' };
    }
    const commonCheck = await verifyBackupSnapshot({ capability: options.capability, category: copy.category, backupId: copy.backupId });
    if (!commonCheck.ok) return { ok: false, code: commonCheck.code === 'ROOT_CAPABILITY_REQUIRED' ? 'ROOT_CAPABILITY_REQUIRED' : 'VERIFY_FAILED', reason: commonCheck.reason, message: commonCheck.message };
    const checked = commonCheck.verifiedCopy;
    if (await options.operationLock.assertOwned() !== true) return { ok: false, code: 'VERIFY_FAILED', reason: 'lock-not-owned', message: 'backup operation lock was lost during verification' };
    if (normalizePathForCompare(checked.directory) !== normalizePathForCompare(copy.directory)) {
      return { ok: false, code: 'VERIFY_FAILED', reason: 'snapshot-changed', message: 'snapshot changed since it was first verified' };
    }
    if (checked.backupId !== copy.backupId || checked.category !== copy.category
      || checked.manifestSha256 !== copy.manifestSha256) {
      return { ok: false, code: 'VERIFY_FAILED', reason: 'snapshot-changed', message: 'snapshot changed since it was first verified' };
    }
    return { ok: true, verifiedCopy: checked };
  } catch (error) {
    return { ok: false, code: 'VERIFY_FAILED', reason: error instanceof SnapshotEngineError ? error.reason : 'lock-not-owned', message: 'snapshot or operation lock failed verification' };
  }
}

export type ReadVerifiedBackupFileResult =
  | { readonly ok: true; readonly relativePath: string; readonly bytes: Buffer; readonly sha256: string }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'ROOT_CAPABILITY_REQUIRED' | 'VERIFY_FAILED'; readonly reason: string; readonly message: string };

export interface VerifiedBackupReader {
  readonly verifiedCopy: VerifiedLocalCopy;
  readonly manifestSha256: string;
  read(relativePath: string): Promise<ReadVerifiedBackupFileResult>;
  close(): void;
}

export type OpenVerifiedBackupReaderResult =
  | { readonly ok: true; readonly reader: VerifiedBackupReader }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'ROOT_CAPABILITY_REQUIRED' | 'VERIFY_FAILED'; readonly reason: string; readonly message: string };

const verifiedBackupReaders = new WeakSet<object>();

/** Opens one pack for a multi-file operation: full verification and capability
 * expiry are checked once under the lease. The returned reader is bound to that
 * lease, directory identity and manifest digest until closed or lease loss. */
export async function openVerifiedBackupReader(options: {
  readonly capability: BackupRootCapability;
  readonly localCopy: VerifiedLocalCopy;
  readonly operationLock: BackupOperationLockBinding;
}): Promise<OpenVerifiedBackupReaderResult> {
  if (!options || typeof options !== 'object' || typeof options.operationLock?.assertOwned !== 'function'
    || !isVerifiedLocalCopy(options.localCopy)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-input', message: 'a sealed copy and active operation lock are required' };
  }
  const reverified = await reverifyLocalCopyUnderLock({ capability: options.capability, localCopy: options.localCopy, operationLock: options.operationLock });
  if (!reverified.ok) return reverified;
  let folderIdentity: fs.BigIntStats;
  try {
    folderIdentity = inspectStableDirectorySync(reverified.verifiedCopy.directory);
  } catch (error) {
    return { ok: false, code: 'VERIFY_FAILED', reason: error instanceof SnapshotEngineError ? error.reason : 'folder-changed', message: 'backup folder identity could not be captured' };
  }
  const manifestSha256 = reverified.verifiedCopy.manifestSha256;
  const manifestFiles = new Map(reverified.verifiedCopy.manifest.files.map((entry) => [entry.path, Object.freeze({ ...entry })]));
  let closed = false;
  const reader: VerifiedBackupReader = Object.freeze({
    verifiedCopy: reverified.verifiedCopy,
    manifestSha256,
    close() { closed = true; },
    async read(relativePath: string): Promise<ReadVerifiedBackupFileResult> {
      if (closed) return { ok: false, code: 'VERIFY_FAILED', reason: 'reader-closed', message: 'backup reader is closed' };
      const parsedPath = validatePortableRelativePath(relativePath);
      if (!parsedPath.ok) return { ok: false, code: 'INVALID_INPUT', reason: parsedPath.reason, message: 'backup file path is invalid' };
      try {
        if (await options.operationLock.assertOwned() !== true) return { ok: false, code: 'VERIFY_FAILED', reason: 'lock-not-owned', message: 'backup operation lock is no longer owned' };
        const beforeFolder = inspectStableDirectorySync(reverified.verifiedCopy.directory);
        if (beforeFolder.dev !== folderIdentity.dev || beforeFolder.ino !== folderIdentity.ino) {
          return { ok: false, code: 'VERIFY_FAILED', reason: 'folder-changed', message: 'backup folder identity changed after open' };
        }
        const entry = manifestFiles.get(parsedPath.path);
        if (!entry) return { ok: false, code: 'VERIFY_FAILED', reason: 'missing-file', message: 'backup file is not present in the verified manifest' };
        const filePath = path.join(reverified.verifiedCopy.directory, BACKUP_PAYLOAD_DIR, ...parsedPath.path.split('/'));
        const guarded = checkContainedPath(filePath, { approvedRoots: [reverified.verifiedCopy.directory] });
        if (!guarded.ok || !guarded.exists || guarded.isDirectory) return { ok: false, code: 'VERIFY_FAILED', reason: guarded.ok ? 'payload-unreadable' : guarded.reason, message: 'backup file failed the local path guard' };
        const read = readRegularFileNoFollowSync(filePath, reverified.verifiedCopy.directory, MAX_FILE_BYTES);
        if (read.buffer.length !== entry.bytes || sha256Hex(read.buffer) !== entry.sha256) {
          return { ok: false, code: 'VERIFY_FAILED', reason: 'hash-mismatch', message: 'backup file changed after open' };
        }
        const afterFolder = inspectStableDirectorySync(reverified.verifiedCopy.directory);
        if (afterFolder.dev !== folderIdentity.dev || afterFolder.ino !== folderIdentity.ino) {
          return { ok: false, code: 'VERIFY_FAILED', reason: 'folder-changed', message: 'backup folder identity changed during read' };
        }
        if (await options.operationLock.assertOwned() !== true) return { ok: false, code: 'VERIFY_FAILED', reason: 'lock-not-owned', message: 'backup operation lock was lost while reading the file' };
        if (closed) return { ok: false, code: 'VERIFY_FAILED', reason: 'reader-closed', message: 'backup reader was closed while reading the file' };
        return { ok: true, relativePath: parsedPath.path, bytes: read.buffer, sha256: entry.sha256 };
      } catch (error) {
        return { ok: false, code: 'VERIFY_FAILED', reason: error instanceof SnapshotEngineError ? error.reason : 'payload-unreadable', message: 'backup file could not be read safely' };
      }
    },
  });
  verifiedBackupReaders.add(reader);
  return { ok: true, reader };
}

/** Reads one file once and verifies that exact returned buffer against the
 * reader's bound manifest; no full-pack verification is performed here. */
export async function readVerifiedBackupFile(reader: VerifiedBackupReader, relativePath: string): Promise<ReadVerifiedBackupFileResult> {
  if (!reader || typeof reader !== 'object' || !verifiedBackupReaders.has(reader)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-reader', message: 'an opened verified backup reader is required' };
  }
  try {
    return await reader.read(relativePath);
  } catch {
    return { ok: false, code: 'VERIFY_FAILED', reason: 'reader-failed', message: 'backup reader failed' };
  }
}

// ---------------------------------------------------------------------------
// Secret scanning and approvals (DESIGN A "Secret approval")
// ---------------------------------------------------------------------------

export interface SecretTextFinding {
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: readonly number[];
  /** SHA-256 of the exact matched line(s), including whitespace (line breaks between lines, no trailing break). */
  readonly lineSha256: string;
  readonly patternIndex: number;
}

export interface SecretTextScan {
  readonly matched: boolean;
  readonly findings: readonly SecretTextFinding[];
  readonly hiddenLines: readonly number[];
}

interface LineSpan {
  readonly start: number;
  readonly end: number;
}

function computeLineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\r') {
      const end = text[index + 1] === '\n' ? index + 2 : index + 1;
      spans.push({ start, end });
      start = end;
      index = end - 1;
    } else if (character === '\n') {
      const end = index + 1;
      spans.push({ start, end });
      start = end;
    }
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

function lineIndexForOffset(spans: readonly LineSpan[], offset: number): number {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const span = spans[middle];
    if (offset < span.start) {
      high = middle - 1;
    } else if (offset >= span.end) {
      low = middle + 1;
    } else {
      return middle;
    }
  }
  return Math.max(0, Math.min(spans.length - 1, low));
}

function globalPattern(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function lineContentEnd(text: string, span: LineSpan): number {
  let end = span.end;
  if (end > span.start && text[end - 1] === '\n') {
    end -= 1;
    if (end > span.start && text[end - 1] === '\r') end -= 1;
  } else if (end > span.start && text[end - 1] === '\r') {
    end -= 1;
  }
  return end;
}

/**
 * Maps every foundation-regex match to numbered lines (multiline matches map
 * to the full consecutive range) and returns only line numbers and hashes of
 * the matched line(s), never the matched value.
 */
export function scanSecretText(text: string): SecretTextScan {
  if (typeof text !== 'string') throw new TypeError('secret scan text must be a string');
  const spans = computeLineSpans(text);
  if (spans.length === 0) return Object.freeze({ matched: false, findings: Object.freeze([]), hiddenLines: Object.freeze([]) });
  const findings: SecretTextFinding[] = [];
  const hidden = new Set<number>();
  for (let patternIndex = 0; patternIndex < SECRET_PATTERNS.length; patternIndex += 1) {
    const regex = globalPattern(SECRET_PATTERNS[patternIndex]);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      const startOffset = match.index;
      const endOffset = match.index + match[0].length - 1;
      const startLine = lineIndexForOffset(spans, startOffset) + 1;
      const endLine = lineIndexForOffset(spans, endOffset) + 1;
      const covered: number[] = [];
      for (let line = startLine; line <= endLine; line += 1) {
        covered.push(line);
        hidden.add(line);
      }
      const exactLineText = text.slice(
        spans[startLine - 1].start,
        lineContentEnd(text, spans[endLine - 1]),
      );
      const lineSha256 = sha256Hex(Buffer.from(exactLineText, 'utf8'));
      findings.push(Object.freeze({
        startLine,
        endLine,
        lines: Object.freeze(covered),
        lineSha256,
        patternIndex,
      }));
    }
  }
  findings.sort((left, right) =>
    left.startLine - right.startLine ||
    left.endLine - right.endLine ||
    (left.lineSha256 < right.lineSha256 ? -1 : left.lineSha256 > right.lineSha256 ? 1 : 0) ||
    left.patternIndex - right.patternIndex);
  return Object.freeze({
    matched: findings.length > 0,
    findings: Object.freeze(findings),
    hiddenLines: Object.freeze([...hidden].sort((left, right) => left - right)),
  });
}

export interface SecretPathScan {
  readonly matched: boolean;
  readonly maskedLabel: string;
}

interface MatchRange {
  readonly start: number;
  readonly end: number;
}

function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  const sorted = [...ranges].sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: MatchRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      merged[merged.length - 1] = { start: previous.start, end: Math.max(previous.end, range.end) };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/**
 * Scans a path/display label with the foundation regexes and returns a masked
 * label when any part matches. The matched text is never returned.
 */
export function scanSecretPathLabel(label: string): SecretPathScan {
  if (typeof label !== 'string') throw new TypeError('path label must be a string');
  const ranges: MatchRange[] = [];
  for (const pattern of SECRET_PATTERNS) {
    const regex = globalPattern(pattern);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(label)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  if (ranges.length === 0) return Object.freeze({ matched: false, maskedLabel: label });
  let masked = '';
  let position = 0;
  for (const range of mergeRanges(ranges)) {
    if (range.start < position) continue;
    masked += label.slice(position, range.start);
    masked += '[masked]';
    position = range.end;
  }
  masked += label.slice(position);
  return Object.freeze({ matched: true, maskedLabel: masked });
}

export interface SecretApprovalKey {
  readonly botId: string;
  readonly path: string;
  readonly scannerRevision: string;
  readonly lineSha256: string;
}

export interface SecretApprovalRecord extends SecretApprovalKey {
  readonly approvedAt: string;
}

export interface SecretApprovalStore {
  readonly schemaVersion: 1;
  readonly approvals: readonly SecretApprovalRecord[];
}

export type SecretApprovalResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; message: string };

const SECRET_APPROVAL_FIELDS = new Set(['botId', 'path', 'scannerRevision', 'lineSha256', 'approvedAt']);
const SECRET_APPROVAL_STORE_FIELDS = new Set(['schemaVersion', 'approvals']);

function validateSecretApprovalRecord(raw: unknown): SecretApprovalResult<SecretApprovalRecord> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'invalid-approval', message: 'secret approval must be an object' };
  for (const key of Object.keys(raw)) {
    if (!SECRET_APPROVAL_FIELDS.has(key)) return { ok: false, reason: 'unknown-field', message: 'secret approval contains an unsupported field' };
  }
  if (!isValidBackupBotId(raw.botId)) return { ok: false, reason: 'bot-id', message: 'secret approval bot id is invalid' };
  const parsedPath = validatePortableRelativePath(raw.path);
  if (!parsedPath.ok) return { ok: false, reason: 'path', message: 'secret approval path is invalid' };
  if (scanSecretPathLabel(parsedPath.path).matched) {
    return { ok: false, reason: 'path-secret', message: 'secret approval path contains secret-like text' };
  }
  if (typeof raw.scannerRevision !== 'string' || !SCANNER_REVISION_PATTERN.test(raw.scannerRevision)) {
    return { ok: false, reason: 'scanner-revision', message: 'secret approval scanner revision is invalid' };
  }
  if (typeof raw.lineSha256 !== 'string' || !HASH_PATTERN.test(raw.lineSha256)) {
    return { ok: false, reason: 'line-hash', message: 'secret approval line hash is invalid' };
  }
  if (!isValidIsoUtc(raw.approvedAt)) return { ok: false, reason: 'approved-at', message: 'secret approval time must be canonical ISO UTC' };
  return {
    ok: true,
    value: Object.freeze({
      botId: raw.botId,
      path: parsedPath.path,
      scannerRevision: raw.scannerRevision,
      lineSha256: raw.lineSha256,
      approvedAt: raw.approvedAt,
    }),
  };
}

export function secretApprovalKeyString(key: SecretApprovalKey): string {
  return `${key.botId}\u0000${key.path}\u0000${key.scannerRevision}\u0000${key.lineSha256}`;
}

function compareApprovalRecords(left: SecretApprovalRecord, right: SecretApprovalRecord): number {
  const fields: Array<keyof SecretApprovalRecord> = ['botId', 'path', 'scannerRevision', 'lineSha256', 'approvedAt'];
  for (const field of fields) {
    if (left[field] < right[field]) return -1;
    if (left[field] > right[field]) return 1;
  }
  return 0;
}

export function parseSecretApprovalStore(raw: unknown): SecretApprovalResult<SecretApprovalStore> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not-object', message: 'secret approval store must be an object' };
  for (const key of Object.keys(raw)) {
    if (!SECRET_APPROVAL_STORE_FIELDS.has(key)) return { ok: false, reason: 'unknown-field', message: 'secret approval store contains an unsupported field' };
  }
  if (raw.schemaVersion !== BACKUP_SECRET_APPROVAL_STORE_SCHEMA_VERSION) {
    return { ok: false, reason: 'schema-version', message: 'secret approval store schema is unsupported' };
  }
  if (!Array.isArray(raw.approvals)) return { ok: false, reason: 'approvals', message: 'secret approvals must be an array' };
  if (raw.approvals.length > BACKUP_MAX_SECRET_APPROVALS) {
    return { ok: false, reason: 'too-many-approvals', message: 'too many secret approvals' };
  }
  const seen = new Set<string>();
  const approvals: SecretApprovalRecord[] = [];
  for (const entry of raw.approvals) {
    const parsed = validateSecretApprovalRecord(entry);
    if (!parsed.ok) return parsed;
    const key = secretApprovalKeyString(parsed.value);
    if (seen.has(key)) return { ok: false, reason: 'duplicate-approval', message: 'duplicate secret approval key' };
    seen.add(key);
    approvals.push(parsed.value);
  }
  approvals.sort(compareApprovalRecords);
  return { ok: true, value: Object.freeze({ schemaVersion: 1 as const, approvals: Object.freeze(approvals) }) };
}

export function serializeSecretApprovalStore(store: SecretApprovalStore): string {
  const parsed = parseSecretApprovalStore(store);
  if (!parsed.ok) throw new Error(parsed.message);
  return `${JSON.stringify(parsed.value)}\n`;
}

export interface CreateSecretApprovalInput {
  readonly botId: string;
  readonly path: string;
  readonly lineSha256: string;
  readonly scannerRevision?: string;
  readonly approvedAt?: string;
}

export function createSecretApproval(input: CreateSecretApprovalInput): SecretApprovalResult<SecretApprovalRecord> {
  if (!isPlainObject(input)) return { ok: false, reason: 'invalid-input', message: 'secret approval input is required' };
  return validateSecretApprovalRecord({
    botId: input.botId,
    path: input.path,
    scannerRevision: input.scannerRevision ?? BACKUP_SECRET_SCANNER_REVISION,
    lineSha256: input.lineSha256,
    approvedAt: input.approvedAt ?? new Date().toISOString(),
  });
}

export function addSecretApproval(
  store: SecretApprovalStore,
  input: CreateSecretApprovalInput,
): SecretApprovalResult<SecretApprovalStore> {
  const parsedStore = parseSecretApprovalStore(store);
  if (!parsedStore.ok) return parsedStore;
  const record = createSecretApproval(input);
  if (!record.ok) return record;
  const key = secretApprovalKeyString(record.value);
  const approvals = parsedStore.value.approvals.filter((entry) => secretApprovalKeyString(entry) !== key);
  if (approvals.length >= BACKUP_MAX_SECRET_APPROVALS) {
    return { ok: false, reason: 'too-many-approvals', message: 'too many secret approvals' };
  }
  approvals.push(record.value);
  return parseSecretApprovalStore({ schemaVersion: 1, approvals });
}

export function revokeSecretApproval(
  store: SecretApprovalStore,
  key: SecretApprovalKey,
): SecretApprovalResult<SecretApprovalStore> {
  const parsedStore = parseSecretApprovalStore(store);
  if (!parsedStore.ok) return parsedStore;
  if (!isPlainObject(key)) return { ok: false, reason: 'invalid-input', message: 'secret approval key is required' };
  const filterKey = secretApprovalKeyString(key);
  const approvals = parsedStore.value.approvals.filter((entry) => secretApprovalKeyString(entry) !== filterKey);
  return parseSecretApprovalStore({ schemaVersion: 1, approvals });
}

export function isSecretFindingApproved(
  botId: string,
  filePath: string,
  finding: Pick<SecretTextFinding, 'lineSha256'>,
  approvals: readonly SecretApprovalRecord[],
): boolean {
  const wanted = secretApprovalKeyString({
    botId,
    path: filePath,
    scannerRevision: BACKUP_SECRET_SCANNER_REVISION,
    lineSha256: finding.lineSha256,
  });
  return approvals.some((entry) => {
    if (entry.scannerRevision !== BACKUP_SECRET_SCANNER_REVISION) return false;
    if (entry.lineSha256 !== finding.lineSha256) return false;
    return secretApprovalKeyString(entry) === wanted;
  });
}

function emptySecretApprovalStore(): SecretApprovalStore {
  return Object.freeze({ schemaVersion: 1 as const, approvals: Object.freeze([]) });
}

/**
 * Loads the caller-chosen approval file. The path is not hard-coded; the
 * caller supplies the settings/data location. Missing file = empty store;
 * unreadable, linked, oversized or invalid files fail closed.
 */
export async function loadSecretApprovalStore(filePath: string): Promise<SecretApprovalResult<SecretApprovalStore>> {
  const spelling = inspectLocalPathSpelling(filePath);
  if (!spelling.ok) return { ok: false, reason: 'invalid-path', message: 'approval store path is invalid' };
  const parent = resolveLocalRoot(path.dirname(spelling.value.absolutePath), { mustExist: true, rejectLinkInAncestors: true });
  if (!parent.ok) return { ok: false, reason: 'invalid-path', message: 'approval store folder is not usable' };
  const guarded = checkContainedPath(spelling.value.absolutePath, { approvedRoots: [parent.realPath], allowMissingLeaf: true });
  if (!guarded.ok) return { ok: false, reason: guarded.reason, message: 'approval store path failed the local path guard' };
  if (!guarded.exists) return { ok: true, value: emptySecretApprovalStore() };
  try {
    const stats = await fsp.lstat(spelling.value.absolutePath);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
      return { ok: false, reason: 'unsafe-file', message: 'approval store is not a plain regular file' };
    }
    if (stats.size > BACKUP_MAX_SECRET_APPROVAL_FILE_BYTES) {
      return { ok: false, reason: 'too-large', message: 'approval store exceeds the size limit' };
    }
    const raw = await fsp.readFile(spelling.value.absolutePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > BACKUP_MAX_SECRET_APPROVAL_FILE_BYTES) {
      return { ok: false, reason: 'too-large', message: 'approval store exceeds the size limit' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'invalid-json', message: 'approval store is not valid JSON' };
    }
    return parseSecretApprovalStore(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, value: emptySecretApprovalStore() };
    return { ok: false, reason: 'unreadable', message: 'approval store could not be read' };
  }
}

/** Atomically replaces the caller-chosen approval file (temp write + fsync + rename). */
export async function saveSecretApprovalStore(
  filePath: string,
  store: SecretApprovalStore,
): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
  let serialized: string;
  try {
    serialized = serializeSecretApprovalStore(store);
  } catch {
    return { ok: false, reason: 'invalid-store', message: 'secret approval store is invalid' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > BACKUP_MAX_SECRET_APPROVAL_FILE_BYTES) {
    return { ok: false, reason: 'too-large', message: 'approval store exceeds the size limit' };
  }
  const spelling = inspectLocalPathSpelling(filePath);
  if (!spelling.ok) return { ok: false, reason: 'invalid-path', message: 'approval store path is invalid' };
  const target = spelling.value.absolutePath;
  const parent = resolveLocalRoot(path.dirname(target), { mustExist: true, rejectLinkInAncestors: true });
  if (!parent.ok) return { ok: false, reason: 'invalid-path', message: 'approval store folder is not usable' };
  const guarded = checkContainedPath(target, { approvedRoots: [parent.realPath], allowMissingLeaf: true });
  if (!guarded.ok) return { ok: false, reason: guarded.reason, message: 'approval store path failed the local path guard' };
  if (guarded.exists) {
    try {
      const stats = await fsp.lstat(target);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink > 1) {
        return { ok: false, reason: 'unsafe-file', message: 'approval store is not a plain regular file' };
      }
    } catch {
      return { ok: false, reason: 'unreadable', message: 'approval store could not be inspected' };
    }
  }
  const tempPath = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(8).toString('hex')}.tmp`);
  const tempGuard = checkContainedPath(tempPath, { approvedRoots: [parent.realPath], allowMissingLeaf: true });
  if (!tempGuard.ok) return { ok: false, reason: tempGuard.reason, message: 'approval store temp path is not safe' };
  try {
    await writeFileDurable(tempPath, Buffer.from(serialized, 'utf8'));
    await fsp.rename(tempPath, target);
    return { ok: true };
  } catch {
    try {
      await fsp.rm(tempPath, { force: true });
    } catch {
      // best effort cleanup of our own temp file
    }
    return { ok: false, reason: 'write-failed', message: 'approval store could not be saved' };
  }
}

// ---------------------------------------------------------------------------
// Bot home walking, exclusions, partial packs and secret approval
// ---------------------------------------------------------------------------

const MANAGED_FILE_NAMES = new Set(['agents.md', 'claude.md', 'bot.json', 'settings.local', 'local.settings']);
const CREDENTIAL_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.env', '.jks', '.keystore', '.ppk']);
const CACHE_DIRECTORIES = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.cache', 'cache', 'caches', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.venv', 'venv', '.npm',
  '.pnpm-store', '.yarn', '.parcel-cache', '.next', '.nuxt', '.turbo', 'coverage', '.nyc_output',
]);
const CACHE_EXTENSIONS = new Set(['.db', '.sqlite', '.sqlite3', '.cache']);
const TEMP_DIRECTORIES = new Set(['tmp', 'temp', '.tmp', '.temp']);
const TEMP_EXTENSIONS = new Set(['.tmp', '.temp', '.swp', '.swo', '.part', '.partial']);
const LOG_DIRECTORIES = new Set(['log', 'logs', '.logs']);
const LOGIN_SEGMENT = /(?:^|[._-])(login|logins|oauth|oauth2|sso|keychain|keyring|netrc|ssh|gnupg|aws|gcloud|azure)(?:[._-]|$)/i;
const LOGIN_BASENAME = /^(?:id_rsa|id_ed25519|id_ecdsa|known_hosts|netrc|\.netrc|\.ssh|\.aws)(?:\..*)?$/i;
const RAW_LOG_PATTERN = /\.log(?:\.\d+)?$/i;
const MANAGED_DIRECTORY_NAMES = new Set(['.orca']);
const OABC_INTERNAL_NAME = /^\.?(?:oabc|orca-oabc)(?:[._-]|$)/i;

/** True for the reserved names this feature may create beside bot files. */
export function isOabcReservedEntryName(name: string): boolean {
  return typeof name === 'string' && OABC_INTERNAL_NAME.test(name);
}

function exclusionAlias(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function classifyExcludedName(name: string, isDirectory: boolean): BackupExclusionReason | null {
  const alias = exclusionAlias(name);
  if (MANAGED_FILE_NAMES.has(alias) || MANAGED_DIRECTORY_NAMES.has(alias)) return 'managed-file';
  if (OABC_INTERNAL_NAME.test(name)) return 'backup-internal';
  if (FORBIDDEN_BASENAME.test(alias) || FORBIDDEN_SEGMENT.test(alias) || LOGIN_BASENAME.test(alias) || LOGIN_SEGMENT.test(alias)) {
    return LOGIN_BASENAME.test(alias) || LOGIN_SEGMENT.test(alias) ? 'login-session' : 'auth-path';
  }
  const dot = alias.lastIndexOf('.');
  const extension = dot >= 0 ? alias.slice(dot) : '';
  if (CREDENTIAL_EXTENSIONS.has(extension)) return 'credential-key';
  if (CACHE_EXTENSIONS.has(extension)) return 'cache';
  if (TEMP_EXTENSIONS.has(extension) || alias.endsWith('~')) return 'temporary';
  if (RAW_LOG_PATTERN.test(alias)) return 'raw-log';
  if (isDirectory) {
    if (CACHE_DIRECTORIES.has(alias)) return 'cache';
    if (TEMP_DIRECTORIES.has(alias)) return 'temporary';
    if (LOG_DIRECTORIES.has(alias)) return 'raw-log';
  }
  return null;
}

/**
 * True when a portable relative path matches the known scope exclusion list
 * (managed wrappers, auth/login/session/credential paths, caches, raw logs and
 * temporary/internal names). Used by backup scanning and restore checks.
 */
export function isBackupExcludedPath(portablePath: string): boolean {
  if (typeof portablePath !== 'string' || !portablePath) return false;
  const aliased = portablePathAliasKey(portablePath);
  for (const segment of aliased.split('/')) {
    if (classifyExcludedName(segment, true) !== null || classifyExcludedName(segment, false) !== null) return true;
  }
  return false;
}

export interface BotBackupSecretFinding {
  readonly path: string | null;
  readonly maskedLabel: string;
  readonly kind: 'text' | 'name';
  readonly approved: boolean;
  readonly overridable: boolean;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly lines?: readonly number[];
  readonly lineSha256?: string;
}

export interface BotBackupScanFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly buffer: Buffer;
  readonly secretLines: readonly number[];
}

export interface BotBackupScanOptions {
  readonly homeRoot: string;
  readonly botId: string;
  readonly botName?: string;
  readonly approvals?: readonly SecretApprovalRecord[];
}

export type BotBackupScanFailureCode = 'INVALID_INPUT' | 'HOME_INVALID';

export type BotBackupScanResult =
  | {
    readonly ok: true;
    readonly botId: string;
    readonly botName?: string;
    readonly homeRoot: string;
    readonly files: readonly BotBackupScanFile[];
    readonly omissions: readonly BackupOmission[];
    readonly excluded: readonly BackupExclusion[];
    readonly secretFindings: readonly BotBackupSecretFinding[];
    readonly consistency: BackupConsistency;
    readonly partial: boolean;
    readonly omissionsTruncated: boolean;
    readonly totalBytes: number;
  }
  | { readonly ok: false; readonly code: BotBackupScanFailureCode; readonly reason: string; readonly message: string };

export interface BotBackupPreviewFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly secretLines: readonly number[];
}

export interface BotBackupPreview {
  readonly botId: string;
  readonly botName?: string;
  readonly consistency: BackupConsistency;
  readonly partial: boolean;
  readonly files: readonly BotBackupPreviewFile[];
  readonly omissions: readonly BackupOmission[];
  readonly excluded: readonly BackupExclusion[];
  readonly secretFindings: readonly BotBackupSecretFinding[];
  readonly omissionsTruncated: boolean;
  readonly totalBytes: number;
}

export type BotBackupPreviewResult =
  | { readonly ok: true; readonly preview: BotBackupPreview }
  | { readonly ok: false; readonly code: BotBackupScanFailureCode; readonly reason: string; readonly message: string };

const SCAN_OPTION_KEYS = new Set(['homeRoot', 'botId', 'botName', 'approvals']);

type BigStats = fs.BigIntStats;

async function lstatBig(target: string): Promise<BigStats | null> {
  try {
    return await fsp.lstat(target, { bigint: true });
  } catch {
    return null;
  }
}

interface StableReadSuccess {
  readonly ok: true;
  readonly buffer: Buffer;
  readonly text: string;
}

interface StableReadFailure {
  readonly ok: false;
  readonly reason: 'unreadable' | 'linked' | 'binary' | 'over-limit' | 'changed-during-read' | 'unknown-entry';
}

function sameFileFingerprint(left: BigStats, right: BigStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs;
}

export async function readStableTextFile(absolute: string, approvedRoot: string): Promise<StableReadSuccess | StableReadFailure> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await lstatBig(absolute);
    if (!before) return { ok: false, reason: 'unreadable' };
    if (before.isSymbolicLink()) return { ok: false, reason: 'linked' };
    if (!before.isFile()) return { ok: false, reason: 'unknown-entry' };
    if (before.nlink > 1n) return { ok: false, reason: 'linked' };
    if (before.size > BigInt(MAX_FILE_BYTES)) return { ok: false, reason: 'over-limit' };
    const guarded = checkContainedPath(absolute, { approvedRoots: [approvedRoot] });
    if (!guarded.ok) {
      const linkedReason = guarded.reason === 'link' || guarded.reason === 'reparse-point' || guarded.reason === 'hardlink';
      return { ok: false, reason: linkedReason ? 'linked' : 'unreadable' };
    }
    const flags = NODE_O_NOFOLLOW !== undefined
      ? (fs.constants.O_RDONLY | NODE_O_NOFOLLOW)
      : fs.constants.O_RDONLY;
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(absolute, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, reason: code === 'ELOOP' ? 'linked' : 'unreadable' };
    }
    let buffer: Buffer;
    let retry = false;
    try {
      const handleBefore = await handle.stat({ bigint: true });
      if (!handleBefore.isFile()) {
        return { ok: false, reason: 'unknown-entry' };
      }
      if (handleBefore.nlink > 1n) return { ok: false, reason: 'linked' };
      if (handleBefore.size > BigInt(MAX_FILE_BYTES)) return { ok: false, reason: 'over-limit' };
      if (!sameFileFingerprint(before, handleBefore)) {
        if (attempt === 0) {
          retry = true;
        } else {
          return { ok: false, reason: 'changed-during-read' };
        }
      }
      if (!retry) {
        try {
          buffer = await handle.readFile();
        } catch {
          return { ok: false, reason: 'unreadable' };
        }
        if (buffer.length > MAX_FILE_BYTES) return { ok: false, reason: 'over-limit' };
        const handleAfter = await handle.stat({ bigint: true });
        if (!sameFileFingerprint(before, handleAfter) || BigInt(buffer.length) !== before.size) {
          if (attempt === 0) {
            retry = true;
          } else {
            return { ok: false, reason: 'changed-during-read' };
          }
        }
      }
    } finally {
      try {
        await handle.close();
      } catch {
        // handle close best effort; the read result above is already decided
      }
    }
    if (retry) continue;
    const after = await lstatBig(absolute);
    if (!after) return { ok: false, reason: 'changed-during-read' };
    if (after.isSymbolicLink()) return { ok: false, reason: 'linked' };
    if (!after.isFile()) return { ok: false, reason: 'unknown-entry' };
    if (after.nlink > 1n) return { ok: false, reason: 'linked' };
    if (after.size > BigInt(MAX_FILE_BYTES) || buffer!.length > MAX_FILE_BYTES) {
      return { ok: false, reason: 'over-limit' };
    }
    if (!sameFileFingerprint(before, after) || BigInt(buffer!.length) !== before.size) {
      if (attempt === 0) continue;
      return { ok: false, reason: 'changed-during-read' };
    }
    const text = decodeUtf8Exact(buffer!);
    if (text === null || hasUnsafeControlCharacters(text)) return { ok: false, reason: 'binary' };
    return { ok: true, buffer: buffer!, text };
  }
  return { ok: false, reason: 'changed-during-read' };
}

async function readDirectoryEntriesStable(directory: string): Promise<fs.Dirent[]> {
  const before = await lstatBig(directory);
  if (!before || before.isSymbolicLink() || !before.isDirectory()) {
    throw new Error('directory-unstable');
  }
  let dir: Awaited<ReturnType<typeof fsp.opendir>> | null = null;
  try {
    dir = await fsp.opendir(directory);
    const afterOpen = await lstatBig(directory);
    if (!afterOpen || afterOpen.isSymbolicLink() || !afterOpen.isDirectory()
      || afterOpen.dev !== before.dev || afterOpen.ino !== before.ino) {
      throw new Error('directory-unstable');
    }
    const entries: fs.Dirent[] = [];
    for await (const entry of dir) entries.push(entry);
    return entries;
  } finally {
    if (dir) {
      try {
        await dir.close();
      } catch {
        // best effort close after iteration
      }
    }
    const after = await lstatBig(directory);
    if (!after || after.isSymbolicLink() || !after.isDirectory()
      || after.dev !== before.dev || after.ino !== before.ino) {
      throw new Error('directory-unstable');
    }
  }
}

function validateApprovalsInput(approvals: unknown): SecretApprovalRecord[] | null {
  if (approvals === undefined) return [];
  if (!Array.isArray(approvals)) return null;
  if (approvals.length > BACKUP_MAX_SECRET_APPROVALS) return null;
  const parsed: SecretApprovalRecord[] = [];
  for (const entry of approvals) {
    const record = validateSecretApprovalRecord(entry);
    if (!record.ok) return null;
    parsed.push(record.value);
  }
  return parsed;
}

function compareOmissions(left: BackupOmission, right: BackupOmission): number {
  const leftKey = `${left.path ?? ''}\u0000${left.folder ?? ''}\u0000${left.reason}\u0000${(left.lines ?? []).join(',')}`;
  const rightKey = `${right.path ?? ''}\u0000${right.folder ?? ''}\u0000${right.reason}\u0000${(right.lines ?? []).join(',')}`;
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function compareExclusions(left: BackupExclusion, right: BackupExclusion): number {
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.reason !== right.reason) return left.reason < right.reason ? -1 : 1;
  return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0;
}

/**
 * Walks a plain bot home (never following links/junctions/aliases) and builds
 * the include/omit/exclude inventory for one local bot text pack. Files are
 * byte-for-byte UTF-8 text of any extension with safe controls; secret values
 * are never returned or stored.
 */
async function scanBotBackup(options: BotBackupScanOptions, exactFiles?: readonly string[]): Promise<BotBackupScanResult> {
  if (!options || typeof options !== 'object') {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-input', message: 'scan options are required' };
  }
  for (const key of Object.keys(options)) {
    if (!SCAN_OPTION_KEYS.has(key)) {
      return { ok: false, code: 'INVALID_INPUT', reason: 'unsupported-option', message: 'scan option is not supported' };
    }
  }
  if (!isValidBackupBotId(options.botId)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-bot-id', message: 'bot id is invalid' };
  }
  if (options.botName !== undefined && !isValidBackupBotName(options.botName)) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-bot-name', message: 'bot name is invalid' };
  }
  const approvals = validateApprovalsInput(options.approvals);
  if (approvals === null) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'invalid-approvals', message: 'secret approvals are invalid' };
  }
  const resolved = resolveLocalRoot(options.homeRoot, { mustExist: true, rejectLinkInAncestors: true });
  if (!resolved.ok) {
    const reason = resolved.reason === 'invalid-input' || resolved.reason === 'empty-path' || resolved.reason === 'not-absolute'
      || resolved.reason === 'root-missing' || resolved.reason === 'root-not-directory'
      ? 'invalid-home'
      : 'unsafe-home';
    return { ok: false, code: 'HOME_INVALID', reason, message: 'bot home is not usable' };
  }
  if (!resolved.isDirectory) {
    return { ok: false, code: 'HOME_INVALID', reason: 'invalid-home', message: 'bot home must be a directory' };
  }
  const homeRoot = resolved.realPath;
  if (homeRoot === path.parse(homeRoot).root) {
    return { ok: false, code: 'HOME_INVALID', reason: 'unsafe-home', message: 'bot home must not be a volume root' };
  }
  const approvalKeys = new Set(
    approvals
      .filter((entry) => entry.botId === options.botId && entry.scannerRevision === BACKUP_SECRET_SCANNER_REVISION)
      .map((entry) => `${entry.path}\u0000${entry.lineSha256}`),
  );
  const files: BotBackupScanFile[] = [];
  const omissions: BackupOmission[] = [];
  const excluded: BackupExclusion[] = [];
  const secretFindings: BotBackupSecretFinding[] = [];
  let totalBytes = 0;
  let omissionsTruncated = false;
  let reportedOmissionLines = 0;
  const MAX_OMISSION_LINES = MAX_MISSING_OPTIONAL;
  const MAX_TOTAL_OMISSION_LINES = 32768;

  const addOmission = (omission: BackupOmission): void => {
    if (omissions.length >= MAX_MISSING_OPTIONAL) {
      omissionsTruncated = true;
      return;
    }
    if (omission.reason === 'unapproved-secret') {
      let lines = omission.lines ? [...new Set(omission.lines)].sort((left, right) => left - right) : [];
      let truncated = omission.linesTruncated === true;
      if (lines.length > MAX_OMISSION_LINES) {
        lines = lines.slice(0, MAX_OMISSION_LINES);
        truncated = true;
      }
      const remaining = Math.max(0, MAX_TOTAL_OMISSION_LINES - reportedOmissionLines);
      if (lines.length > remaining) {
        lines = lines.slice(0, remaining);
        truncated = true;
      }
      reportedOmissionLines += lines.length;
      if (truncated) omissionsTruncated = true;
      omissions.push(Object.freeze({
        path: omission.path,
        folder: omission.folder,
        reason: omission.reason,
        ...(lines.length > 0 ? { lines: Object.freeze(lines) } : {}),
        ...(truncated ? { linesTruncated: true as const } : {}),
        ...(omission.unrecordable ? { unrecordable: true as const } : {}),
      }));
      return;
    }
    omissions.push(Object.freeze({ ...omission }));
  };

  const exactSegments = exactFiles?.map((file) => file.split('/'));
  function exactDirectoryEntries(prefix: string): fs.Dirent[] {
    const depth = prefix ? prefix.split('/').length : 0;
    const names = new Set<string>();
    for (const segments of exactSegments ?? []) {
      if (segments.length <= depth || (depth > 0 && segments.slice(0, depth).join('/') !== prefix)) continue;
      names.add(segments[depth]);
    }
    return [...names].sort().map((name) => ({ name }) as fs.Dirent);
  }
  async function walk(directory: string, prefix: string): Promise<void> {
    let entries: fs.Dirent[];
    if (exactSegments !== undefined) {
      entries = exactDirectoryEntries(prefix);
    } else {
      try {
        entries = await readDirectoryEntriesStable(directory);
      } catch {
        if (prefix === '') throw new Error('home-unreadable');
        addOmission({ path: null, folder: prefix, reason: 'unreadable', unrecordable: true });
        return;
      }
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const aliasCounts = new Map<string, number>();
    for (const entry of entries) {
      const alias = exclusionAlias(entry.name);
      aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1);
    }
    for (const entry of entries) {
      const name = entry.name;
      const relative = prefix ? `${prefix}/${name}` : name;
      const absolute = path.join(directory, name);
      const alias = exclusionAlias(name);
      const stats = await lstatBig(absolute);
      const isDirectory = stats ? stats.isDirectory() : false;
      const pathLabel = scanSecretPathLabel(relative);
      if (pathLabel.matched) {
        secretFindings.push(Object.freeze({
          path: null,
          maskedLabel: pathLabel.maskedLabel,
          kind: 'name' as const,
          approved: false,
          overridable: false,
        }));
      }
      const exclusionReason = classifyExcludedName(name, isDirectory);
      if (exclusionReason !== null) {
        excluded.push(Object.freeze({
          path: pathLabel.matched ? pathLabel.maskedLabel : relative,
          reason: exclusionReason,
          kind: isDirectory ? 'directory' as const : 'file' as const,
          ...(pathLabel.matched ? { masked: true as const } : {}),
        }));
        continue;
      }
      if (pathLabel.matched) {
        addOmission({ path: null, folder: prefix, reason: 'name-secret', unrecordable: true });
        continue;
      }
      const parsedPath = validatePortableRelativePath(relative);
      if (!parsedPath.ok) {
        addOmission({ path: null, folder: prefix, reason: 'unsafe-name', unrecordable: true });
        continue;
      }
      if ((aliasCounts.get(alias) ?? 0) > 1) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'alias-collision' });
        continue;
      }
      if (!stats) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'unreadable' });
        continue;
      }
      if (stats.isSymbolicLink()) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'linked' });
        continue;
      }
      if (isDirectory) {
        await walk(absolute, parsedPath.path);
        continue;
      }
      if (!stats.isFile()) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'unknown-entry' });
        continue;
      }
      if (stats.nlink > 1n) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'linked' });
        continue;
      }
      if (stats.size > BigInt(MAX_FILE_BYTES)) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'over-limit' });
        continue;
      }
      if (files.length >= MAX_FILES) {
        addOmission({ path: null, folder: prefix, reason: 'over-limit', unrecordable: true });
        continue;
      }
      const read = await readStableTextFile(absolute, homeRoot);
      if (!read.ok) {
        addOmission({ path: parsedPath.path, folder: null, reason: read.reason });
        continue;
      }
      const textScan = scanSecretText(read.text);
      const fileFindings: BotBackupSecretFinding[] = [];
      const unapprovedLines = new Set<number>();
      let hasUnapproved = false;
      for (const finding of textScan.findings) {
        const approved = approvalKeys.has(`${parsedPath.path}\u0000${finding.lineSha256}`);
        if (!approved) {
          hasUnapproved = true;
          for (const line of finding.lines) unapprovedLines.add(line);
        }
        const summary = Object.freeze({
          path: parsedPath.path,
          maskedLabel: parsedPath.path,
          kind: 'text' as const,
          approved,
          overridable: true,
          startLine: finding.startLine,
          endLine: finding.endLine,
          lines: finding.lines,
          lineSha256: finding.lineSha256,
        });
        fileFindings.push(summary);
        secretFindings.push(summary);
      }
      if (hasUnapproved) {
        addOmission({
          path: parsedPath.path,
          folder: null,
          reason: 'unapproved-secret',
          lines: [...unapprovedLines].sort((left, right) => left - right),
        });
        continue;
      }
      if (totalBytes + read.buffer.length > MAX_TOTAL_BYTES) {
        addOmission({ path: parsedPath.path, folder: null, reason: 'over-limit' });
        continue;
      }
      totalBytes += read.buffer.length;
      files.push(Object.freeze({
        path: parsedPath.path,
        bytes: read.buffer.length,
        sha256: sha256Hex(read.buffer),
        buffer: read.buffer,
        secretLines: Object.freeze([...new Set(textScan.hiddenLines)].sort((left, right) => left - right)),
      }));
    }
  }

  try {
    await walk(homeRoot, '');
  } catch {
    return { ok: false, code: 'HOME_INVALID', reason: 'unreadable-home', message: 'bot home could not be read' };
  }
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  omissions.sort(compareOmissions);
  excluded.sort(compareExclusions);
  secretFindings.sort((left, right) =>
    (left.path ?? '') < (right.path ?? '') ? -1 : (left.path ?? '') > (right.path ?? '') ? 1 :
      (left.maskedLabel < right.maskedLabel ? -1 : left.maskedLabel > right.maskedLabel ? 1 : 0) ||
      (left.startLine ?? 0) - (right.startLine ?? 0) ||
      ((left.lineSha256 ?? '') < (right.lineSha256 ?? '') ? -1 : (left.lineSha256 ?? '') > (right.lineSha256 ?? '') ? 1 : 0));
  const partial = omissions.length > 0 || omissionsTruncated;
  return {
    ok: true,
    botId: options.botId,
    ...(options.botName !== undefined ? { botName: options.botName } : {}),
    homeRoot,
    files: Object.freeze(files),
    omissions: Object.freeze(omissions),
    excluded: Object.freeze(excluded),
    secretFindings: Object.freeze(secretFindings),
    consistency: partial ? 'partial' : 'stable',
    partial,
    omissionsTruncated,
    totalBytes,
  };
}

export async function scanBotBackupHome(options: BotBackupScanOptions): Promise<BotBackupScanResult> {
  return scanBotBackup(options);
}

/** Safe preview view: strips file buffers and keeps only metadata/line numbers. */
export async function previewBotBackupHome(options: BotBackupScanOptions): Promise<BotBackupPreviewResult> {
  const scanned = await scanBotBackupHome(options);
  if (!scanned.ok) {
    return { ok: false, code: scanned.code, reason: scanned.reason, message: scanned.message };
  }
  const preview: BotBackupPreview = Object.freeze({
    botId: scanned.botId,
    ...(scanned.botName !== undefined ? { botName: scanned.botName } : {}),
    consistency: scanned.consistency,
    partial: scanned.partial,
    files: Object.freeze(scanned.files.map((file) => Object.freeze({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      secretLines: file.secretLines,
    }))),
    omissions: scanned.omissions,
    excluded: scanned.excluded,
    secretFindings: scanned.secretFindings,
    omissionsTruncated: scanned.omissionsTruncated,
    totalBytes: scanned.totalBytes,
  });
  return { ok: true, preview };
}

/** Replaces the given 1-based lines with a fixed marker, preserving line count. */
export function maskSecretLines(text: string, hiddenLines: readonly number[]): string {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const hidden = new Set(hiddenLines.filter((line) => Number.isSafeInteger(line) && line >= 1));
  if (hidden.size === 0) return text;
  let output = '';
  let lineNumber = 1;
  let position = 0;
  while (position < text.length) {
    let end = position;
    while (end < text.length && text[end] !== '\r' && text[end] !== '\n') end += 1;
    let lineEnd = end;
    if (lineEnd < text.length) {
      lineEnd += 1;
      if (text[lineEnd - 1] === '\r' && text[lineEnd] === '\n') lineEnd += 1;
    }
    const content = hidden.has(lineNumber) ? '[secret line hidden]' : text.slice(position, end);
    const terminator = text.slice(end, lineEnd);
    output += content + terminator;
    position = lineEnd;
    lineNumber += 1;
  }
  if (text.length === 0) return text;
  return output;
}

export interface BotBackupPackSummary {
  readonly botId: string;
  readonly botName?: string;
  readonly consistency: BackupConsistency;
  readonly partial: boolean;
  readonly omissions: readonly BackupOmission[];
  readonly omissionsTruncated: boolean;
  readonly excluded: readonly BackupExclusion[];
  readonly secretFindings: readonly BotBackupSecretFinding[];
}

export interface CreateBotBackupPackOptions {
  readonly capability: BackupRootCapability;
  readonly homeRoot: string;
  readonly botId: string;
  readonly botName?: string;
  readonly category: BackupCategory;
  readonly reason: string;
  readonly sourceKind?: BackupSourceKind;
  readonly local?: BackupLocalMetadata;
  readonly backupId?: string;
  readonly slug?: string;
  readonly createdAt?: string;
  readonly exporterVersion?: string;
  readonly approvals?: readonly SecretApprovalRecord[];
  readonly publishFence?: BackupOperationLockBinding;
}

export interface CreateBotTouchedPackOptions extends CreateBotBackupPackOptions {
  readonly files: readonly string[];
  readonly missingOptional?: readonly string[];
}
export type CreateBotBackupPackResult =
  | (Extract<CreateBackupSnapshotResult, { ok: true }> & BotBackupPackSummary)
  | (Extract<CreateBackupSnapshotResult, { ok: false }> & Partial<BotBackupPackSummary>);

export type CreateBotTouchedPackResult = CreateBotBackupPackResult;
const CREATE_BOT_PACK_OPTION_KEYS = new Set([
  'capability',
  'homeRoot',
  'botId',
  'botName',
  'category',
  'reason',
  'sourceKind',
  'local',
  'backupId',
  'slug',
  'createdAt',
  'exporterVersion',
  'approvals',
  'publishFence',
]);

const CREATE_BOT_TOUCHED_PACK_OPTION_KEYS = new Set([...CREATE_BOT_PACK_OPTION_KEYS, 'files', 'missingOptional']);
type AnyBotPackOptions = CreateBotBackupPackOptions | CreateBotTouchedPackOptions;
type TouchedPathFailure = { ok: false; failure: Extract<CreateBackupSnapshotResult, { ok: false }> };
function touchedPathFailure(reason: string, message: string, code: CreateSnapshotFailureCode = 'INVALID_INPUT'): TouchedPathFailure {
  return { ok: false, failure: snapshotFailure(code, reason, message) };
}

function validateTouchedCheckpointPaths(
  files: unknown, missingOptional: unknown): { ok: true; files: string[]; missingOptional: string[] } | TouchedPathFailure {
  if (!Array.isArray(files) || files.length > MAX_FILES) return touchedPathFailure('files', 'touched files are invalid');
  if (missingOptional !== undefined && (!Array.isArray(missingOptional) || missingOptional.length > MAX_MISSING_OPTIONAL))
    return touchedPathFailure('missing-optional', 'missingOptional is invalid');
  const missingInput = (missingOptional ?? []) as readonly unknown[];
  if (files.length === 0 && missingInput.length === 0)
    return touchedPathFailure('empty-checkpoint', 'a checkpoint needs at least one touched path');
  const seen = new Set<string>();
  const parsedFiles: string[] = [];
  const parsedMissing: string[] = [];
  for (const entry of files) {
    const parsed = validatePortableRelativePath(entry);
    if (!parsed.ok) return touchedPathFailure('file-path', 'touched file path is invalid');
    if (seen.has(portablePathAliasKey(parsed.path)))
      return touchedPathFailure('duplicate-path', 'touched file path duplicates another path');
    seen.add(portablePathAliasKey(parsed.path));
    parsedFiles.push(parsed.path);
  }
  for (const entry of missingInput) {
    const parsed = validatePortableRelativePath(entry);
    if (!parsed.ok || seen.has(portablePathAliasKey(parsed.path)))
      return touchedPathFailure('missing-optional', 'missing optional path is invalid or conflicts');
    seen.add(portablePathAliasKey(parsed.path));
    if (scanSecretPathLabel(parsed.path).matched)
      return touchedPathFailure('detected-secret', 'missing optional path appears to contain secret material', 'FILTER_REJECTED');
    if (isBackupExcludedPath(parsed.path))
      return touchedPathFailure('forbidden-path', 'missing optional path is excluded from bot packs', 'FILTER_REJECTED');
    parsedMissing.push(parsed.path);
  }
  if (hasPathPrefixCollision([...parsedFiles, ...parsedMissing]))
    return touchedPathFailure('path-prefix', 'a path is also an ancestor directory of another path', 'FILTER_REJECTED');
  parsedMissing.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return { ok: true, files: parsedFiles, missingOptional: parsedMissing };
}

function touchedCheckpointBlock(
  scanned: Extract<BotBackupScanResult, { ok: true }>, exactFiles: readonly string[]): { reason: string; message: string } | null {
  if (scanned.excluded.length > 0) return { reason: scanned.excluded[0].reason, message: 'a touched file is excluded from bot packs' };
  if (scanned.omissions.length > 0)
    return { reason: scanned.omissions[0].reason, message: 'a touched file cannot be included in the checkpoint' };
  if (scanned.omissionsTruncated) return { reason: 'over-limit', message: 'too many touched file omissions' };
  const expected = [...exactFiles].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (scanned.files.length !== expected.length || scanned.files.some((file, index) => file.path !== expected[index]))
    return { reason: 'not-included', message: 'a touched path was not included in the checkpoint' };
  return null;
}

async function verifyMissingOptionalAbsent(homeRoot: string, missingOptional: readonly string[]): Promise<boolean> {
  const listings = new Map<string, string[]>();
  for (const relative of missingOptional) {
    const segments = relative.split('/');
    let current = homeRoot;
    for (let index = 0; index < segments.length; index += 1) {
      const next = path.join(current, segments[index]);
      try {
        const stats = await fsp.lstat(next);
        if (stats.isSymbolicLink() || index === segments.length - 1 || !stats.isDirectory()) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        let names = listings.get(current);
        if (names === undefined) {
          try {
            names = await fsp.readdir(current);
          } catch (listError) {
            if ((listError as NodeJS.ErrnoException).code === 'ENOENT') break;
            return false;
          }
          listings.set(current, names);
        }
        const alias = portablePathAliasKey(segments[index]);
        if (names.some((name) => portablePathAliasKey(name) === alias)) return false;
        break;
      }
      current = next;
    }
  }
  return true;
}

/**
 * Scans one bot home fresh (exact bytes at write time) and publishes a
 * verified pack. Unapproved secret files and blocked entries are recorded as
 * omissions; safe files are kept, and the pack is marked partial. Approval
 * never bypasses name/type exclusions.
 */
async function createBotPack(options: AnyBotPackOptions, touched: boolean): Promise<CreateBotBackupPackResult> {
  if (!options || typeof options !== 'object') {
    return snapshotFailure('INVALID_INPUT', 'invalid-input', 'bot pack options are required');
  }
  const allowedKeys = touched ? CREATE_BOT_TOUCHED_PACK_OPTION_KEYS : CREATE_BOT_PACK_OPTION_KEYS;
  for (const key of Object.keys(options)) {
    if (!allowedKeys.has(key)) {
      return snapshotFailure('INVALID_INPUT', 'unsupported-option', 'bot pack option is not supported');
    }
  }
  const capability = options.capability;
  if (!isBackupRootCapability(capability)) {
    return snapshotFailure('ROOT_CAPABILITY_REQUIRED', 'capability-required', 'a validated backup root capability is required');
  }
  if (Date.now() - capability.validatedAt > CAPABILITY_MAX_AGE_MS || capability.validatedAt > Date.now() + 1_000) {
    return snapshotFailure('ROOT_CAPABILITY_REQUIRED', 'capability-expired', 'backup root capability has expired');
  }
  const rootCheck = resolveLocalRoot(capability.root, { mustExist: true, rejectLinkInAncestors: true });
  if (!rootCheck.ok || !rootCheck.isDirectory) {
    return snapshotFailure('UNSAFE_ROOT', 'root-invalid', 'backup root is not usable');
  }
  if (normalizePathForCompare(rootCheck.realPath) !== normalizePathForCompare(capability.root)) {
    return snapshotFailure('UNSAFE_ROOT', 'root-changed', 'backup root no longer matches the validated capability');
  }
  if (typeof options.category !== 'string' || !(BACKUP_CATEGORIES as readonly string[]).includes(options.category)) {
    return snapshotFailure('INVALID_INPUT', 'category', 'backup category is invalid');
  }
  const reason = options.reason;
  if (typeof reason !== 'string' || !reason.trim() || reason.length > MAX_REASON_LENGTH || CONTROL_CHAR_PATTERN.test(reason)) {
    return snapshotFailure('INVALID_INPUT', 'reason', 'reason is invalid');
  }
  const createdAt = options.createdAt ?? new Date().toISOString();
  if (!isValidIsoUtc(createdAt)) {
    return snapshotFailure('INVALID_INPUT', 'created-at', 'createdAt must be canonical ISO UTC');
  }
  const backupId = options.backupId ?? randomBytes(16).toString('hex');
  if (!BACKUP_ID_PATTERN.test(backupId)) return snapshotFailure('INVALID_INPUT', 'backup-id', 'backup id is invalid');
  const slug = options.slug ?? options.category;
  if (!SLUG_PATTERN.test(slug)) return snapshotFailure('INVALID_INPUT', 'slug', 'slug is invalid');
  if (detectSecret(reason) || detectSecret(slug)) {
    return snapshotFailure('FILTER_REJECTED', 'detected-secret', 'snapshot metadata appears to contain secret material');
  }
  const exporterVersion = options.exporterVersion ?? BACKUP_EXPORTER_VERSION;
  if (!EXPORTER_PATTERN.test(exporterVersion)) {
    return snapshotFailure('INVALID_INPUT', 'exporter-version', 'exporter version is invalid');
  }
  const sourceKind = options.sourceKind ?? 'local';
  if (!(SOURCE_KINDS as readonly string[]).includes(sourceKind)) {
    return snapshotFailure('INVALID_INPUT', 'source', 'source kind is invalid');
  }
  if (sourceKind !== 'local') {
    return snapshotFailure('INVALID_INPUT', 'source', 'bot packs must be verified local copies');
  }
  if (options.local !== undefined) {
    if (validateLocalMetadata(options.local) === 'invalid') {
      return snapshotFailure('INVALID_INPUT', 'local', 'local metadata is invalid');
    }
  }
  const touchedOptions = touched ? (options as CreateBotTouchedPackOptions) : null;
  let exactFiles: readonly string[] | undefined;
  let missingOptional: readonly string[] = [];
  if (touchedOptions) {
    const checked = validateTouchedCheckpointPaths(touchedOptions.files, touchedOptions.missingOptional);
    if (!checked.ok) return checked.failure;
    exactFiles = checked.files;
    missingOptional = checked.missingOptional;
  }
  const scanned = await scanBotBackup({
    homeRoot: options.homeRoot,
    botId: options.botId,
    ...(options.botName !== undefined ? { botName: options.botName } : {}),
    ...(options.approvals !== undefined ? { approvals: options.approvals } : {}),
  }, exactFiles);
  if (!scanned.ok) {
    return snapshotFailure(scanned.code === 'HOME_INVALID' ? 'HOME_INVALID' : 'INVALID_INPUT', scanned.reason, scanned.message);
  }
  const consistency: BackupConsistency = touched && missingOptional.length > 0 ? 'partial' : scanned.consistency;
  const summary: BotBackupPackSummary = Object.freeze({
    botId: scanned.botId,
    ...(scanned.botName !== undefined ? { botName: scanned.botName } : {}),
    consistency,
    partial: consistency === 'partial',
    omissions: scanned.omissions,
    omissionsTruncated: scanned.omissionsTruncated,
    excluded: scanned.excluded,
    secretFindings: scanned.secretFindings,
  });
  if (touchedOptions) {
    const blocked = touchedCheckpointBlock(scanned, exactFiles ?? []);
    if (blocked) return { ...snapshotFailure('FILTER_REJECTED', blocked.reason, blocked.message), ...summary };
    if (!(await verifyMissingOptionalAbsent(scanned.homeRoot, missingOptional))) {
      const failure = snapshotFailure('FILTER_REJECTED', 'missing-optional-present', 'missing optional path is present or unproven');
      return { ...failure, ...summary };
    }
  }
  const published = await publishPreparedSnapshot({
    root: rootCheck.realPath,
    category: options.category as BackupCategory,
    reason,
    createdAt,
    backupId,
    slug,
    exporterVersion,
    sourceKind,
    local: options.local,
    files: scanned.files.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
      buffer: file.buffer,
    })),
    missingOptional: touched ? [...missingOptional] : [],
    omissions: scanned.omissions,
    omissionsTruncated: scanned.omissionsTruncated,
    botId: scanned.botId,
    botName: scanned.botName,
    ...(options.publishFence !== undefined ? { publishFence: options.publishFence } : {}),
  });
  if (!published.ok) return { ...published, ...summary };
  return { ...published, ...summary };
}

export async function createBotBackupPack(options: CreateBotBackupPackOptions): Promise<CreateBotBackupPackResult> {
  return createBotPack(options, false);
}
export async function createBotTouchedPack(options: CreateBotTouchedPackOptions): Promise<CreateBotTouchedPackResult> {
  return createBotPack(options, true);
}

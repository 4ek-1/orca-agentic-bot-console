// OABC P1 local foundation — pure verified restore planner and contracts.
//
// This module is deliberately pure: it imports no filesystem, clock, route,
// broker, scheduler, IPC, Tauri or UI code. It validates an already-verified
// snapshot manifest, re-checks the exact payload inventory and returns a typed,
// immutable plan. It never stages, swaps, writes, deletes or runs a transaction.
//
// Safety rules:
//   - The source is a sealed `VerifiedLocalCopy` contract produced only by full
//     local disk verification in `oabc-backup.ts`; caller-supplied manifests,
//     payload arrays and foreign/portable/archive sources are rejected.
//   - The plan is bound to the backup id, digest, bot binding and caller
//     revision, and re-checks the exact verified payload inventory.
//   - Every selected path must be inside the caller's scope allowlist and must
//     resolve through a unique destination mapping. Destination aliases,
//     path-prefix collisions, directory/file conflicts and protected roots fail
//     closed.
//   - Auth/session/pairing/credential and Orca-managed paths are rejected even
//     if a malicious manifest contains them, and omitted/absent paths never
//     become deletes.
//   - Absent markers are carried into the plan and may not collide with a
//     restored destination path.

import {
  type BackupConsistency,
  type BackupFileEntry,
  type BackupManifest,
  type BackupOmission,
  type VerifiedLocalCopy,
  BACKUP_MAX_ENTRIES,
  BACKUP_MAX_FILE_BYTES,
  BACKUP_MAX_TOTAL_BYTES,
  isBackupExcludedPath,
  isVerifiedLocalCopy,
  isValidBackupBotId,
  isValidBackupBotName,
  manifestSha256,
  portablePathAliasKey,
  sha256Hex,
  validatePortableRelativePath,
  verifyPayloadInventory,
} from './oabc-backup';
import { inspectLocalPathSpelling, isLexicallyContained, lexicalPathsOverlap } from './oabc-path-guard';
import path from 'node:path';

export const RESTORE_PLAN_SCHEMA_VERSION = 1;
export const RESTORE_MAX_FILES = BACKUP_MAX_ENTRIES;
export const RESTORE_MAX_FILE_BYTES = BACKUP_MAX_FILE_BYTES;
export const RESTORE_MAX_TOTAL_BYTES = BACKUP_MAX_TOTAL_BYTES;
export const RESTORE_MAX_MAPPINGS = BACKUP_MAX_ENTRIES;
export const RESTORE_MAX_SCOPES = BACKUP_MAX_ENTRIES;
export const RESTORE_MAX_ABSENT_MARKERS = BACKUP_MAX_ENTRIES;
export const RESTORE_MAX_INVENTORY_ENTRIES = BACKUP_MAX_ENTRIES;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
const REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const ORCA_MANAGED_SEGMENT = /^(?:\.git|\.orca|orca-managed|managed-files|managed)$/i;
const ORCA_MANAGED_BASENAME = /^(?:orca-managed|managed)[._-]/i;
const PROTECTED_SEGMENT = /(?:^|[._-])(auth|auths|session|sessions|pairing|password|passwords|passwd|credential|credentials|secret|secrets|token|tokens|device|devices|audit|cookie|cookies|apikey|api_key|private_key)(?:[._-]|$)/i;
const PROTECTED_BASENAME = /^(?:sessions|devices|pending-pairing|security-audit|credentials|auth|secrets|tokens|passwords|settings\.local|local\.settings)(?:\.[A-Za-z0-9]+)*$/i;
const PROTECTED_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.env', '.log', '.db', '.sqlite', '.sqlite3']);

export type RestoreSourceKind = 'local-snapshot';

export interface DestinationEntry {
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly sha256?: string;
}

export interface RestoreMapping {
  /** Portable source prefix or exact path. */
  readonly from: string;
  /** Portable destination prefix; an empty string maps to the destination root. */
  readonly to: string;
}

/**
 * Production restore input. Only a sealed full-disk verification contract is
 * accepted; there is no caller-supplied manifest, payload or foreign source.
 */
export interface RestoreSourceSnapshot {
  readonly localCopy: VerifiedLocalCopy;
}

export type RestoreScope =
  | { readonly mode: 'full' }
  | { readonly mode: 'partial'; readonly include: readonly string[] };

/**
 * Bot identity binding. A pack with a botId must be bound to the same local bot
 * ID; restoring a removed bot's pack into a newly created bot requires both
 * the source and destination bot names so the preview can show both.
 */
export interface RestoreBotBinding {
  readonly mode: 'same-bot' | 'replacement-bot';
  readonly destinationBotId: string;
  readonly destinationBotName?: string;
}

export interface RestorePlanBotBinding {
  readonly mode: 'same-bot' | 'replacement-bot';
  readonly sourceBotId: string;
  readonly sourceBotName: string | null;
  readonly destinationBotId: string;
  readonly destinationBotName: string | null;
  readonly previewsBothNames: boolean;
}

export interface RestorePlanRequest {
  readonly source: RestoreSourceSnapshot;
  readonly scope: RestoreScope;
  readonly allowedScopes: readonly string[];
  readonly destinationRoot: string;
  readonly mappings: readonly RestoreMapping[];
  readonly destinationInventory?: readonly DestinationEntry[];
  readonly absentMarkers?: readonly string[];
  readonly protectedDestinationRoots?: readonly string[];
  readonly expectedRevision: string;
  readonly currentRevision: string;
  readonly botBinding?: RestoreBotBinding;
}

export type RestoreFileStatus = 'create' | 'replace' | 'unchanged';

export interface RestoreFileOperation {
  readonly sourcePath: string;
  readonly destinationRelativePath: string;
  readonly destinationPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly status: RestoreFileStatus;
}

export interface RestorePreview {
  readonly fileCount: number;
  readonly createCount: number;
  readonly replaceCount: number;
  readonly unchangedCount: number;
  readonly bytes: number;
  readonly files: readonly RestoreFileOperation[];
  readonly sourceConsistency: BackupConsistency;
  readonly sourcePartial: boolean;
  readonly sourceOmissions: readonly BackupOmission[];
}

/**
 * Absent markers are source-absence metadata only: they record paths that the
 * verified source snapshot did not contain. This pure P1 planner never compares
 * them against `destinationInventory`; that comparison belongs to the later
 * native transaction.
 *
 * TODO(chunk-5-restore-marker-destination-inventory): pending test at the
 * planner/transaction boundary when P2/P3 wires the native transaction. A
 * marker alone must never delete or overwrite an existing destination file; any
 * collision must appear in the restore preview, require explicit owner
 * confirmation, and be covered by a verified pre-restore snapshot before the
 * transaction starts.
 */
export interface RestoreAbsentMarker {
  readonly path: string;
  readonly origin: 'manifest' | 'request';
}

export type RestoreStepKind =
  | 'lock-source'
  | 'verify-source'
  | 'pre-restore-snapshot'
  | 'record-absent-markers'
  | 'stage-payload'
  | 'verify-staged'
  | 'journal'
  | 'swap'
  | 'readback'
  | 'rollback';

export interface RestoreTransactionStep {
  readonly order: number;
  readonly kind: RestoreStepKind;
  readonly required: boolean;
  readonly description: string;
}

export interface RestorePlan {
  readonly schemaVersion: 1;
  readonly backupId: string;
  readonly category: string;
  readonly sourceDigest: string;
  readonly manifestCreatedAt: string;
  readonly revision: string;
  readonly scope: RestoreScope;
  readonly destinationRoot: string;
  readonly preview: RestorePreview;
  readonly operations: readonly RestoreFileOperation[];
  readonly absentMarkers: readonly RestoreAbsentMarker[];
  readonly steps: readonly RestoreTransactionStep[];
  readonly sourceBotId: string | null;
  readonly sourceBotName: string | null;
  readonly botBinding: RestorePlanBotBinding | null;
  /** Stable hash binding backup id, digest, revision, scope and operations. */
  readonly fingerprint: string;
  readonly requiresOwnerConfirm: true;
}

export type RestorePlanFailureReason =
  | 'invalid-input'
  | 'invalid-source'
  | 'archive-not-supported'
  | 'untrusted-portable-pack'
  | 'unverified-local-copy'
  | 'identity-mismatch'
  | 'digest-mismatch'
  | 'manifest-invalid'
  | 'inventory-mismatch'
  | 'protected-source-path'
  | 'invalid-destination-root'
  | 'protected-destination'
  | 'invalid-scope'
  | 'scope-empty'
  | 'scope-not-allowed'
  | 'empty-selection'
  | 'invalid-mapping'
  | 'mapping-overlap'
  | 'mapping-uncovered'
  | 'duplicate-destination'
  | 'destination-conflict'
  | 'invalid-absent-marker'
  | 'absent-marker-conflict'
  | 'invalid-bot-binding'
  | 'bot-id-mismatch'
  | 'count-limit'
  | 'size-limit'
  | 'stale-revision';

export type RestorePlanResult =
  | { ok: true; plan: RestorePlan }
  | { ok: false; reason: RestorePlanFailureReason; message: string };

// ---------------------------------------------------------------------------
// Contracts for the later native transaction (types only, no implementation)
// ---------------------------------------------------------------------------

export type RestoreResultCode =
  | 'RESTORED'
  | 'ROLLED_BACK'
  | 'FAILED_SAFE'
  | 'ABORTED'
  | 'PRECONDITION_FAILED';

export interface RestoreJournalEntry {
  readonly sequence: number;
  readonly step: RestoreStepKind;
  readonly status: 'started' | 'completed' | 'failed' | 'rolled-back';
  readonly at: string;
  readonly detail?: string;
}

export interface RestoreResultContract {
  readonly code: RestoreResultCode;
  readonly backupId: string;
  readonly sourceDigest: string;
  readonly revision: string;
  readonly planFingerprint: string;
  readonly transactionId: string;
  readonly stagedFiles: number;
  readonly swappedFiles: number;
  readonly healthCheck: 'passed' | 'failed' | 'skipped';
  readonly rolledBack: boolean;
  readonly journal: readonly RestoreJournalEntry[];
  readonly reason?: string;
}

export interface PreRestoreSnapshotRequest {
  readonly backupId: string;
  readonly sourceDigest: string;
  readonly revision: string;
  readonly destinationRoot: string;
  readonly absentMarkers: readonly RestoreAbsentMarker[];
}

function failure(reason: RestorePlanFailureReason, message: string): RestorePlanResult {
  return { ok: false, reason, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyFields(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/**
 * True for auth/session/pairing/credential and Orca-managed path spellings.
 *
 * Segments, basenames and extensions are classified only after applying the
 * same NFKC + lowercase alias policy as scope and collision checks. Otherwise
 * fullwidth compatibility spellings (for example `ｓｅｓｓｉｏｎｓ．ｊｓｏｎ`)
 * would pass this predicate and be rejected only much later, if at all. The
 * normalized whole path is split so a compatibility character that folds to a
 * separator cannot hide a protected segment inside a raw segment.
 */
export function isProtectedRestorePath(portablePath: string): boolean {
  if (isBackupExcludedPath(portablePath)) return true;
  const segments = portablePathAliasKey(portablePath).split('/');
  for (const segment of segments) {
    if (ORCA_MANAGED_SEGMENT.test(segment) || ORCA_MANAGED_BASENAME.test(segment)) return true;
    if (PROTECTED_BASENAME.test(segment) || PROTECTED_SEGMENT.test(segment)) return true;
    const dot = segment.lastIndexOf('.');
    if (dot > 0 && PROTECTED_EXTENSIONS.has(segment.slice(dot))) return true;
  }
  return false;
}

function isWithinScope(portablePath: string, scope: string): boolean {
  return isAliasPrefixOf(portablePathAliasKey(scope), portablePathAliasKey(portablePath));
}

/** Component-prefix test over normalized case/Unicode-insensitive aliases. */
function isAliasPrefixOf(parentAlias: string, childAlias: string): boolean {
  return childAlias === parentAlias || childAlias.startsWith(`${parentAlias}/`);
}

/**
 * Maps one source path through a destination mapping without slicing raw
 * strings by `from.length`. NFKC folds compatibility spellings (for example
 * `ﬁ` -> `fi`) and can change a component's length, so a character offset from
 * the mapping is not a valid boundary in the source spelling.
 *
 * The mapping prefix is matched over normalized alias keys, boundary by
 * component boundary, and the matched number of original path components is
 * removed. The unmatched suffix keeps its original spelling, so `notes.md`
 * stays `notes.md` in both directions of a length-changing alias.
 *
 * Returns `null` when no component boundary in the source path aliases the
 * mapping prefix, so callers fail closed instead of producing a shifted path.
 */
function mapToDestination(sourcePath: string, mapping: RestoreMapping): string | null {
  const sourceComponents = sourcePath.split('/');
  const mappingAlias = portablePathAliasKey(mapping.from);
  let matchedComponents = 0;
  for (let index = 1; index <= sourceComponents.length; index += 1) {
    const prefixAlias = portablePathAliasKey(sourceComponents.slice(0, index).join('/'));
    if (prefixAlias === mappingAlias) {
      matchedComponents = index;
      break;
    }
  }
  if (matchedComponents === 0) return null;
  const remainder = sourceComponents.slice(matchedComponents).join('/');
  if (mapping.to === '') return remainder;
  return remainder === '' ? mapping.to : `${mapping.to}/${remainder}`;
}

function normalizeList(raw: unknown, max: number): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) return null;
  const output: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const parsed = validatePortableRelativePath(value);
    if (!parsed.ok) return null;
    const alias = portablePathAliasKey(parsed.path);
    if (seen.has(alias)) return null;
    seen.add(alias);
    output.push(parsed.path);
  }
  return output;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const REQUEST_FIELDS = new Set([
  'source',
  'scope',
  'allowedScopes',
  'destinationRoot',
  'mappings',
  'destinationInventory',
  'absentMarkers',
  'protectedDestinationRoots',
  'expectedRevision',
  'currentRevision',
  'botBinding',
]);
const BOT_BINDING_FIELDS = new Set(['mode', 'destinationBotId', 'destinationBotName']);
const SOURCE_FIELDS = new Set(['localCopy']);
const MAPPING_FIELDS = new Set(['from', 'to']);
const INVENTORY_FIELDS = new Set(['path', 'kind', 'sha256']);

/** Ordered transaction steps for a later native restore implementation. */
function buildTransactionSteps(): readonly RestoreTransactionStep[] {
  const steps: ReadonlyArray<[RestoreStepKind, boolean, string]> = [
    ['lock-source', true, 'Lock the verified source snapshot and destination roots'],
    ['verify-source', true, 'Re-verify the source manifest digest and exact payload inventory'],
    ['pre-restore-snapshot', true, 'Create a verified pre-restore snapshot with absent markers'],
    ['record-absent-markers', true, 'Persist absent markers for journaled rollback'],
    ['stage-payload', true, 'Stage every selected file on the destination volume'],
    ['verify-staged', true, 'Re-read staged bytes and verify size, hash and inventory'],
    ['journal', true, 'Write the durable transaction journal before any swap'],
    ['swap', true, 'Swap each store after its staged payload verifies'],
    ['readback', true, 'Read back and health-check the restored store'],
    ['rollback', false, 'Roll back from the pre-restore snapshot if any step fails'],
  ];
  return Object.freeze(steps.map(([kind, required, description], order) => Object.freeze({
    order,
    kind,
    required,
    description,
  })));
}

const TRANSACTION_STEPS = buildTransactionSteps();

/**
 * Plans a restore only; this function does not re-read the source or perform
 * any filesystem action. B2 must call reverifyLocalCopyUnderLock immediately
 * before restore, open one verified reader under the held lease, use
 * readVerifiedBackupFile(reader, path) for every payload, and stop on any failure.
 * Nothing is touched on disk; `destinationInventory` is caller-supplied data.
 */
export function planVerifiedRestore(request: RestorePlanRequest): RestorePlanResult {
  if (!isPlainObject(request)) return failure('invalid-input', 'restore request is required');
  if (!hasOnlyFields(request, REQUEST_FIELDS)) return failure('invalid-input', 'restore request contains an unsupported field');

  // --- revision binding ----------------------------------------------------
  if (typeof request.expectedRevision !== 'string' || !REVISION_PATTERN.test(request.expectedRevision) ||
      typeof request.currentRevision !== 'string' || !REVISION_PATTERN.test(request.currentRevision)) {
    return failure('invalid-input', 'restore revision is invalid');
  }
  if (request.expectedRevision !== request.currentRevision) {
    return failure('stale-revision', 'restore request was planned against a stale revision');
  }

  // --- sealed local-copy verification contract -----------------------------
  const source = request.source;
  if (isPlainObject(source)) {
    if (source.archive !== undefined && typeof source.archive !== 'boolean') {
      return failure('invalid-source', 'restore archive flag is invalid');
    }
    if (source.kind === 'archive' || source.archive === true) {
      return failure('archive-not-supported', 'archive restore is not supported');
    }
    if (source.kind === 'portable-pack' || source.ownerApproved === true) {
      return failure('untrusted-portable-pack', 'portable or foreign packs are not restored; use a verified local copy');
    }
  }
  if (!isPlainObject(source) || !hasOnlyFields(source, SOURCE_FIELDS)) {
    return failure('invalid-source', 'restore source must be a verified local-copy contract');
  }
  const localCopy = source.localCopy;
  if (!isVerifiedLocalCopy(localCopy)) {
    return failure('unverified-local-copy', 'restore source is not a verified local copy');
  }
  const manifest: BackupManifest = localCopy.manifest;
  if (typeof manifest.backupId !== 'string' || !BACKUP_ID_PATTERN.test(manifest.backupId)
    || typeof manifest.category !== 'string' || !manifest.category.trim() || manifest.category.length > 64) {
    return failure('invalid-source', 'restore source identity is invalid');
  }
  if (manifest.backupId !== localCopy.backupId || manifest.category !== localCopy.category) {
    return failure('identity-mismatch', 'restore verified copy identity differs from its manifest');
  }
  const sourceDigest = localCopy.manifestSha256;
  if (typeof sourceDigest !== 'string' || !HASH_PATTERN.test(sourceDigest) || manifestSha256(manifest) !== sourceDigest) {
    return failure('digest-mismatch', 'restore manifest digest does not match');
  }
  if (manifest.source.kind !== 'local') {
    return failure('untrusted-portable-pack', 'foreign/imported packs are not restored; use a verified local copy');
  }
  const payload = localCopy.payload;

  // --- bot identity binding ------------------------------------------------
  const sourceBotId = manifest.botId ?? null;
  const sourceBotName = manifest.botName ?? null;
  let botBinding: RestorePlanBotBinding | null = null;
  if (request.botBinding === undefined) {
    if (sourceBotId !== null) {
      return failure('invalid-bot-binding', 'a pack with a bot id requires a bot binding');
    }
  } else {
    const rawBinding = request.botBinding;
    if (!isPlainObject(rawBinding) || !hasOnlyFields(rawBinding, BOT_BINDING_FIELDS)) {
      return failure('invalid-bot-binding', 'restore bot binding is invalid');
    }
    if (rawBinding.mode !== 'same-bot' && rawBinding.mode !== 'replacement-bot') {
      return failure('invalid-bot-binding', 'restore bot binding mode is not supported');
    }
    if (!isValidBackupBotId(rawBinding.destinationBotId)) {
      return failure('invalid-bot-binding', 'destination bot id is invalid');
    }
    if (rawBinding.destinationBotName !== undefined && !isValidBackupBotName(rawBinding.destinationBotName)) {
      return failure('invalid-bot-binding', 'destination bot name is invalid');
    }
    if (sourceBotId === null) {
      return failure('invalid-bot-binding', 'source pack has no bot identity to bind');
    }
    if (rawBinding.mode === 'same-bot') {
      if (rawBinding.destinationBotId !== sourceBotId) {
        return failure('bot-id-mismatch', 'restore destination bot id differs from the pack bot id');
      }
    } else {
      if (sourceBotName === null || rawBinding.destinationBotName === undefined) {
        return failure('invalid-bot-binding', 'restoring into a new bot requires both bot names in the preview');
      }
      if (rawBinding.destinationBotId === sourceBotId) {
        return failure('bot-id-mismatch', 'replacement bot must have a different bot id');
      }
    }
    botBinding = Object.freeze({
      mode: rawBinding.mode,
      sourceBotId,
      sourceBotName,
      destinationBotId: rawBinding.destinationBotId,
      destinationBotName: rawBinding.destinationBotName ?? null,
      previewsBothNames: rawBinding.mode === 'replacement-bot',
    });
  }

  // --- exact payload inventory --------------------------------------------
  if (payload.length !== manifest.files.length) {
    return failure('inventory-mismatch', 'restore payload inventory count differs from the manifest');
  }
  let totalBytes = 0;
  for (const raw of payload) {
    if (!isPlainObject(raw) || !hasOnlyFields(raw, new Set(['path', 'bytes', 'sha256']))) {
      return failure('inventory-mismatch', 'restore payload entry is invalid');
    }
    const parsedPath = validatePortableRelativePath(raw.path);
    if (!parsedPath.ok) return failure('inventory-mismatch', 'restore payload path is invalid');
    if (typeof raw.bytes !== 'number' || !Number.isSafeInteger(raw.bytes) || raw.bytes < 0) {
      return failure('inventory-mismatch', 'restore payload size is invalid');
    }
    if (typeof raw.sha256 !== 'string' || !HASH_PATTERN.test(raw.sha256)) {
      return failure('inventory-mismatch', 'restore payload hash is invalid');
    }
    if (raw.bytes > RESTORE_MAX_FILE_BYTES) return failure('size-limit', 'restore payload file is too large');
    totalBytes += raw.bytes;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > RESTORE_MAX_TOTAL_BYTES) {
      return failure('size-limit', 'restore payload is too large');
    }
  }
  const inventory = verifyPayloadInventory(manifest.files, payload);
  if (!inventory.ok) return failure('inventory-mismatch', 'restore payload inventory does not match the manifest');

  // --- protected source paths ---------------------------------------------
  for (const file of manifest.files) {
    if (isProtectedRestorePath(file.path)) return failure('protected-source-path', 'restore source contains a protected path');
  }
  for (const path of manifest.missingOptional) {
    if (isProtectedRestorePath(path)) return failure('protected-source-path', 'restore source contains a protected absent path');
  }

  // --- destination root and protected roots --------------------------------
  const destinationSpelling = inspectLocalPathSpelling(request.destinationRoot);
  if (!destinationSpelling.ok) return failure('invalid-destination-root', 'restore destination root is invalid');
  if (destinationSpelling.value.segments.length === 0) {
    return failure('invalid-destination-root', 'restore destination root must have at least one path segment');
  }
  const destinationRoot = destinationSpelling.value.absolutePath;
  const protectedRoots: string[] = [];
  if (request.protectedDestinationRoots !== undefined) {
    if (!Array.isArray(request.protectedDestinationRoots) || request.protectedDestinationRoots.length > 64) {
      return failure('invalid-destination-root', 'protected destination roots are invalid');
    }
    for (const raw of request.protectedDestinationRoots) {
      const spelling = inspectLocalPathSpelling(raw);
      if (!spelling.ok) return failure('invalid-destination-root', 'protected destination root is invalid');
      if (lexicalPathsOverlap(destinationRoot, raw)) {
        return failure('protected-destination', 'restore destination overlaps a protected root');
      }
      protectedRoots.push(raw);
    }
  }

  // --- scope allowlist and selection ---------------------------------------
  const allowedScopes = normalizeList(request.allowedScopes, RESTORE_MAX_SCOPES);
  if (allowedScopes === null) return failure('scope-empty', 'restore scope allowlist is empty or invalid');

  const scope = request.scope;
  if (!isPlainObject(scope)) return failure('invalid-scope', 'restore scope is invalid');
  const scopeFields = Object.keys(scope);
  let selected: BackupFileEntry[];
  let normalizedScope: RestoreScope;
  if (scope.mode === 'full') {
    if (scopeFields.some((key) => key !== 'mode')) return failure('invalid-scope', 'full restore scope contains an unsupported field');
    selected = [...manifest.files];
    normalizedScope = Object.freeze({ mode: 'full' as const });
  } else if (scope.mode === 'partial') {
    if (scopeFields.some((key) => key !== 'mode' && key !== 'include')) {
      return failure('invalid-scope', 'partial restore scope contains an unsupported field');
    }
    const include = normalizeList(scope.include, RESTORE_MAX_SCOPES);
    if (include === null) return failure('invalid-scope', 'partial restore include list is invalid');
    selected = manifest.files.filter((file) => include.some((entry) => isWithinScope(file.path, entry)));
    if (selected.length === 0) return failure('empty-selection', 'partial restore selection is empty');
    normalizedScope = Object.freeze({ mode: 'partial' as const, include: Object.freeze(include) });
  } else {
    return failure('invalid-scope', 'restore scope mode is not supported');
  }
  if (selected.length > RESTORE_MAX_FILES) return failure('count-limit', 'restore selection contains too many files');
  for (const file of selected) {
    if (!allowedScopes.some((entry) => isWithinScope(file.path, entry))) {
      return failure('scope-not-allowed', 'restore selection is outside the allowed scope');
    }
  }

  // --- destination mappings ------------------------------------------------
  if (!Array.isArray(request.mappings) || request.mappings.length === 0 || request.mappings.length > RESTORE_MAX_MAPPINGS) {
    return failure('invalid-mapping', 'restore mappings are missing or invalid');
  }
  const mappings: Array<{ from: string; to: string }> = [];
  const fromAliases = new Set<string>();
  for (const raw of request.mappings) {
    if (!isPlainObject(raw) || !hasOnlyFields(raw, MAPPING_FIELDS)) {
      return failure('invalid-mapping', 'restore mapping is invalid');
    }
    const from = validatePortableRelativePath(raw.from);
    if (!from.ok) return failure('invalid-mapping', 'restore mapping source is invalid');
    if (!allowedScopes.some((entry) => isWithinScope(from.path, entry))) {
      return failure('invalid-mapping', 'restore mapping source is outside the allowed scope');
    }
    let to = '';
    if (raw.to !== '') {
      const parsedTo = validatePortableRelativePath(raw.to);
      if (!parsedTo.ok) return failure('invalid-mapping', 'restore mapping destination is invalid');
      to = parsedTo.path;
    }
    if (fromAliases.has(portablePathAliasKey(from.path))) {
      return failure('mapping-overlap', 'restore mappings contain a duplicate source prefix');
    }
    fromAliases.add(portablePathAliasKey(from.path));
    mappings.push({ from: from.path, to });
  }
  const mappingAliases = mappings.map((entry) => portablePathAliasKey(entry.from));
  for (let left = 0; left < mappingAliases.length; left += 1) {
    for (let right = left + 1; right < mappingAliases.length; right += 1) {
      if (isAliasPrefixOf(mappingAliases[left], mappingAliases[right]) ||
          isAliasPrefixOf(mappingAliases[right], mappingAliases[left])) {
        return failure('mapping-overlap', 'restore mappings contain overlapping source prefixes');
      }
    }
  }

  // --- destination inventory ----------------------------------------------
  const existing = new Map<string, DestinationEntry>();
  if (request.destinationInventory !== undefined) {
    if (!Array.isArray(request.destinationInventory) || request.destinationInventory.length > RESTORE_MAX_INVENTORY_ENTRIES) {
      return failure('destination-conflict', 'destination inventory is invalid');
    }
    for (const raw of request.destinationInventory) {
      if (!isPlainObject(raw) || !hasOnlyFields(raw, INVENTORY_FIELDS)) {
        return failure('destination-conflict', 'destination inventory entry is invalid');
      }
      const parsedPath = validatePortableRelativePath(raw.path);
      if (!parsedPath.ok) return failure('destination-conflict', 'destination inventory path is invalid');
      if (raw.kind !== 'file' && raw.kind !== 'directory') {
        return failure('destination-conflict', 'destination inventory kind is invalid');
      }
      if (raw.sha256 !== undefined && (typeof raw.sha256 !== 'string' || !HASH_PATTERN.test(raw.sha256))) {
        return failure('destination-conflict', 'destination inventory hash is invalid');
      }
      const alias = portablePathAliasKey(parsedPath.path);
      if (existing.has(alias)) return failure('destination-conflict', 'destination inventory contains a duplicate path alias');
      existing.set(alias, {
        path: parsedPath.path,
        kind: raw.kind,
        ...(raw.sha256 === undefined ? {} : { sha256: raw.sha256 }),
      });
    }
    // A destination inventory cannot describe a real tree if a file entry is
    // also an ancestor of another entry; implicit directories do not hide it.
    for (const alias of existing.keys()) {
      let separator = alias.lastIndexOf('/');
      while (separator > 0) {
        const ancestor = alias.slice(0, separator);
        if (existing.get(ancestor)?.kind === 'file') {
          return failure('destination-conflict', 'destination inventory places an entry below a file');
        }
        separator = ancestor.lastIndexOf('/');
      }
    }
  }

  // --- operations ----------------------------------------------------------
  const operations: RestoreFileOperation[] = [];
  const destinationAliases = new Set<string>();
  for (const file of selected) {
    const mapping = mappings.find((entry) => isWithinScope(file.path, entry.from));
    if (!mapping) return failure('mapping-uncovered', 'a selected file has no destination mapping');
    const mappedDestination = mapToDestination(file.path, mapping);
    if (mappedDestination === null) {
      return failure('mapping-uncovered', 'a selected file has no component-aligned destination mapping');
    }
    const parsedDestination = validatePortableRelativePath(mappedDestination);
    if (!parsedDestination.ok) return failure('invalid-mapping', 'restore mapping produced an invalid destination path');
    if (isProtectedRestorePath(parsedDestination.path)) {
      return failure('protected-destination', 'restore destination names a protected auth or Orca-managed path');
    }
    const alias = portablePathAliasKey(parsedDestination.path);
    if (destinationAliases.has(alias)) return failure('duplicate-destination', 'two restored files map to the same destination');
    destinationAliases.add(alias);

    const destinationPath = path.join(destinationRoot, ...parsedDestination.path.split('/'));
    const absolute = inspectLocalPathSpelling(destinationPath);
    if (!absolute.ok || !isLexicallyContained(destinationRoot, absolute.value.absolutePath)) {
      return failure('destination-conflict', 'restore destination escapes the destination root');
    }
    for (const protectedRoot of protectedRoots) {
      if (lexicalPathsOverlap(destinationPath, protectedRoot)) {
        return failure('protected-destination', 'restore destination overlaps a protected root');
      }
    }

    // A restored file cannot be an ancestor of any existing destination entry,
    // even when the intermediate directories are not listed in the inventory.
    for (const existingAlias of existing.keys()) {
      if (existingAlias !== alias && existingAlias.startsWith(`${alias}/`)) {
        return failure('destination-conflict', 'a restored file is an ancestor of an existing destination entry');
      }
    }

    const prior = existing.get(alias);
    if (prior && prior.kind === 'directory') {
      return failure('destination-conflict', 'a restored file collides with an existing directory');
    }
    let status: RestoreFileStatus;
    if (!prior) status = 'create';
    else if (prior.sha256 !== undefined && prior.sha256 === file.sha256) status = 'unchanged';
    else status = 'replace';

    operations.push(Object.freeze({
      sourcePath: file.path,
      destinationRelativePath: parsedDestination.path,
      destinationPath,
      bytes: file.bytes,
      sha256: file.sha256,
      status,
    }));
  }
  // A file-versus-directory collision among restored paths cannot exist on disk.
  const operationAliases = operations.map((operation) => portablePathAliasKey(operation.destinationRelativePath));
  for (let index = 0; index < operationAliases.length; index += 1) {
    for (let inner = index + 1; inner < operationAliases.length; inner += 1) {
      if (isAliasPrefixOf(operationAliases[index], operationAliases[inner]) ||
          isAliasPrefixOf(operationAliases[inner], operationAliases[index])) {
        return failure('destination-conflict', 'restored file paths contain a prefix collision');
      }
    }
  }
  // Existing destination files may not be ancestors of a restored file.
  for (const alias of operationAliases) {
    let separator = alias.lastIndexOf('/');
    while (separator > 0) {
      const ancestor = alias.slice(0, separator);
      const entry = existing.get(ancestor);
      if (entry?.kind === 'file') {
        return failure('destination-conflict', 'a restored file is nested below an existing file');
      }
      separator = ancestor.lastIndexOf('/');
    }
  }

  // --- absent markers ------------------------------------------------------
  // Markers are source paths, so they obey the same scope and mapping rules as
  // restored files; only their destination-space spelling is carried in the plan.
  // `manifest.missingOptional` is snapshot-wide metadata, so a partial restore
  // filters it to the active include scope (component-prefix over case/NFKC
  // aliases) instead of rejecting the whole plan over an unrelated optional path
  // that never becomes part of the selection. Manifest schema validation still
  // rejects malformed paths before this point, the allowed-scope boundary is
  // enforced below, and caller-supplied markers stay strictly scoped.
  const manifestMarkers = manifest.missingOptional.filter((sourcePath) =>
    normalizedScope.mode === 'full' ||
    normalizedScope.include.some((entry) => isWithinScope(sourcePath, entry)));
  const pendingMarkers: Array<{ sourcePath: string; origin: 'manifest' | 'request' }> =
    manifestMarkers.map((sourcePath) => ({ sourcePath, origin: 'manifest' as const }));
  if (request.absentMarkers !== undefined) {
    if (!Array.isArray(request.absentMarkers) || request.absentMarkers.length > RESTORE_MAX_ABSENT_MARKERS) {
      return failure('invalid-absent-marker', 'restore absent markers are invalid');
    }
    for (const raw of request.absentMarkers) {
      const parsedPath = validatePortableRelativePath(raw);
      if (!parsedPath.ok) return failure('invalid-absent-marker', 'restore absent marker path is invalid');
      if (isProtectedRestorePath(parsedPath.path)) {
        return failure('invalid-absent-marker', 'restore absent marker names a protected path');
      }
      pendingMarkers.push({ sourcePath: parsedPath.path, origin: 'request' as const });
    }
  }

  const absentMarkers: RestoreAbsentMarker[] = [];
  const absentAliases: string[] = [];
  const absentSeen = new Set<string>();
  for (const pending of pendingMarkers) {
    if (!allowedScopes.some((entry) => isWithinScope(pending.sourcePath, entry))) {
      return failure('invalid-absent-marker', 'restore absent marker is outside the allowed scope');
    }
    if (normalizedScope.mode === 'partial' &&
        !normalizedScope.include.some((entry) => isWithinScope(pending.sourcePath, entry))) {
      return failure('invalid-absent-marker', 'restore absent marker is outside the active partial scope');
    }
    const markerMapping = mappings.find((entry) => isWithinScope(pending.sourcePath, entry.from));
    if (!markerMapping) return failure('mapping-uncovered', 'an absent marker has no destination mapping');
    const mappedRelativePath = mapToDestination(pending.sourcePath, markerMapping);
    if (mappedRelativePath === null) {
      return failure('mapping-uncovered', 'an absent marker has no component-aligned destination mapping');
    }
    const parsedMapped = validatePortableRelativePath(mappedRelativePath);
    if (!parsedMapped.ok) return failure('invalid-absent-marker', 'an absent marker maps to an invalid destination path');
    if (isProtectedRestorePath(parsedMapped.path)) {
      return failure('protected-destination', 'an absent marker maps to a protected destination path');
    }
    const markerAbsolutePath = path.join(destinationRoot, ...parsedMapped.path.split('/'));
    const markerSpelling = inspectLocalPathSpelling(markerAbsolutePath);
    if (!markerSpelling.ok || !isLexicallyContained(destinationRoot, markerSpelling.value.absolutePath)) {
      return failure('invalid-absent-marker', 'an absent marker maps outside the destination root');
    }
    for (const protectedRoot of protectedRoots) {
      if (lexicalPathsOverlap(markerAbsolutePath, protectedRoot)) {
        return failure('protected-destination', 'an absent marker maps onto a protected root');
      }
    }
    const markerAlias = portablePathAliasKey(parsedMapped.path);
    if (absentSeen.has(markerAlias)) {
      return failure('invalid-absent-marker', 'restore absent markers contain a duplicate path');
    }
    absentSeen.add(markerAlias);
    absentAliases.push(markerAlias);
    absentMarkers.push(Object.freeze({ path: parsedMapped.path, origin: pending.origin }));
  }

  for (const markerAlias of absentAliases) {
    for (const operationAlias of operationAliases) {
      if (isAliasPrefixOf(markerAlias, operationAlias) || isAliasPrefixOf(operationAlias, markerAlias)) {
        return failure('absent-marker-conflict', 'an absent marker collides with a restored destination path');
      }
    }
  }
  for (let left = 0; left < absentAliases.length; left += 1) {
    for (let right = left + 1; right < absentAliases.length; right += 1) {
      if (isAliasPrefixOf(absentAliases[left], absentAliases[right]) ||
          isAliasPrefixOf(absentAliases[right], absentAliases[left])) {
        return failure('absent-marker-conflict', 'absent markers contain a prefix collision');
      }
    }
  }

  // --- preview and binding -------------------------------------------------
  const bytes = operations.reduce((sum, operation) => sum + operation.bytes, 0);
  const preview: RestorePreview = Object.freeze({
    fileCount: operations.length,
    createCount: operations.filter((operation) => operation.status === 'create').length,
    replaceCount: operations.filter((operation) => operation.status === 'replace').length,
    unchangedCount: operations.filter((operation) => operation.status === 'unchanged').length,
    bytes,
    files: Object.freeze(operations),
    sourceConsistency: manifest.consistency,
    sourcePartial: manifest.consistency === 'partial',
    sourceOmissions: manifest.omissions,
  });
  const destinationInventoryBinding = [...existing.values()]
    .map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      sha256: entry.sha256 ?? null,
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const binding = stableStringify({
    schemaVersion: RESTORE_PLAN_SCHEMA_VERSION,
    backupId: manifest.backupId,
    sourceDigest,
    revision: request.expectedRevision,
    scope: normalizedScope,
    destinationRoot,
    sourceBotId,
    sourceBotName,
    botBinding,
    operations: operations.map((operation) => ({
      sourcePath: operation.sourcePath,
      destinationRelativePath: operation.destinationRelativePath,
      bytes: operation.bytes,
      sha256: operation.sha256,
      status: operation.status,
    })),
    destinationInventory: destinationInventoryBinding,
    absentMarkers: absentMarkers.map((marker) => marker.path),
  });
  const fingerprint = sha256Hex(binding);

  const plan: RestorePlan = Object.freeze({
    schemaVersion: RESTORE_PLAN_SCHEMA_VERSION,
    backupId: manifest.backupId,
    category: manifest.category,
    sourceDigest,
    manifestCreatedAt: manifest.createdAt,
    revision: request.expectedRevision,
    scope: normalizedScope,
    destinationRoot,
    preview,
    operations: preview.files,
    absentMarkers: Object.freeze(absentMarkers),
    steps: TRANSACTION_STEPS,
    sourceBotId,
    sourceBotName,
    botBinding,
    fingerprint,
    requiresOwnerConfirm: true,
  });
  return { ok: true, plan };
}

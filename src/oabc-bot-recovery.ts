// OABC B2 (a3a) bot write recovery: verified checkpoints, fresh checkpoints, named and alternate recovery.
import {
  createBotTouchedPack,
  isBackupExcludedPath,
  isOabcReservedEntryName,
  openVerifiedBackupReader,
  readVerifiedBackupFile,
  reverifyLocalCopyUnderLock,
  scanSecretPathLabel,
  validatePortableRelativePath,
  verifyBackupSnapshot,
  type BackupCategory,
  type BackupManifest,
  type BackupRootCapability,
  type SecretApprovalRecord,
  type VerifiedLocalCopy,
} from './oabc-backup';
import { planVerifiedRestore, type RestoreBotBinding, type RestoreMapping } from './oabc-backup-restore';
import type { LockLease } from './oabc-locks';
import { resolveLocalRoot } from './oabc-path-guard';
import { OABC_BUSY_TEXT } from './oabc-write';
import {
  OABC_WRITE_CONFLICT_TEXT,
  OABC_WRITE_HELPER_UNAVAILABLE_TEXT,
  OABC_WRITE_PATH_UNSUPPORTED_TEXT,
  OABC_WRITE_UNTOUCHED_TEXT,
  executeOabcWriteTransaction,
  isValidOabcHRelativePath,
  oabcManifestKeyForPath,
  preflightOabcSwapHelper,
  preflightOabcWritePaths,
  readOabcMarker,
  readState,
  runOabcSwapHelper,
  writeOutcome,
  type OabcBotWriteHooks,
  type OabcCheckpointInfo,
  type OabcExpectedLeaf,
  type OabcMarker,
  type OabcObservedLeaf,
  type OabcSwapHelperRunner,
  type OabcTransactionChange,
  type OabcVerifyChange,
  type OabcWriteOutcome,
} from './oabc-bot-write';

export interface OabcVerifiedCheckpoint {
  readonly backupId: string;
  readonly manifestSha256: string;
  readonly manifest: BackupManifest;
  readonly verifiedCopy: VerifiedLocalCopy;
}
export interface OabcPackRef {
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly manifestSha256: string;
}
type OabcVerifyFailure = { readonly ok: false; readonly reason: string; readonly message: string; readonly code?: string };
export async function verifyOabcCheckpointUnderLock(options: {
  readonly capability: BackupRootCapability;
  readonly backupId: string;
  readonly manifestSha256?: string;
  readonly operationLock: LockLease;
}): Promise<{ readonly ok: true; readonly checkpoint: OabcVerifiedCheckpoint } | OabcVerifyFailure> {
  try {
    if (!options || await options.operationLock.assertOwned() !== true) {
      return { ok: false, reason: 'lock-not-owned', message: 'operation lock is not owned' };
    }
    const verified = await verifyBackupSnapshot({
      capability: options.capability,
      category: 'pre-change',
      backupId: options.backupId,
    });
    if (!verified.ok) return { ok: false, reason: verified.reason, message: verified.message };
    if (options.manifestSha256 !== undefined && verified.manifestSha256 !== options.manifestSha256) {
      return { ok: false, reason: 'manifest-digest-mismatch', message: 'checkpoint digest does not match' };
    }
    if (await options.operationLock.assertOwned() !== true) {
      return { ok: false, reason: 'lock-not-owned', message: 'operation lock was lost during verification' };
    }
    const checkpoint: OabcVerifiedCheckpoint = {
      backupId: verified.manifest.backupId,
      manifestSha256: verified.manifestSha256,
      manifest: verified.manifest,
      verifiedCopy: verified.verifiedCopy,
    };
    return { ok: true, checkpoint };
  } catch {
    return { ok: false, reason: 'verify-failed', message: 'checkpoint could not be verified' };
  }
}
export async function verifyOabcPackUnderLock(options: {
  readonly capability: BackupRootCapability;
  readonly pack: OabcPackRef;
  readonly operationLock: LockLease;
}): Promise<{ readonly ok: true; readonly checkpoint: OabcVerifiedCheckpoint } | OabcVerifyFailure> {
  try {
    if (!options || !options.pack || await options.operationLock.assertOwned() !== true) {
      return { ok: false, reason: 'lock-not-owned', message: 'operation lock is not owned' };
    }
    const verified = await verifyBackupSnapshot({
      capability: options.capability,
      category: options.pack.category,
      backupId: options.pack.backupId,
    });
    if (!verified.ok) return { ok: false, reason: verified.reason, message: verified.message };
    if (verified.manifestSha256 !== options.pack.manifestSha256) {
      return { ok: false, reason: 'manifest-digest-mismatch', message: 'pack digest does not match' };
    }
    if (await options.operationLock.assertOwned() !== true) {
      return { ok: false, reason: 'lock-not-owned', message: 'operation lock was lost during verification' };
    }
    const checkpoint: OabcVerifiedCheckpoint = {
      backupId: verified.manifest.backupId,
      manifestSha256: verified.manifestSha256,
      manifest: verified.manifest,
      verifiedCopy: verified.verifiedCopy,
    };
    return { ok: true, checkpoint };
  } catch {
    return { ok: false, reason: 'verify-failed', message: 'pack could not be verified' };
  }
}
export interface OabcFreshCheckpointOptions {
  readonly capability: BackupRootCapability;
  readonly homeRoot: string;
  readonly botId: string;
  readonly botName?: string;
  readonly approvals?: readonly SecretApprovalRecord[];
  readonly backupId: string;
  readonly touchedPaths: readonly string[];
  readonly now?: () => number;
  readonly operationLock: LockLease;
}
export type OabcFreshCheckpointResult =
  | {
    readonly ok: true;
    readonly checkpoint: OabcVerifiedCheckpoint;
    readonly states: ReadonlyMap<string, OabcObservedLeaf>;
  }
  | OabcVerifyFailure;
export async function createOabcFreshCheckpoint(
  options: OabcFreshCheckpointOptions,
): Promise<OabcFreshCheckpointResult> {
  try {
    if (await options.operationLock.assertOwned() !== true) {
      return { ok: false, reason: 'lock-not-owned', message: 'operation lock is not owned' };
    }
  } catch {
    return { ok: false, reason: 'lock-not-owned', message: 'operation lock is not owned' };
  }
  const rootResult = resolveLocalRoot(options.homeRoot, { mustExist: true, rejectLinkInAncestors: true });
  if (!rootResult.ok) return { ok: false, reason: 'home-invalid', message: 'bot home is not usable' };
  const root = rootResult.realPath;
  const touched = [...new Set(options.touchedPaths)].sort();
  if (touched.length === 0) return { ok: false, reason: 'empty-touched-set', message: 'a checkpoint needs a touched path' };
  for (const relative of touched) {
    const parsed = validatePortableRelativePath(relative);
    if (!parsed.ok || !isValidOabcHRelativePath(relative)) {
      return { ok: false, reason: 'file-path', message: 'touched path is not supported' };
    }
    if (scanSecretPathLabel(relative).matched) {
      return { ok: false, reason: 'detected-secret', message: 'touched path appears to contain secret material' };
    }
    if (isBackupExcludedPath(relative) || relative.split('/').some((segment) => isOabcReservedEntryName(segment))) {
      return { ok: false, reason: 'forbidden-path', message: 'touched path is excluded from bot packs' };
    }
  }
  const files: string[] = [];
  const missingOptional: string[] = [];
  const states = new Map<string, OabcObservedLeaf>();
  for (const relative of touched) {
    const state = await readState(root, relative);
    states.set(relative, state);
    if (state.kind === 'file') files.push(relative);
    else if (state.kind === 'absent') missingOptional.push(relative);
    else return { ok: false, reason: 'touched-unproven', message: 'touched path state could not be proven' };
  }
  const created = await createBotTouchedPack({
    capability: options.capability,
    homeRoot: root,
    botId: options.botId,
    ...(options.botName !== undefined ? { botName: options.botName } : {}),
    category: 'pre-change',
    reason: 'pre-change',
    backupId: options.backupId,
    createdAt: new Date((options.now ?? Date.now)()).toISOString(),
    approvals: options.approvals ?? [],
    files,
    missingOptional,
  });
  if (!created.ok) {
    return { ok: false, code: created.code, reason: created.reason, message: created.message };
  }
  if (created.category !== 'pre-change' || created.backupId !== options.backupId) {
    return { ok: false, reason: 'checkpoint-identity', message: 'fresh checkpoint identity is invalid' };
  }
  const verified = await verifyOabcCheckpointUnderLock({
    capability: options.capability,
    backupId: options.backupId,
    manifestSha256: created.manifestSha256,
    operationLock: options.operationLock,
  });
  if (!verified.ok) return verified;
  if (verified.checkpoint.manifest.botId !== options.botId) {
    return { ok: false, reason: 'bot-id-mismatch', message: 'fresh checkpoint belongs to another bot' };
  }
  const manifestFiles = verified.checkpoint.manifest.files.map((entry) => entry.path).sort();
  const manifestMissing = [...verified.checkpoint.manifest.missingOptional].sort();
  if (manifestFiles.length !== files.length || manifestMissing.length !== missingOptional.length
    || manifestFiles.some((entry, index) => entry !== files[index])
    || manifestMissing.some((entry, index) => entry !== missingOptional[index])) {
    return { ok: false, reason: 'checkpoint-inventory', message: 'fresh checkpoint inventory does not match' };
  }
  return { ok: true, checkpoint: verified.checkpoint, states };
}

function confirmedMatchesObserved(expected: OabcExpectedLeaf, observed: OabcObservedLeaf): boolean {
  if (expected.kind === 'absent') return observed.kind === 'absent';
  return observed.kind === 'file' && observed.bytes === expected.bytes
    && observed.sha256 === expected.sha256 && observed.identity === expected.identity;
}
function confirmedMatchesFreshManifest(manifest: BackupManifest, expected: OabcExpectedLeaf, pathName: string): boolean {
  const file = manifest.files.find((entry) => entry.path === pathName);
  if (expected.kind === 'absent') return !file && manifest.missingOptional.includes(pathName);
  return file !== undefined && file.bytes === expected.bytes && file.sha256 === expected.sha256;
}
function recoveryCheckpointFor(
  original: OabcVerifiedCheckpoint | null,
  fresh: OabcVerifiedCheckpoint,
  pathName: string,
): { readonly checkpoint: OabcCheckpointInfo; readonly key: string } | null {
  if (original) {
    const originalKey = oabcManifestKeyForPath(original.manifest, pathName);
    if (originalKey) {
      const checkpoint: OabcCheckpointInfo = {
        backupId: original.backupId,
        manifestSha256: original.manifestSha256,
        filesCount: original.manifest.files.length,
        missingOptionalCount: original.manifest.missingOptional.length,
      };
      return { checkpoint, key: originalKey.key };
    }
  }
  const freshKey = oabcManifestKeyForPath(fresh.manifest, pathName);
  if (!freshKey) return null;
  const checkpoint: OabcCheckpointInfo = {
    backupId: fresh.backupId,
    manifestSha256: fresh.manifestSha256,
    filesCount: fresh.manifest.files.length,
    missingOptionalCount: fresh.manifest.missingOptional.length,
  };
  return { checkpoint, key: freshKey.key };
}
export interface OabcRecoverySelection {
  readonly restorePaths?: readonly string[];
  readonly removePaths?: readonly string[];
}
export interface OabcRecoverySource {
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly manifestSha256: string;
}
export interface OabcRecoveryTarget {
  readonly mappings: readonly RestoreMapping[];
  readonly botBinding: RestoreBotBinding;
}
export interface OabcConfirmedDestination {
  readonly path: string;
  readonly expected: OabcExpectedLeaf;
}
export interface OabcRecoveryOptions {
  readonly dataDir: string;
  readonly homeRoot: string;
  readonly botId: string;
  readonly botName?: string;
  readonly capability: BackupRootCapability;
  readonly operationLock: LockLease;
  readonly mode: 'named' | 'other';
  readonly source?: OabcRecoverySource;
  readonly target?: OabcRecoveryTarget;
  readonly selection: OabcRecoverySelection;
  readonly confirmedDestinations: readonly OabcConfirmedDestination[];
  readonly approvals?: readonly SecretApprovalRecord[];
  readonly freshBackupId: string;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly runner?: OabcSwapHelperRunner;
  readonly hooks?: OabcBotWriteHooks;
}
export async function executeOabcRecovery(options: OabcRecoveryOptions): Promise<OabcWriteOutcome> {
  const markerState = await readOabcMarker(options.dataDir, options.botId);
  if (markerState.status === 'invalid-bot-id' || markerState.status === 'unsafe') {
    return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'marker-unsafe');
  }
  if (markerState.status === 'absent') {
    return writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, 'marker-absent');
  }
  const marker: OabcMarker | null = markerState.status === 'present' ? markerState.marker : null;
  if (options.mode === 'named' && markerState.status !== 'present') {
    return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'marker-unreadable');
  }
  try {
    if (await options.operationLock.assertOwned() !== true) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'lock-not-owned');
    }
  } catch {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'lock-not-owned');
  }
  const restorePaths = [...new Set(options.selection.restorePaths ?? [])].sort();
  const removePaths = [...new Set(options.selection.removePaths ?? [])].sort();
  for (const relative of [...restorePaths, ...removePaths]) {
    if (!validatePortableRelativePath(relative).ok) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'invalid-selection');
    }
  }
  if (options.mode !== 'named' && removePaths.length > 0) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'removal-not-offered');
  }
  if (options.mode === 'other' && !options.target) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'target-mapping-required');
  }
  const originalRef = markerState.status === 'present' ? markerState.checkpoint : null;
  let originalCheckpoint: OabcVerifiedCheckpoint | null = null;
  if (originalRef) {
    const verified = await verifyOabcCheckpointUnderLock({
      capability: options.capability,
      backupId: originalRef.backupId,
      manifestSha256: originalRef.manifestSha256,
      operationLock: options.operationLock,
    });
    if (verified.ok) originalCheckpoint = verified.checkpoint;
    else if (verified.reason === 'lock-not-owned') {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'lock-not-owned');
    }
  }
  if (options.mode === 'named' && !originalCheckpoint) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'checkpoint-unreadable');
  }
  if (originalCheckpoint && originalCheckpoint.manifest.botId !== options.botId) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'original-bot-mismatch');
  }
  let sourceCheckpoint: OabcVerifiedCheckpoint;
  if (options.mode === 'named') {
    sourceCheckpoint = originalCheckpoint!;
  } else {
    if (!options.source) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'source-required');
    }
    const verified = await verifyOabcPackUnderLock({
      capability: options.capability,
      pack: options.source,
      operationLock: options.operationLock,
    });
    if (!verified.ok) {
      const reason = verified.reason === 'lock-not-owned' ? 'lock-not-owned' : 'source-unreadable';
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, reason);
    }
    sourceCheckpoint = verified.checkpoint;
  }
  if (restorePaths.length === 0 && removePaths.length === 0) {
    return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'empty-selection');
  }
  const rootResult = resolveLocalRoot(options.homeRoot, { mustExist: true, rejectLinkInAncestors: true });
  if (!rootResult.ok) {
    return writeOutcome('path-unsupported', [], marker, OABC_WRITE_PATH_UNSUPPORTED_TEXT, 'home-invalid');
  }
  const destinationRoot = rootResult.realPath;
  const touched = [...new Set([...restorePaths, ...removePaths])].sort();
  const removalOnly = restorePaths.length === 0;
  const planFull = removalOnly && sourceCheckpoint.manifest.files.length === 0;
  const planDummy = removalOnly && !planFull ? sourceCheckpoint.manifest.files[0].path : null;
  const planInclude = planDummy === null ? touched : [...new Set([...touched, planDummy])].sort();
  const planPaths = planFull ? [...new Set([...sourceCheckpoint.manifest.missingOptional, ...touched])].sort() : planInclude;
  const mappings: readonly RestoreMapping[] = options.mode === 'other'
    ? options.target!.mappings
    : planPaths.map((entry) => ({ from: entry, to: entry }));
  const botBinding: RestoreBotBinding = options.mode === 'other'
    ? options.target!.botBinding
    : { mode: 'same-bot', destinationBotId: options.botId };
  const planned = planVerifiedRestore({
    source: { localCopy: sourceCheckpoint.verifiedCopy },
    scope: planFull ? { mode: 'full' } : { mode: 'partial', include: planInclude },
    allowedScopes: planPaths,
    destinationRoot,
    mappings,
    expectedRevision: 'recovery-1',
    currentRevision: 'recovery-1',
    botBinding,
  });
  if (!planned.ok) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, `restore-plan-${planned.reason}`);
  }
  if (planned.plan.botBinding?.destinationBotId !== options.botId) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'restore-plan-destination-mismatch');
  }
  const operationsBySource = new Map(planned.plan.operations.map((entry) => [entry.sourcePath, entry]));
  for (const relative of restorePaths) {
    if (!operationsBySource.has(relative)) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'restore-path-not-in-pack');
    }
  }
  for (const relative of removePaths) {
    if (!planned.plan.absentMarkers.some((entry) => entry.path === relative && entry.origin === 'manifest')) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'removal-absence-not-proven');
    }
  }
  const restoreDestinations = new Map<string, string>();
  for (const relative of restorePaths) restoreDestinations.set(relative, operationsBySource.get(relative)!.destinationRelativePath);
  const touchedDestinationPaths = [...new Set([...restoreDestinations.values(), ...removePaths])].sort();
  if (originalCheckpoint) {
    const pre = preflightOabcWritePaths({
      homeRoot: destinationRoot,
      paths: touchedDestinationPaths,
      backupId: originalCheckpoint.backupId,
      filesCount: originalCheckpoint.manifest.files.length,
      missingOptionalCount: originalCheckpoint.manifest.missingOptional.length,
    });
    if (!pre.ok) return writeOutcome('path-unsupported', [], marker, OABC_WRITE_PATH_UNSUPPORTED_TEXT, pre.reason);
  }
  const freshPreflight = preflightOabcWritePaths({
    homeRoot: destinationRoot,
    paths: touchedDestinationPaths,
    backupId: options.freshBackupId,
    filesCount: Math.max(1, touchedDestinationPaths.length),
    missingOptionalCount: Math.max(1, touchedDestinationPaths.length),
  });
  if (!freshPreflight.ok) {
    return writeOutcome('path-unsupported', [], marker, OABC_WRITE_PATH_UNSUPPORTED_TEXT, freshPreflight.reason);
  }
  const confirmed = new Map<string, OabcExpectedLeaf>();
  if (!Array.isArray(options.confirmedDestinations)) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'confirmed-destination-invalid');
  }
  for (const entry of options.confirmedDestinations) {
    const leaf = entry?.expected;
    if (!entry || typeof entry.path !== 'string' || !validatePortableRelativePath(entry.path).ok || confirmed.has(entry.path)) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'confirmed-destination-invalid');
    }
    if (!leaf || (leaf.kind !== 'file' && leaf.kind !== 'absent') || (leaf.kind === 'file'
      && (typeof leaf.bytes !== 'number' || typeof leaf.sha256 !== 'string' || typeof leaf.identity !== 'string' || !leaf.identity))) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'confirmed-destination-invalid');
    }
    confirmed.set(entry.path, leaf);
  }
  for (const relative of touchedDestinationPaths) {
    const expected = confirmed.get(relative);
    if (!expected) return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'confirmed-destination-required');
    const observed = await readState(destinationRoot, relative);
    if (!confirmedMatchesObserved(expected, observed)) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'precondition');
    }
  }
  const verifyRecoveryProof = async (
    pathName: string,
    action: 'write' | 'remove',
    freshProof?: OabcVerifiedCheckpoint,
  ): Promise<string | null> => {
    const proof = action === 'remove' ? originalCheckpoint : sourceCheckpoint;
    if (!proof || (action === 'remove' && !proof.manifest.missingOptional.includes(pathName))) {
      return 'absence-proof-missing';
    }
    const proofs = freshProof ? [proof, freshProof] : [proof];
    for (const current of proofs) {
      const verified = await reverifyLocalCopyUnderLock({
        capability: options.capability,
        localCopy: current.verifiedCopy,
        operationLock: options.operationLock,
      });
      if (!verified.ok) {
        return verified.reason === 'lock-not-owned' ? 'lock-not-owned' : `verify-${verified.reason}`;
      }
      if (verified.verifiedCopy.backupId !== current.backupId
        || verified.verifiedCopy.manifestSha256 !== current.manifestSha256
        || (action === 'remove' && current === proof && !verified.verifiedCopy.manifest.missingOptional.includes(pathName))) {
        return current === proof ? 'absence-proof-mismatch' : 'fresh-proof-mismatch';
      }
    }
    return null;
  };
  for (const relative of touchedDestinationPaths) {
    const reason = await verifyRecoveryProof(relative, removePaths.includes(relative) ? 'remove' : 'write');
    if (reason !== null) return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, reason);
  }
  const helperPreflight = await preflightOabcSwapHelper({
    runner: options.runner ?? runOabcSwapHelper, homeRoot: destinationRoot,
  });
  if (!helperPreflight.ok) {
    return writeOutcome('helper-unavailable', [], marker, OABC_WRITE_HELPER_UNAVAILABLE_TEXT, helperPreflight.reason);
  }
  const preparedHelper = helperPreflight.prepared;
  const opened = await openVerifiedBackupReader({
    capability: options.capability,
    localCopy: sourceCheckpoint.verifiedCopy,
    operationLock: options.operationLock,
  });
  if (!opened.ok) return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'source-open-failed');
  try {
    const restoreBytes = new Map<string, Buffer>();
    for (const relative of restorePaths) {
      const read = await readVerifiedBackupFile(opened.reader, relative);
      if (!read.ok) return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'source-read-failed');
      restoreBytes.set(relative, read.bytes);
    }
    const freshResult = await createOabcFreshCheckpoint({
      capability: options.capability,
      homeRoot: options.homeRoot,
      botId: options.botId,
      ...(options.botName !== undefined ? { botName: options.botName } : {}),
      approvals: options.approvals,
      backupId: options.freshBackupId,
      touchedPaths: touchedDestinationPaths,
      now: options.now,
      operationLock: options.operationLock,
    });
    if (!freshResult.ok) {
      if (freshResult.code === 'LOCKED' || freshResult.code === 'LOCK_TIMEOUT') {
        return writeOutcome('busy', [], marker, OABC_BUSY_TEXT, `checkpoint-${freshResult.reason}`);
      }
      if (freshResult.reason === 'lock-not-owned') {
        return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'lock-not-owned');
      }
      return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, `checkpoint-${freshResult.reason}`);
    }
    const fresh = freshResult.checkpoint;
    for (const relative of touchedDestinationPaths) {
      const expected = confirmed.get(relative)!;
      if (!confirmedMatchesFreshManifest(fresh.manifest, expected, relative)) {
        return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'fresh-manifest-mismatch');
      }
    }
    const changes: OabcTransactionChange[] = [];
    for (const relative of restorePaths) {
      const destinationPath = restoreDestinations.get(relative)!;
      const expectedCurrent = confirmed.get(destinationPath);
      if (!expectedCurrent) {
        return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'confirmed-destination-missing');
      }
      const slot = recoveryCheckpointFor(originalCheckpoint, fresh, destinationPath);
      if (!slot) return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'kept-key-missing');
      changes.push({
        path: destinationPath,
        action: 'write',
        bytes: restoreBytes.get(relative)!,
        expectedCurrent,
        checkpoint: slot.checkpoint,
        key: slot.key,
      });
    }
    for (const relative of removePaths) {
      const expectedCurrent = confirmed.get(relative);
      if (!expectedCurrent) {
        return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'confirmed-destination-missing');
      }
      const slot = recoveryCheckpointFor(originalCheckpoint, fresh, relative);
      if (!slot) return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'kept-key-missing');
      changes.push({
        path: relative,
        action: 'remove',
        bytes: Buffer.alloc(0),
        expectedCurrent,
        checkpoint: slot.checkpoint,
        key: slot.key,
      });
    }
    const verifyChange: OabcVerifyChange = async (change) => {
      const remove = change.action === 'remove';
      const reason = await verifyRecoveryProof(change.path, remove ? 'remove' : 'write', remove ? fresh : undefined);
      return reason === null ? { ok: true } : { ok: false, reason };
    };
    return await executeOabcWriteTransaction({
      dataDir: options.dataDir,
      homeRoot: options.homeRoot,
      botId: options.botId,
      markerMode: 'preserve',
      changes,
      ...(options.now ? { now: options.now } : {}),
      ...(options.uuid ? { uuid: options.uuid } : {}),
      runner: options.runner ?? runOabcSwapHelper,
      ...(preparedHelper ? { preparedHelper } : {}),
      ...(options.hooks ? { hooks: options.hooks } : {}),
      verifyChange,
    });
  } finally {
    opened.reader.close();
  }
}

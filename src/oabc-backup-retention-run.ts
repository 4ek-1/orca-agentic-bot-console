// OABC B2 (b3) retention runtime: settings-policy wrapper, locked pack prune
// and seven-day kept-version cleaner.
//
// The pure P1 planner remains in oabc-backup-retention.ts. This module adds
// only the machine-local settings policy wrapper and the Node-only mutation
// wrappers that run under the caller's B2 job lock lease. Prune reverifies
// every candidate under that lock immediately before each delete and stops
// without deleting on verification or lock failure. The cleaner unlinks an
// aged kept file only after a locked verified pack match, path guard and
// repeated identity/size/mtime checks; every difference keeps the file.

import { promises as fsp } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import {
  type BackupCategory,
  type BackupManifest,
  type BackupRootCapability,
  type VerifyBackupSnapshotResult,
  type VerifiedBackupReader,
  type VerifiedLocalCopy,
  isVerifiedLocalCopy,
  openVerifiedBackupReader,
  readVerifiedBackupFile,
  reverifyLocalCopyUnderLock,
  sha256Hex,
  verifyBackupSnapshot,
} from './oabc-backup';
import {
  OABC_KEPT_DIR_NAME,
  listOabcMarkers,
  parseOabcKeptRelativePath,
  resolveOabcKeptPath,
  type OabcKeptPathParts,
} from './oabc-bot-write';
import type { LockLease } from './oabc-locks';
import { checkContainedPath, resolveLocalRoot, runGuardedIo } from './oabc-path-guard';
import { inspectOabcWriteDir } from './oabc-write';
import {
  type ObservedRetentionSnapshot,
  type RetentionDecision,
  type RetentionPlanResult,
  type RetentionPolicy,
  createRetentionPolicy,
  planRetention,
} from './oabc-backup-retention';

const BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

// ---------------------------------------------------------------------------
// B2 (b3): settings retention policy wrapper, locked prune and cleaner
// ---------------------------------------------------------------------------

const RETENTION_PRE_CHANGE_DAYS = 7;
const RETENTION_PRE_CHANGE_PROTECTION_MS = RETENTION_PRE_CHANGE_DAYS * 24 * 60 * 60 * 1000;
export const OABC_CLEANER_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const OABC_CLEANER_KEEP_TEXT = 'อาจเป็นฉบับเดียวที่มีการแก้ล่าสุด';
const PRUNE_CATEGORIES: readonly BackupCategory[] = ['daily-bots', 'pre-change'];
const KEPT_CHECKPOINT_CATEGORY: BackupCategory = 'pre-change';

export interface SettingsRetentionPolicyInput {
  readonly retentionDays: number;
  readonly timeZone: string;
}

/** Settings policy: retentionDays drives daily days, 4 fixed Monday weeks, 7 pre-change days. */
export function createRetentionPolicyFromSettings(input: SettingsRetentionPolicyInput): RetentionPolicy {
  return createRetentionPolicy({
    timeZone: input.timeZone,
    dailyKeepDays: input.retentionDays,
    weeklyCheckpoints: 4,
    preChangeKeepDays: RETENTION_PRE_CHANGE_DAYS,
  });
}

export interface SettingsRetentionPlanInput {
  readonly retentionDays: number;
  readonly timeZone: string;
  readonly now: string;
  readonly observed: readonly ObservedRetentionSnapshot[];
  readonly markerReferences?: readonly string[];
  readonly markerReferenceUnknown?: boolean;
}

function withReferencedProtection(
  snapshot: ObservedRetentionSnapshot,
  markerReferences: ReadonlySet<string>,
  markerReferenceUnknown: boolean,
  nowMs: number,
): ObservedRetentionSnapshot {
  let referenced = markerReferenceUnknown || markerReferences.has(snapshot.backupId);
  if (!referenced && snapshot.category === 'pre-change') {
    const createdAt = isVerifiedLocalCopy(snapshot.localCopy) ? snapshot.localCopy.manifest.createdAt : null;
    const createdAtMs = typeof createdAt === 'string' ? Date.parse(createdAt) : Number.NaN;
    referenced = Number.isFinite(createdAtMs) && Number.isFinite(nowMs)
      && nowMs - createdAtMs < RETENTION_PRE_CHANGE_PROTECTION_MS;
  }
  if (!referenced) return snapshot;
  const existing = snapshot.protection ?? [];
  if (existing.includes('referenced')) return snapshot;
  return { ...snapshot, protection: [...existing, 'referenced'] };
}

/**
 * Plans retention using the settings-derived policy and layers B2 protection:
 * marker-referenced packs, every pre-change pack under 7 days old (including
 * absent-only/partial checkpoints) and all candidates when a marker reference
 * is unknown. Partial copies never replace complete copies (planner rule).
 */
export function planRetentionFromSettings(input: SettingsRetentionPlanInput): RetentionPlanResult {
  const markerReferences = new Set(input.markerReferences ?? []);
  const markerReferenceUnknown = input.markerReferenceUnknown === true;
  const nowMs = Date.parse(input.now);
  const observed = input.observed.map((snapshot) => (
    withReferencedProtection(snapshot, markerReferences, markerReferenceUnknown, nowMs)
  ));
  const policy = createRetentionPolicyFromSettings({
    retentionDays: input.retentionDays,
    timeZone: input.timeZone,
  });
  return planRetention(policy, observed, { now: input.now });
}

export interface RetentionBotHome {
  readonly botId: string;
  readonly homeRoot: string;
}

interface ResolvedRetentionBot {
  readonly botId: string;
  readonly homeRoot: string;
}

interface RetentionMarkerState {
  readonly botIds: ReadonlySet<string>;
  readonly referencedBackups: ReadonlySet<string>;
  readonly unknownReference: boolean;
}

function resolveRetentionBots(
  bots: readonly RetentionBotHome[],
): { ok: true; bots: ResolvedRetentionBot[] } | { ok: false; reason: string } {
  if (!Array.isArray(bots)) return { ok: false, reason: 'invalid-bots' };
  const seenIds = new Set<string>();
  const seenHomes = new Set<string>();
  const resolved: ResolvedRetentionBot[] = [];
  for (const bot of bots) {
    if (!bot || typeof bot.botId !== 'string' || !bot.botId || typeof bot.homeRoot !== 'string') {
      return { ok: false, reason: 'invalid-bot' };
    }
    const root = resolveLocalRoot(bot.homeRoot, { mustExist: true, rejectLinkInAncestors: true });
    if (!root.ok || !root.isDirectory) return { ok: false, reason: 'invalid-bot-home' };
    const homeKey = process.platform === 'win32' ? root.realPath.toLowerCase() : root.realPath;
    if (seenIds.has(bot.botId) || seenHomes.has(homeKey)) return { ok: false, reason: 'duplicate-bot' };
    seenIds.add(bot.botId);
    seenHomes.add(homeKey);
    resolved.push({ botId: bot.botId, homeRoot: root.realPath });
  }
  return { ok: true, bots: resolved };
}

async function checkRetentionDiskSpace(root: string): Promise<{ ok: true } | { ok: false; code: 'full-disk' | 'disk-check-failed' }> {
  try {
    const stats = await fsp.statfs(root);
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(available)) return { ok: false, code: 'disk-check-failed' };
    return available > 0 ? { ok: true } : { ok: false, code: 'full-disk' };
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException).code === 'ENOSPC' ? 'full-disk' : 'disk-check-failed' };
  }
}

function isValidRetentionOptions(options: {
  dataDir?: unknown; capability?: { root?: unknown } | null; operationLock?: { assertOwned?: unknown } | null;
  bots?: unknown; now?: unknown;
}): boolean {
  return Boolean(options) && typeof options === 'object'
    && typeof options.dataDir === 'string' && options.dataDir.length > 0
    && Boolean(options.capability) && typeof options.capability?.root === 'string'
    && Boolean(options.operationLock) && typeof options.operationLock?.assertOwned === 'function'
    && Array.isArray(options.bots) && isValidIsoUtc(options.now);
}

/** Reads marker references fail-closed; null means oabc-write is unreadable/linked/unusable. */
async function readRetentionMarkerState(dataDir: string): Promise<RetentionMarkerState | null> {
  const listed = inspectOabcWriteDir(dataDir).ok ? await listOabcMarkers(dataDir) : null;
  if (!listed?.ok) return null;
  const botIds = new Set(listed.markers.flatMap((entry) => (entry.botId === null ? [] : [entry.botId])));
  const refs = listed.markers.flatMap((entry) => (entry.status === 'present' && entry.botId !== null ? [entry.checkpoint.backupId] : []));
  const unknownReference = listed.markers.some((entry) => entry.status !== 'present' || entry.botId === null);
  return { botIds, referencedBackups: new Set(refs), unknownReference };
}

function packIdCandidates(name: string): string[] {
  const candidates: string[] = [];
  for (let index = name.indexOf('--'); index >= 0; index = name.indexOf('--', index + 1)) {
    const candidate = name.slice(index + 2);
    if (BACKUP_ID_PATTERN.test(candidate) && !candidates.includes(candidate)) candidates.push(candidate);
  }
  return candidates.reverse();
}

interface PruneDiscovery {
  readonly observed: readonly ObservedRetentionSnapshot[];
  readonly copies: ReadonlyMap<string, VerifiedLocalCopy>;
}
interface PruneDiscoveryFailure {
  readonly ok: false;
  readonly reason: string;
  readonly category?: BackupCategory;
  readonly backupId?: string;
}

async function discoverRetentionSnapshots(
  capability: BackupRootCapability,
  lease: LockLease,
): Promise<{ ok: true; value: PruneDiscovery } | PruneDiscoveryFailure> {
  const observed: ObservedRetentionSnapshot[] = [];
  const copies = new Map<string, VerifiedLocalCopy>();
  for (const category of PRUNE_CATEGORIES) {
    const directory = path.join(capability.root, category);
    const guarded = checkContainedPath(directory, { approvedRoots: [capability.root], allowMissingLeaf: true });
    if (!guarded.ok) return { ok: false, reason: guarded.reason };
    if (!guarded.exists) continue;
    if (!guarded.isDirectory) return { ok: false, reason: 'not-directory' };
    let names: string[];
    try {
      names = await fsp.readdir(guarded.realPath);
    } catch {
      return { ok: false, reason: 'unreadable' };
    }
    for (const name of names.sort()) {
      const candidates = packIdCandidates(name);
      if (candidates.length === 0) return { ok: false, reason: 'unexpected-entry' };
      let verifiedOk: Extract<VerifyBackupSnapshotResult, { ok: true }> | null = null;
      let failureReason = 'not-a-pack';
      for (const backupId of candidates) {
        if (await lease.assertOwned() !== true) return { ok: false, reason: 'lock-not-owned' };
        const verified = await verifyBackupSnapshot({ capability, category, backupId });
        if (verified.ok) {
          verifiedOk = verified;
          break;
        }
        failureReason = verified.reason;
      }
      if (!verifiedOk) return { ok: false, reason: failureReason, category, backupId: candidates[0] };
      if (await lease.assertOwned() !== true) return { ok: false, reason: 'lock-not-owned' };
      const backupId = verifiedOk.manifest.backupId;
      observed.push({
        category,
        backupId,
        localCopy: verifiedOk.verifiedCopy,
        ...(category === 'pre-change' ? { scope: verifiedOk.manifest.botId ?? 'default' } : {}),
      });
      copies.set(`${category}\u0000${backupId}`, verifiedOk.verifiedCopy);
    }
  }
  return { ok: true, value: { observed, copies } };
}

async function pruneDirectoryHasFile(directory: string, approvedRoot: string): Promise<boolean> {
  let names: string[];
  try {
    names = await fsp.readdir(directory);
  } catch {
    return true;
  }
  for (const name of names) {
    const child = path.join(directory, name);
    const guarded = checkContainedPath(child, { approvedRoots: [approvedRoot] });
    if (!guarded.ok || !guarded.exists) return true;
    if (guarded.isDirectory) {
      if (await pruneDirectoryHasFile(guarded.realPath, approvedRoot)) return true;
      continue;
    }
    return true;
  }
  return false;
}

/** True when kept files exist under `checkpoint` or that cannot be disproved safely. */
async function keptFilesExistForCheckpoint(bots: readonly ResolvedRetentionBot[], checkpoint: string): Promise<boolean> {
  for (const bot of bots) {
    const keptRoot = path.join(bot.homeRoot, OABC_KEPT_DIR_NAME);
    const rootGuard = checkContainedPath(keptRoot, { approvedRoots: [bot.homeRoot], allowMissingLeaf: true });
    if (!rootGuard.ok) return true;
    if (!rootGuard.exists) continue;
    if (!rootGuard.isDirectory) return true;
    const checkpointPath = path.join(rootGuard.realPath, checkpoint);
    const checkpointGuard = checkContainedPath(checkpointPath, { approvedRoots: [bot.homeRoot], allowMissingLeaf: true });
    if (!checkpointGuard.ok) return true;
    if (!checkpointGuard.exists) continue;
    if (!checkpointGuard.isDirectory) return true;
    if (await pruneDirectoryHasFile(checkpointGuard.realPath, bot.homeRoot)) return true;
  }
  return false;
}

async function deleteVerifiedPackDirectory(directory: string, capabilityRoot: string): Promise<boolean> {
  const guarded = checkContainedPath(directory, { approvedRoots: [capabilityRoot] });
  if (!guarded.ok || !guarded.exists || !guarded.isDirectory) return false;
  let names: string[];
  try {
    names = await fsp.readdir(guarded.realPath);
  } catch {
    return false;
  }
  for (const name of names) {
    const child = path.join(guarded.realPath, name);
    const childGuard = checkContainedPath(child, { approvedRoots: [capabilityRoot] });
    if (!childGuard.ok || !childGuard.exists) return false;
    if (childGuard.isDirectory) {
      if (!(await deleteVerifiedPackDirectory(childGuard.realPath, capabilityRoot))) return false;
      continue;
    }
    try {
      const stats = await fsp.lstat(childGuard.realPath, { bigint: true });
      if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink > 1n) return false;
      await fsp.unlink(childGuard.realPath);
    } catch {
      return false;
    }
  }
  try {
    await fsp.rmdir(guarded.realPath);
  } catch {
    return false;
  }
  return true;
}
export type PruneRetentionCode =
  | 'ok'
  | 'invalid-input'
  | 'busy'
  | 'write-dir-unavailable'
  | 'full-disk'
  | 'disk-check-failed'
  | 'verification-failed'
  | 'plan-failed'
  | 'delete-failed';
export interface PruneDeletedPack {
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly botId: string | null;
}
export interface PruneSkippedCandidate {
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly reason: string;
}
export interface PruneFailedCandidate {
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly reason: string;
}
export interface PruneRetentionResult {
  readonly ok: boolean;
  readonly code: PruneRetentionCode;
  readonly reason: string | null;
  readonly deleted: readonly PruneDeletedPack[];
  readonly skipped: readonly PruneSkippedCandidate[];
  readonly failed: PruneFailedCandidate | null;
}
export interface PruneRetentionOptions {
  readonly dataDir: string;
  readonly capability: BackupRootCapability;
  readonly operationLock: LockLease;
  readonly bots: readonly RetentionBotHome[];
  readonly retentionDays: number;
  readonly timeZone: string;
  readonly now: string;
  readonly protection?: readonly PruneExplicitProtection[];
}
function pruneResult(
  code: PruneRetentionCode,
  reason: string | null,
  deleted: readonly PruneDeletedPack[] = [],
  skipped: readonly PruneSkippedCandidate[] = [],
  failed: PruneFailedCandidate | null = null,
): PruneRetentionResult {
  return { ok: code === 'ok', code, reason, deleted, skipped, failed };
}
function retentionCandidateCategory(decision: RetentionDecision): BackupCategory {
  return decision.category as BackupCategory;
}
/**
 * Prunes verified local retention candidates under the caller's B2 job lock.
 * Discovery verifies every daily/pre-change pack; any failure stops with no
 * deletion. Markers make a bot ineligible, kept files under an id protect that
 * pack, and full disk deletes nothing. Unknown owners are never pruned. All
 * candidates are kept-scanned and reverified before any delete, and each pack
 * is reverified against its sealed manifest immediately before its own delete;
 * any failure stops pruning without deleting that pack.
 */
export async function pruneRetention(options: PruneRetentionOptions): Promise<PruneRetentionResult> {
  if (!isValidRetentionOptions(options ?? {}) || typeof options.retentionDays !== 'number' || typeof options.timeZone !== 'string') {
    return pruneResult('invalid-input', 'invalid prune options');
  }
  if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned');
  const botsResult = resolveRetentionBots(options.bots);
  if (!botsResult.ok) return pruneResult('invalid-input', botsResult.reason);
  const space = await checkRetentionDiskSpace(options.capability.root);
  if (!space.ok) return pruneResult(space.code, space.code);
  const markers = await readRetentionMarkerState(options.dataDir);
  if (!markers) return pruneResult('write-dir-unavailable', 'oabc-write folder is not usable');
  const discovered = await discoverRetentionSnapshots(options.capability, options.operationLock);
  if (!discovered.ok) {
    const failed = discovered.category && discovered.backupId
      ? { category: discovered.category, backupId: discovered.backupId, reason: discovered.reason }
      : null;
    return pruneResult(discovered.reason === 'lock-not-owned' ? 'busy' : 'verification-failed', discovered.reason, [], [], failed);
  }
  const observed = applyExplicitProtection(discovered.value.observed, options.protection);
  if (!observed) return pruneResult('invalid-input', 'invalid explicit protection');
  const planned = planRetentionFromSettings({
    retentionDays: options.retentionDays,
    timeZone: options.timeZone,
    now: options.now,
    observed,
    markerReferences: [...markers.referencedBackups],
    markerReferenceUnknown: markers.unknownReference,
  });
  if (!planned.ok) return pruneResult('plan-failed', planned.reason);
  const skipped: PruneSkippedCandidate[] = [];
  const candidates: Array<{ decision: RetentionDecision; localCopy: VerifiedLocalCopy }> = [];
  for (const decision of planned.plan.autoPruneCandidates) {
    const category = retentionCandidateCategory(decision);
    if (decision.botId !== null && markers.botIds.has(decision.botId)) {
      skipped.push({ category, backupId: decision.backupId, reason: 'marker' });
      continue;
    }
    if (decision.botId === null && markers.botIds.size > 0) {
      skipped.push({ category, backupId: decision.backupId, reason: 'marker-bot-unknown' });
      continue;
    }
    if (decision.botId === null || !botsResult.bots.some((bot) => bot.botId === decision.botId)) {
      skipped.push({ category, backupId: decision.backupId, reason: 'owner-unknown' });
      continue;
    }
    if (await keptFilesExistForCheckpoint(botsResult.bots, decision.backupId)) {
      skipped.push({ category, backupId: decision.backupId, reason: 'kept-files' });
      continue;
    }
    const localCopy = discovered.value.copies.get(`${category}\u0000${decision.backupId}`);
    if (!localCopy) {
      const failed = { category, backupId: decision.backupId, reason: 'missing-verified-copy' };
      return pruneResult('verification-failed', 'missing-verified-copy', [], skipped, failed);
    }
    candidates.push({ decision, localCopy });
  }
  candidates.sort((left, right) => (
    Date.parse(left.localCopy.manifest.createdAt) - Date.parse(right.localCopy.manifest.createdAt)
  ));
  const deleted: PruneDeletedPack[] = [];
  const reverifiedCandidates: Array<{ decision: RetentionDecision; localCopy: VerifiedLocalCopy }> = [];
  for (const item of candidates) {
    const category = retentionCandidateCategory(item.decision);
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    const reverified = await reverifyLocalCopyUnderLock({
      capability: options.capability, localCopy: item.localCopy, operationLock: options.operationLock,
    });
    if (!reverified.ok) {
      return pruneResult('verification-failed', reverified.reason, deleted, skipped,
        { category, backupId: item.decision.backupId, reason: reverified.reason });
    }
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    reverifiedCandidates.push({ decision: item.decision, localCopy: reverified.verifiedCopy });
  }
  const readyToDelete: Array<{ decision: RetentionDecision; localCopy: VerifiedLocalCopy }> = [];
  for (const item of reverifiedCandidates) {
    const category = retentionCandidateCategory(item.decision);
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    if (await keptFilesExistForCheckpoint(botsResult.bots, item.decision.backupId)) {
      skipped.push({ category, backupId: item.decision.backupId, reason: 'kept-files' });
      continue;
    }
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    const reverified = await reverifyLocalCopyUnderLock({
      capability: options.capability, localCopy: item.localCopy, operationLock: options.operationLock,
    });
    if (!reverified.ok) {
      return pruneResult('verification-failed', reverified.reason, [], skipped,
        { category, backupId: item.decision.backupId, reason: reverified.reason });
    }
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    readyToDelete.push({ decision: item.decision, localCopy: reverified.verifiedCopy });
  }
  for (const item of readyToDelete) {
    const category = retentionCandidateCategory(item.decision);
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    const fresh = await reverifyLocalCopyUnderLock({
      capability: options.capability, localCopy: item.localCopy, operationLock: options.operationLock,
    });
    if (!fresh.ok) {
      return pruneResult('verification-failed', fresh.reason, deleted, skipped,
        { category, backupId: item.decision.backupId, reason: fresh.reason });
    }
    if (await options.operationLock.assertOwned() !== true) return pruneResult('busy', 'operation lock is not owned', deleted, skipped);
    let removed = false;
    try {
      removed = await deleteVerifiedPackDirectory(fresh.verifiedCopy.directory, options.capability.root);
    } catch {
      removed = false;
    }
    if (!removed) {
      return pruneResult('delete-failed', 'pack could not be deleted', deleted, skipped,
        { category, backupId: item.decision.backupId, reason: 'delete-failed' });
    }
    deleted.push({ category, backupId: item.decision.backupId, botId: item.decision.botId });
  }
  return pruneResult('ok', null, deleted, skipped);
}

// B2 (b3): Node-only seven-day kept-version cleaner
// ---------------------------------------------------------------------------

export interface CleanKeptVersionEntry {
  readonly botId: string;
  readonly keptPath: string;
  readonly originalPath: string | null;
  readonly reason: 'cleaner-deleted' | 'cleaner-keep';
}
export interface CleanKeptVersionsOptions {
  readonly dataDir: string;
  readonly capability: BackupRootCapability;
  readonly operationLock: LockLease;
  readonly bots: readonly RetentionBotHome[];
  readonly now: string;
}
export type CleanKeptVersionsCode = 'ok' | 'invalid-input' | 'busy' | 'write-dir-unavailable' | 'full-disk' | 'disk-check-failed';

export interface CleanKeptVersionsResult {
  readonly ok: boolean;
  readonly code: CleanKeptVersionsCode;
  readonly reason: string | null;
  readonly entries: readonly CleanKeptVersionEntry[];
  readonly deletedCount: number;
  readonly keptCount: number;
  readonly skippedMarker: boolean;
}
interface KeptCandidate {
  readonly bot: ResolvedRetentionBot;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly parts: OabcKeptPathParts;
  readonly stats: BigIntStats;
}
interface CleanerPack {
  readonly manifest: BackupManifest;
  readonly reader: VerifiedBackupReader;
}

function keptEntry(c: KeptCandidate, p: string | null, deleted: boolean): CleanKeptVersionEntry {
  return { botId: c.bot.botId, keptPath: c.relativePath, originalPath: p, reason: deleted ? 'cleaner-deleted' : 'cleaner-keep' };
}

function cleanerResult(code: CleanKeptVersionsCode, reason: string | null, entries: CleanKeptVersionEntry[], skippedMarker = false) {
  const deleted = entries.filter((entry) => entry.reason === 'cleaner-deleted').length;
  const counts = { entries, deletedCount: deleted, keptCount: entries.length - deleted, skippedMarker };
  return { ok: code === 'ok', code, reason: code === 'ok' ? null : reason ?? code, ...counts };
}

const isKeptFile = (s: BigIntStats | null): s is BigIntStats => s !== null && s.isFile() && !s.isSymbolicLink() && s.nlink === 1n;

function sameKeptStats(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

async function collectAgedKept(bot: ResolvedRetentionBot, nowMs: number): Promise<KeptCandidate[]> {
  const out: KeptCandidate[] = [];
  const cutoff = nowMs - OABC_CLEANER_AGE_MS;
  const queue: Array<[string, string, number]> = [[path.join(bot.homeRoot, OABC_KEPT_DIR_NAME), OABC_KEPT_DIR_NAME, 0]];
  while (queue.length > 0) {
    const [directory, relative, depth] = queue.shift()!;
    const guarded = checkContainedPath(directory, { approvedRoots: [bot.homeRoot], allowMissingLeaf: true });
    if (!guarded.ok || !guarded.exists || !guarded.isDirectory) continue;
    const names = await fsp.readdir(guarded.realPath).catch(() => []);
    for (const name of names.sort()) {
      const child = path.join(guarded.realPath, name);
      const childRelative = `${relative}/${name}`;
      if (depth < 2) queue.push([child, childRelative, depth + 1]);
      if (depth !== 2) continue;
      const parts = parseOabcKeptRelativePath(childRelative);
      const stats = parts ? await fsp.lstat(child, { bigint: true }).catch(() => null) : null;
      if (parts && stats && parts.time <= cutoff && Number(stats.mtimeMs) <= cutoff) {
        out.push({ bot, relativePath: childRelative, absolutePath: child, parts, stats });
      }
    }
  }
  return out;
}

async function openCleanerPack(cap: BackupRootCapability, lease: LockLease, botId: string, checkpoint: string) {
  if (await lease.assertOwned() !== true) return { ok: false as const, busy: true };
  const verified = await verifyBackupSnapshot({ capability: cap, category: KEPT_CHECKPOINT_CATEGORY, backupId: checkpoint });
  if (!verified.ok || verified.manifest.botId !== botId) return { ok: false as const, busy: false };
  if (await lease.assertOwned() !== true) return { ok: false as const, busy: true };
  const opened = await openVerifiedBackupReader({ capability: cap, localCopy: verified.verifiedCopy, operationLock: lease });
  if (!opened.ok) return { ok: false as const, busy: opened.reason === 'lock-not-owned' };
  return { ok: true as const, pack: { manifest: verified.manifest, reader: opened.reader } };
}

async function cleanAgedKept(c: KeptCandidate, lease: LockLease, pack: CleanerPack): Promise<CleanKeptVersionEntry> {
  const r = resolveOabcKeptPath(pack.manifest, c.relativePath);
  const keep = (p: string | null) => keptEntry(c, p, false);
  if (!r.ok) return keep(null);
  const entry = pack.manifest.files[c.parts.index];
  if (c.parts.keyKind === 'm' || !entry || entry.path !== r.originalPath) return keep(r.originalPath);
  const before = await fsp.lstat(c.absolutePath, { bigint: true }).catch(() => null);
  if (!isKeptFile(before) || !sameKeptStats(c.stats, before) || before.size !== BigInt(entry.bytes)) return keep(r.originalPath);
  const guard = checkContainedPath(c.absolutePath, { approvedRoots: [c.bot.homeRoot] });
  if (!guard.ok || !guard.exists || guard.isDirectory) return keep(r.originalPath);
  const buffer = await fsp.readFile(c.absolutePath).catch(() => null);
  if (!buffer) return keep(r.originalPath);
  const packed = await readVerifiedBackupFile(pack.reader, r.originalPath);
  const hash = sha256Hex(buffer);
  if (!packed.ok || hash !== entry.sha256 || packed.sha256 !== hash || !buffer.equals(packed.bytes)) return keep(r.originalPath);
  const after = await fsp.lstat(c.absolutePath, { bigint: true }).catch(() => null);
  if (!isKeptFile(after) || !sameKeptStats(before, after)) return keep(r.originalPath);
  try {
    await runGuardedIo(c.absolutePath, { approvedRoots: [c.bot.homeRoot] }, async (validated) => {
      const finalStats = await fsp.lstat(validated.absolutePath, { bigint: true });
      if (!isKeptFile(finalStats) || !sameKeptStats(before, finalStats) || await lease.assertOwned() !== true) throw new Error('changed');
      await fsp.unlink(validated.absolutePath);
    });
    return keptEntry(c, r.originalPath, true);
  } catch {
    return keep(r.originalPath);
  }
}

export async function cleanKeptVersions(options: CleanKeptVersionsOptions): Promise<CleanKeptVersionsResult> {
  if (!isValidRetentionOptions(options ?? {})) return cleanerResult('invalid-input', 'invalid cleaner options', []);
  if (await options.operationLock.assertOwned() !== true) return cleanerResult('busy', 'operation lock is not owned', []);
  const bots = resolveRetentionBots(options.bots);
  if (!bots.ok) return cleanerResult('invalid-input', bots.reason, []);
  const space = await checkRetentionDiskSpace(options.capability.root);
  if (!space.ok) return cleanerResult(space.code, space.code, []);
  const markers = await readRetentionMarkerState(options.dataDir);
  if (!markers) return cleanerResult('write-dir-unavailable', 'oabc-write folder is not usable', []);
  const entries: CleanKeptVersionEntry[] = [];
  if (markers.unknownReference) return cleanerResult('ok', null, entries, true);
  const nowMs = Date.parse(options.now);
  for (const bot of bots.bots) {
    if (markers.botIds.has(bot.botId)) continue;
    const groups = new Map<string, KeptCandidate[]>();
    for (const c of await collectAgedKept(bot, nowMs)) groups.set(c.parts.checkpoint, [...(groups.get(c.parts.checkpoint) ?? []), c]);
    for (const [checkpoint, group] of groups) {
      if (markers.referencedBackups.has(checkpoint)) continue;
      const opened = await openCleanerPack(options.capability, options.operationLock, bot.botId, checkpoint);
      if (!opened.ok && opened.busy) return cleanerResult('busy', 'operation lock is not owned', entries);
      if (!opened.ok) for (const c of group) entries.push(keptEntry(c, null, false));
      if (!opened.ok) continue;
      for (const c of group) entries.push(await cleanAgedKept(c, options.operationLock, opened.pack));
      opened.pack.reader.close();
    }
  }
  return cleanerResult('ok', null, entries);
}

export interface PruneExplicitProtection {
  readonly category: BackupCategory;
  readonly backupId: string;
  readonly protection: NonNullable<ObservedRetentionSnapshot['protection']>;
}

function applyExplicitProtection(
  observed: readonly ObservedRetentionSnapshot[],
  entries: readonly PruneExplicitProtection[] | undefined,
): ObservedRetentionSnapshot[] | null {
  const map = new Map<string, NonNullable<ObservedRetentionSnapshot['protection']>>();
  if (entries !== undefined) {
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      if (!entry || typeof entry.category !== 'string' || typeof entry.backupId !== 'string'
        || !Array.isArray(entry.protection) || entry.protection.some((marker: unknown) => typeof marker !== 'string')) return null;
      const key = `${entry.category}\u0000${entry.backupId}`;
      map.set(key, [...new Set([...(map.get(key) ?? []), ...entry.protection])]);
    }
  }
  return observed.map((snapshot) => {
    const extra = map.get(`${snapshot.category}\u0000${snapshot.backupId}`);
    if (!extra || extra.length === 0) return snapshot;
    return { ...snapshot, protection: [...new Set([...(snapshot.protection ?? []), ...extra])] };
  });
}

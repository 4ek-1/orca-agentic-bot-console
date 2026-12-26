// OABC B2 (b2) backup scheduler and job runner.
//
// One B2 job lock covers a run; the scheduled path takes the same settings
// guard as the manual route and lets B1b's own guarded `backup-snapshot` lock
// gate each publication while the B2 lease is held, never reversed. The job
// resolves the fresh local bot list, writes daily-bots packs, then runs the
// seven-day kept-version cleaner before verified retention pruning when the
// schedule is enabled. Failed/incomplete runs are recorded in the in-memory
// notify sink (generic codes and bot ids only, no paths or matched text).
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listLocalBots, type CliRunner } from './adapters/orca-cli';
import {
  isValidBackupBotId,
  type BackupOmission,
  type BackupProtectedRoots,
} from './oabc-backup';
import {
  recordBackupEvent,
  recordBackupOutcome,
  setBackupKnownBotIdResolver,
} from './oabc-backup-notify';
import { resolveBackupFolderForUse, type BackupFolderOkResult, type BackupSameDiskProbe } from './oabc-backup-folder';
import { resolveLocalBotTargets } from './oabc-rules-target';
import {
  cleanKeptVersions,
  pruneRetention,
  type CleanKeptVersionsResult,
  type PruneRetentionResult,
  type RetentionBotHome,
} from './oabc-backup-retention-run';
import {
  BackupSettingsMigrationError,
  resolveLiveBackupProtectedRoots,
  validateBackupSettings,
} from './oabc-backup-settings';
import { loadOabcSecretApprovals } from './oabc-secret-approvals';
import type { LockLease } from './oabc-locks';
import { getOabcFeatureFlags } from './oabc-feature-flags';
import { runGuardedIo } from './oabc-path-guard';
import { readContainedFileSync } from './path-containment';
import type { BackupCadence, BackupSettings, Settings } from './types';
import type { SettingsMutationGuard } from './store';
import { ensureOabcWriteDir, inspectOabcWriteDir, withOabcJobLock } from './oabc-write';
import type { Store } from './store';
import { createBotBackupPack } from './oabc-backup';

export interface OabcBackupDueSlot {
  readonly dueKey: string;
  readonly slotMs: number;
  readonly cadence: BackupCadence;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function localDayKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseLocalTime(time: string): { hour: number; minute: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/**
 * Latest local slot due at `nowMs`: daily uses today's local date at the
 * configured time (or yesterday before that time); weekly uses Monday's local
 * date at the configured time (or the previous Monday before that time).
 */
export function computeLatestBackupDueSlot(
  settings: Pick<BackupSettings, 'time' | 'cadence'> | null | undefined,
  nowMs: number,
): OabcBackupDueSlot | null {
  if (!settings || typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null;
  const clock = parseLocalTime(settings.time);
  if (!clock || (settings.cadence !== 'daily' && settings.cadence !== 'weekly')) return null;
  const now = new Date(nowMs);
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  if (settings.cadence === 'daily') {
    let slot = new Date(year, month, day, clock.hour, clock.minute, 0, 0);
    if (nowMs < slot.getTime()) slot = new Date(year, month, day - 1, clock.hour, clock.minute, 0, 0);
    return { dueKey: localDayKey(slot), slotMs: slot.getTime(), cadence: 'daily' };
  }
  const daysSinceMonday = (now.getDay() + 6) % 7;
  const monday = new Date(year, month, day - daysSinceMonday, 0, 0, 0, 0);
  let slot = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate(), clock.hour, clock.minute, 0, 0);
  if (nowMs < slot.getTime()) {
    slot = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() - 7, clock.hour, clock.minute, 0, 0);
  }
  return { dueKey: localDayKey(slot), slotMs: slot.getTime(), cadence: 'weekly' };
}

export function resolveLocalScheduleTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.length > 0 ? zone : 'UTC';
  } catch {
    return 'UTC';
  }
}

export type OabcBackupOutcome = 'ok' | 'failed' | 'incomplete' | 'skipped';

export interface OabcBackupBotRunOutcome {
  readonly botId: string | null;
  readonly dueKey: string;
  readonly outcome: OabcBackupOutcome;
  readonly code: string;
  readonly reason: string | null;
  readonly omissions: readonly BackupOmission[];
  readonly omissionsTruncated: boolean;
  readonly at: string;
}

export interface OabcBackupDeletedPack {
  readonly category: string;
  readonly backupId: string;
  readonly botId: string | null;
}

export interface OabcBackupRetentionSkipped {
  readonly category: string;
  readonly backupId: string;
  readonly reason: string;
}

export interface OabcBackupRetentionFailedCheck {
  readonly category: string | null;
  readonly backupId: string | null;
  readonly reason: string;
}

export interface OabcBackupRetentionSummary {
  readonly cleanerCode: string;
  readonly cleanerReason: string | null;
  readonly cleanerDeletedCount: number;
  readonly cleanerKeptCount: number;
  readonly pruneCode: string;
  readonly pruneReason: string | null;
  readonly pruneDeletedCount: number;
  readonly pruneDeleted: readonly OabcBackupDeletedPack[];
  readonly pruneSkipped: readonly OabcBackupRetentionSkipped[];
  readonly pruneFailed: OabcBackupRetentionFailedCheck | null;
}

export type OabcBackupRunCode =
  | 'ok'
  | 'incomplete'
  | 'failed'
  | 'busy'
  | 'disabled'
  | 'skipped'
  | 'folder-required'
  | 'invalid-settings'
  | 'settings-unavailable';

export interface OabcBackupUnresolvedPublication {
  readonly category: string;
  readonly backupId: string;
  readonly botId: string;
}

export interface OabcBackupRunResult {
  readonly ok: boolean;
  readonly code: OabcBackupRunCode;
  readonly dueKey: string | null;
  readonly at: string;
  readonly reason: string | null;
  readonly bots: readonly OabcBackupBotRunOutcome[];
  readonly retention: OabcBackupRetentionSummary | null;
  readonly unresolvedPublication?: OabcBackupUnresolvedPublication;
}

export type OabcBackupScheduleState =
  | 'idle'
  | 'disabled'
  | 'scheduled'
  | 'running'
  | 'folder-required'
  | 'invalid-settings'
  | 'unavailable'
  | 'interrupted';

export interface OabcBackupScheduleOutcome {
  readonly dueKey: string;
  readonly code: 'ok' | 'failed' | 'incomplete';
  readonly at: string;
}

export interface OabcBackupScheduleBotRecord {
  readonly botId: string | null;
  readonly dueKey: string;
  readonly outcome: OabcBackupOutcome;
  readonly code: string;
  readonly reason: string | null;
  readonly omissions: readonly BackupOmission[];
  readonly omissionsTruncated: boolean;
  readonly at: string;
  readonly lastCompleteDay: string | null;
}

export interface OabcBackupScheduleStatus {
  readonly state: OabcBackupScheduleState;
  readonly dueKey: string | null;
  readonly lastOutcome: OabcBackupScheduleOutcome | null;
  readonly bots: readonly OabcBackupScheduleBotRecord[];
  readonly retention: OabcBackupRetentionSummary | null;
  readonly unresolvedPublication: OabcBackupUnresolvedPublication | null;
}

interface MutableScheduleState {
  state: OabcBackupScheduleState;
  dueKey: string | null;
  lastOutcome: OabcBackupScheduleOutcome | null;
  bots: Map<string, OabcBackupScheduleBotRecord>;
  lastCompleteDays: Map<string, string>;
  retention: OabcBackupRetentionSummary | null;
  unresolvedPublication: OabcBackupUnresolvedPublication | null;
}

function emptyScheduleState(): MutableScheduleState {
  return {
    state: 'idle',
    dueKey: null,
    lastOutcome: null,
    bots: new Map(),
    lastCompleteDays: new Map(),
    retention: null,
    unresolvedPublication: null,
  };
}

const SCHEDULE_STATE_FILE = 'backup-schedule-state.json';
const SCHEDULE_STATE_MAX_BYTES = 1024 * 1024;
const DUE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_FIELD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const OUTCOMES: readonly string[] = ['ok', 'failed', 'incomplete', 'skipped'];
const RUN_OUTCOME_CODES: readonly string[] = ['ok', 'failed', 'incomplete'];

let scheduleState: MutableScheduleState = emptyScheduleState();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeField(value: unknown): value is string {
  return typeof value === 'string' && SAFE_FIELD_PATTERN.test(value);
}

function isDueKey(value: unknown): value is string {
  return typeof value === 'string' && DUE_KEY_PATTERN.test(value);
}

function safeRetentionToken(value: unknown, fallback: string): string {
  return isSafeField(value) ? value : fallback;
}

function sanitizePersistedRetention(raw: unknown): OabcBackupRetentionSummary | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.cleanerCode !== 'string' || typeof raw.pruneCode !== 'string') return null;
  if (typeof raw.cleanerDeletedCount !== 'number' || typeof raw.cleanerKeptCount !== 'number') return null;
  if (typeof raw.pruneDeletedCount !== 'number') return null;
  const deleted: OabcBackupDeletedPack[] = [];
  if (raw.pruneDeleted !== undefined && !Array.isArray(raw.pruneDeleted)) return null;
  for (const entry of (raw.pruneDeleted ?? []) as unknown[]) {
    if (!isPlainObject(entry) || typeof entry.category !== 'string' || typeof entry.backupId !== 'string') return null;
    deleted.push({
      category: safeRetentionToken(entry.category, 'unknown'),
      backupId: safeRetentionToken(entry.backupId, 'unknown'),
      botId: entry.botId === null || entry.botId === undefined ? null : safeRetentionToken(entry.botId, 'unknown'),
    });
  }
  const skipped: OabcBackupRetentionSkipped[] = [];
  if (raw.pruneSkipped !== undefined && !Array.isArray(raw.pruneSkipped)) return null;
  for (const entry of (raw.pruneSkipped ?? []) as unknown[]) {
    if (!isPlainObject(entry) || typeof entry.category !== 'string' || typeof entry.backupId !== 'string') return null;
    if (typeof entry.reason !== 'string') return null;
    skipped.push({
      category: safeRetentionToken(entry.category, 'unknown'),
      backupId: safeRetentionToken(entry.backupId, 'unknown'),
      reason: safeRetentionToken(entry.reason, 'unknown'),
    });
  }
  let failed: OabcBackupRetentionFailedCheck | null = null;
  if (raw.pruneFailed !== null && raw.pruneFailed !== undefined) {
    if (!isPlainObject(raw.pruneFailed) || typeof raw.pruneFailed.reason !== 'string') return null;
    const category = raw.pruneFailed.category;
    const backupId = raw.pruneFailed.backupId;
    if ((category !== null && typeof category !== 'string') || (backupId !== null && typeof backupId !== 'string')) return null;
    failed = {
      category: category === null ? null : safeRetentionToken(category, 'unknown'),
      backupId: backupId === null ? null : safeRetentionToken(backupId, 'unknown'),
      reason: safeRetentionToken(raw.pruneFailed.reason, 'unknown'),
    };
  }
  return {
    cleanerCode: safeRetentionToken(raw.cleanerCode, 'unknown'),
    cleanerReason: typeof raw.cleanerReason === 'string' ? safeRetentionToken(raw.cleanerReason, 'unknown') : null,
    cleanerDeletedCount: Math.max(0, Math.floor(raw.cleanerDeletedCount)),
    cleanerKeptCount: Math.max(0, Math.floor(raw.cleanerKeptCount)),
    pruneCode: safeRetentionToken(raw.pruneCode, 'unknown'),
    pruneReason: typeof raw.pruneReason === 'string' ? safeRetentionToken(raw.pruneReason, 'unknown') : null,
    pruneDeletedCount: Math.max(0, Math.floor(raw.pruneDeletedCount)),
    pruneDeleted: deleted,
    pruneSkipped: skipped,
    pruneFailed: failed,
  };
}

function loadPersistedScheduleState(dataDir: string): MutableScheduleState {
  const state = emptyScheduleState();
  try {
    const folder = inspectOabcWriteDir(dataDir);
    if (!folder.ok || !folder.exists) return state;
    const rawText = readContainedFileSync(folder.root, path.join(folder.writeDir, SCHEDULE_STATE_FILE));
    if (rawText.length > SCHEDULE_STATE_MAX_BYTES) return state;
    const parsed = JSON.parse(rawText) as unknown;
    if (!isPlainObject(parsed) || parsed.v !== 1) return state;
    if (isPlainObject(parsed.lastOutcome)) {
      const item = parsed.lastOutcome;
      if (isDueKey(item.dueKey) && typeof item.at === 'string' && item.at.length <= 64
        && RUN_OUTCOME_CODES.includes(item.code as string)) {
        state.lastOutcome = { dueKey: item.dueKey, code: item.code as 'ok' | 'failed' | 'incomplete', at: item.at };
      }
    }
    if (Array.isArray(parsed.lastCompleteDays)) {
      for (const pair of parsed.lastCompleteDays as unknown[]) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [botId, day] = pair as unknown[];
        if (isValidBackupBotId(botId) && isDueKey(day)) state.lastCompleteDays.set(botId, day);
      }
    }
    if (Array.isArray(parsed.bots)) {
      for (const entry of parsed.bots as unknown[]) {
        if (!isPlainObject(entry)) continue;
        if (!isDueKey(entry.dueKey) || !OUTCOMES.includes(entry.outcome as string)) continue;
        if (!isSafeField(entry.code) || typeof entry.at !== 'string' || entry.at.length > 64) continue;
        if (entry.botId !== null && entry.botId !== undefined && !isValidBackupBotId(entry.botId)) continue;
        if (entry.reason !== null && entry.reason !== undefined && !isSafeField(entry.reason)) continue;
        const lastCompleteDay = isDueKey(entry.lastCompleteDay) ? entry.lastCompleteDay : null;
        if (entry.botId === null || entry.botId === undefined) {
          if (lastCompleteDay !== null) continue;
        }
        const botId = entry.botId === undefined ? null : (entry.botId as string | null);
        const reason = entry.reason === undefined ? null : (entry.reason as string | null);
        const record: OabcBackupScheduleBotRecord = {
          botId,
          dueKey: entry.dueKey,
          outcome: entry.outcome as OabcBackupOutcome,
          code: entry.code,
          reason,
          omissions: [],
          omissionsTruncated: false,
          at: entry.at,
          lastCompleteDay,
        };
        const key = botId !== null ? `id:${botId}` : `skip:${reason ?? record.code}`;
        state.bots.set(key, record);
        if (botId !== null && lastCompleteDay !== null) state.lastCompleteDays.set(botId, lastCompleteDay);
      }
    }
    state.retention = sanitizePersistedRetention(parsed.retention);
  } catch {
    return state;
  }
  return state;
}

function serializeScheduleState(): Record<string, unknown> {
  const bots = [...scheduleState.bots.values()].map((entry) => ({
    botId: entry.botId,
    dueKey: entry.dueKey,
    outcome: entry.outcome,
    code: entry.code,
    reason: entry.reason,
    at: entry.at,
    lastCompleteDay: entry.lastCompleteDay,
  }));
  return {
    v: 1,
    lastOutcome: scheduleState.lastOutcome,
    lastCompleteDays: [...scheduleState.lastCompleteDays.entries()],
    bots,
    retention: scheduleState.retention,
  };
}

async function persistScheduleState(dataDir: string): Promise<void> {
  try {
    const folder = await ensureOabcWriteDir(dataDir);
    if (!folder.ok) return;
    const text = JSON.stringify(serializeScheduleState());
    if (text.length > SCHEDULE_STATE_MAX_BYTES) return;
    const statePath = path.join(folder.writeDir, SCHEDULE_STATE_FILE);
    await runGuardedIo(statePath, { approvedRoots: [folder.root], allowMissingLeaf: true }, async (validated) => {
      await fsp.writeFile(validated.absolutePath, text, 'utf8');
    });
  } catch {
    // Schedule state persistence is best-effort; in-memory state stays valid.
  }
}

export function getOabcBackupScheduleStatus(): OabcBackupScheduleStatus {
  return Object.freeze({
    state: scheduleState.state,
    dueKey: scheduleState.dueKey,
    lastOutcome: scheduleState.lastOutcome,
    bots: Object.freeze([...scheduleState.bots.values()]),
    retention: scheduleState.retention,
    unresolvedPublication: scheduleState.unresolvedPublication,
  });
}

const MAX_STATUS_OMISSIONS = 100;

function sanitizeOmissions(omissions: readonly BackupOmission[] | undefined): {
  omissions: BackupOmission[];
  truncated: boolean;
} {
  const list = Array.isArray(omissions) ? omissions : [];
  const result: BackupOmission[] = [];
  for (const entry of list.slice(0, MAX_STATUS_OMISSIONS)) {
    if (!entry || typeof entry !== 'object') continue;
    const safe: BackupOmission = {
      path: typeof entry.path === 'string' ? entry.path : null,
      folder: typeof entry.folder === 'string' ? entry.folder : null,
      reason: entry.reason,
      ...(Array.isArray(entry.lines) ? { lines: [...entry.lines] } : {}),
      ...(entry.linesTruncated === true ? { linesTruncated: true as const } : {}),
      ...(entry.unrecordable === true ? { unrecordable: true as const } : {}),
    };
    result.push(safe);
  }
  return { omissions: result, truncated: list.length > MAX_STATUS_OMISSIONS };
}

function scheduleBotKey(outcome: OabcBackupBotRunOutcome): string {
  if (outcome.botId !== null) return `id:${outcome.botId}`;
  return `skip:${outcome.reason ?? outcome.code}`;
}

function applyRunToSchedule(result: OabcBackupRunResult): boolean {
  const complete = result.code === 'ok' || result.code === 'failed' || result.code === 'incomplete';
  const busy = result.code === 'busy';
  if (!complete && !busy) return false;
  if (result.dueKey === null) return false;
  if (busy && result.bots.length === 0 && result.retention === null
    && result.unresolvedPublication === undefined) return false;
  const dueKey = result.dueKey;
  const next = new Map(scheduleState.bots);
  for (const outcome of result.bots) {
    if (outcome.outcome === 'ok' && outcome.botId !== null) {
      scheduleState.lastCompleteDays.set(outcome.botId, dueKey);
    }
    const key = scheduleBotKey(outcome);
    const lastCompleteDay = outcome.botId === null ? null : scheduleState.lastCompleteDays.get(outcome.botId) ?? null;
    next.set(key, {
      botId: outcome.botId,
      dueKey,
      outcome: outcome.outcome,
      code: outcome.code,
      reason: outcome.reason,
      omissions: outcome.omissions,
      omissionsTruncated: outcome.omissionsTruncated,
      at: outcome.at,
      lastCompleteDay,
    });
  }
  scheduleState.bots = next;
  if (result.retention !== null) scheduleState.retention = result.retention;
  scheduleState.unresolvedPublication = result.unresolvedPublication ?? null;
  if (complete) scheduleState.lastOutcome = { dueKey, code: result.code as 'ok' | 'failed' | 'incomplete', at: result.at };
  return true;
}

async function applyAndPersist(result: OabcBackupRunResult, dataDir: string): Promise<void> {
  if (applyRunToSchedule(result)) await persistScheduleState(dataDir);
}

function makeRunResult(
  code: OabcBackupRunCode,
  dueKey: string | null,
  at: string,
  reason: string | null,
  bots: readonly OabcBackupBotRunOutcome[] = [],
  retention: OabcBackupRetentionSummary | null = null,
  unresolvedPublication?: OabcBackupUnresolvedPublication,
): OabcBackupRunResult {
  return {
    ok: code === 'ok',
    code,
    dueKey,
    at,
    reason,
    bots,
    retention,
    ...(unresolvedPublication !== undefined ? { unresolvedPublication } : {}),
  };
}

function recordRunFailure(
  code: OabcBackupRunCode,
  dueKey: string | null,
  at: string,
  reason: string,
): OabcBackupRunResult {
  setBackupKnownBotIdResolver(() => false);
  recordBackupEvent({ kind: 'failed', dueKey: dueKey ?? 'unknown', code: 'backup-failed' });
  return makeRunResult(code, dueKey, at, reason);
}

export interface OabcBackupJobOptions {
  readonly store: Pick<Store, 'root' | 'getSettings'> & Partial<Pick<Store, 'withSettingsMutationGuard'>>;
  readonly dataDir?: string;
  readonly trigger: 'scheduled' | 'manual';
  readonly dueKey?: string;
  readonly now?: () => number;
  readonly cliRunner?: CliRunner;
  readonly approvedBotsRoot?: string;
  /** Test-only separate-disk override; production leaves undefined so the probe fails closed. */
  readonly sameDiskProbe?: BackupSameDiskProbe;
  readonly operationLock?: LockLease;
}

function buildProtectedRoots(
  base: BackupProtectedRoots,
  approvedBotsRoot: string,
  targetHomes: readonly string[],
): BackupProtectedRoots {
  const botHomes = [...new Set([...base.botHomes, approvedBotsRoot, ...targetHomes])];
  return {
    botHomes,
    install: [...base.install],
    sharedOrSynced: [...base.sharedOrSynced],
    checkout: [...base.checkout],
  };
}

async function refreshScheduleSettings(
  store: Pick<Store, 'getSettings'>,
  guard?: SettingsMutationGuard | null,
): Promise<{ ok: true; settings: Settings; backup: BackupSettings } | { ok: false; code: OabcBackupRunCode; reason: string }> {
  let settings: Settings;
  try {
    settings = guard ? await guard.read() : await store.getSettings();
  } catch (error) {
    if (error instanceof BackupSettingsMigrationError) {
      return { ok: false, code: 'invalid-settings', reason: forwardReason(error.reason, 'backup-settings-invalid') };
    }
    return { ok: false, code: 'settings-unavailable', reason: 'settings-unreadable' };
  }
  const validated = validateBackupSettings(settings.backup);
  if (!validated.ok) {
    return { ok: false, code: 'invalid-settings', reason: forwardReason(validated.reason, 'backup-settings-invalid') };
  }
  return { ok: true, settings, backup: validated.settings };
}

interface PreparedSideEffect {
  readonly backup: BackupSettings;
  readonly dueKey: string;
  readonly folder: BackupFolderOkResult;
}

interface StepFailure {
  readonly code: OabcBackupRunCode;
  readonly dueKey: string | null;
  readonly reason: string;
}

async function prepareSideEffect(
  options: OabcBackupJobOptions,
  dataDir: string,
  guard: SettingsMutationGuard | null,
  nowMs: number,
  approvedBotsRoot: string,
  targetHomes: readonly string[],
  fallbackDueKey: string | null,
): Promise<{ ok: true; value: PreparedSideEffect } | { ok: false; failure: StepFailure }> {
  const loaded = await refreshScheduleSettings(options.store, guard);
  if (!loaded.ok) return { ok: false, failure: { code: loaded.code, dueKey: fallbackDueKey, reason: loaded.reason } };
  const backup = loaded.backup;
  const dueSlot = computeLatestBackupDueSlot(backup, nowMs);
  if (!dueSlot) {
    return { ok: false, failure: { code: 'invalid-settings', dueKey: fallbackDueKey, reason: 'invalid-schedule' } };
  }
  const expectedDueKey = options.dueKey ?? dueSlot.dueKey;
  if (options.trigger === 'scheduled') {
    if (!getOabcFeatureFlags().isEnabled('schedulerBackup') || !backup.enabled) {
      return { ok: false, failure: { code: 'disabled', dueKey: dueSlot.dueKey, reason: 'disabled' } };
    }
    if (expectedDueKey !== dueSlot.dueKey) {
      return { ok: false, failure: { code: 'skipped', dueKey: dueSlot.dueKey, reason: 'schedule-changed' } };
    }
  }
  const dueKey = options.trigger === 'manual' ? expectedDueKey : dueSlot.dueKey;
  const baseRoots = resolveLiveBackupProtectedRoots({ extraSharedRoots: backup.extraSharedRoots });
  if (!baseRoots) {
    return { ok: false, failure: { code: 'folder-required', dueKey, reason: 'protected-roots-unavailable' } };
  }
  const protectedRoots = buildProtectedRoots(baseRoots, approvedBotsRoot, targetHomes);
  const folder = await resolveBackupFolderForUse({
    dataDir, protectedRoots, sameDiskProbe: options.sameDiskProbe,
  });
  if (!folder.ok) return { ok: false, failure: { code: 'folder-required', dueKey, reason: folder.reason } };
  return { ok: true, value: { backup, dueKey, folder } };
}

function buildRetentionSummary(
  cleaner: CleanKeptVersionsResult | null,
  pruned: PruneRetentionResult | null,
): OabcBackupRetentionSummary {
  const deleted: OabcBackupDeletedPack[] = [];
  if (pruned) {
    for (const entry of pruned.deleted) {
      deleted.push({
        category: safeRetentionToken(entry.category, 'unknown'),
        backupId: safeRetentionToken(entry.backupId, 'unknown'),
        botId: entry.botId === null ? null : safeRetentionToken(entry.botId, 'unknown'),
      });
    }
  }
  const skipped: OabcBackupRetentionSkipped[] = [];
  if (pruned) {
    for (const entry of pruned.skipped) {
      skipped.push({
        category: safeRetentionToken(entry.category, 'unknown'),
        backupId: safeRetentionToken(entry.backupId, 'unknown'),
        reason: safeRetentionToken(entry.reason, 'unknown'),
      });
    }
  }
  let failed: OabcBackupRetentionFailedCheck | null = null;
  if (pruned && pruned.code !== 'ok') {
    if (pruned.failed) {
      failed = {
        category: safeRetentionToken(pruned.failed.category, 'unknown'),
        backupId: safeRetentionToken(pruned.failed.backupId, 'unknown'),
        reason: safeRetentionToken(pruned.failed.reason, 'unknown'),
      };
    } else {
      failed = {
        category: null,
        backupId: null,
        reason: safeRetentionToken(pruned.reason, pruned.code),
      };
    }
  }
  return {
    cleanerCode: cleaner ? safeRetentionToken(cleaner.code, 'unknown') : 'skipped',
    cleanerReason: cleaner && cleaner.reason !== null ? safeRetentionToken(cleaner.reason, cleaner.code) : null,
    cleanerDeletedCount: cleaner ? cleaner.deletedCount : 0,
    cleanerKeptCount: cleaner ? cleaner.keptCount : 0,
    pruneCode: pruned ? safeRetentionToken(pruned.code, 'unknown') : 'skipped',
    pruneReason: pruned && pruned.reason !== null ? safeRetentionToken(pruned.reason, pruned.code) : null,
    pruneDeletedCount: pruned ? pruned.deleted.length : 0,
    pruneDeleted: deleted,
    pruneSkipped: skipped,
    pruneFailed: failed,
  };
}

function forwardReason(reason: unknown, fallback: string): string {
  return typeof reason === 'string' && FORWARDED_REASONS.has(reason) ? reason : fallback;
}

function abortStep(
  failure: StepFailure,
  dueKey: string,
  at: string,
  outcomes: readonly OabcBackupBotRunOutcome[],
  retention: OabcBackupRetentionSummary | null,
): OabcBackupRunResult {
  const reason = forwardReason(failure.reason, 'backup-failed');
  const resultDueKey = failure.dueKey ?? dueKey;
  if (failure.code === 'folder-required') {
    setBackupKnownBotIdResolver(() => false);
    recordBackupEvent({ kind: 'failed', dueKey: resultDueKey, code: 'backup-failed' });
  }
  return makeRunResult(failure.code, resultDueKey, at, reason, outcomes, retention);
}

async function executeOabcBackupJob(
  options: OabcBackupJobOptions,
  dataDir: string,
  lease: LockLease,
  guard: SettingsMutationGuard | null,
): Promise<OabcBackupRunResult> {
  const nowMs = (options.now ?? Date.now)();
  const at = new Date(nowMs).toISOString();
  if (await lease.assertOwned() !== true) {
    return makeRunResult('busy', null, at, 'lock-lost');
  }
  const loaded = await refreshScheduleSettings(options.store, guard);
  if (!loaded.ok) return makeRunResult(loaded.code, null, at, forwardReason(loaded.reason, 'backup-failed'));
  const backup = loaded.backup;
  const dueSlot = computeLatestBackupDueSlot(backup, nowMs);
  if (!dueSlot) return makeRunResult('invalid-settings', options.dueKey ?? null, at, 'invalid-schedule');
  const expectedDueKey = options.dueKey ?? dueSlot.dueKey;
  if (options.trigger === 'scheduled') {
    if (!getOabcFeatureFlags().isEnabled('schedulerBackup') || !backup.enabled) {
      return makeRunResult('disabled', expectedDueKey, at, 'disabled');
    }
    if (dueSlot.dueKey !== expectedDueKey) {
      return makeRunResult('skipped', dueSlot.dueKey, at, 'schedule-changed');
    }
  }
  let dueKey = options.trigger === 'manual' ? expectedDueKey : dueSlot.dueKey;

  setBackupKnownBotIdResolver(() => false);
  const approvedBotsRoot = options.approvedBotsRoot ?? path.join(os.homedir(), '.orca', 'bots');
  let listed;
  try {
    listed = await listLocalBots(options.cliRunner);
  } catch {
    // Discovery failure must not mask an unset/invalid backup folder (or
    // unreadable settings): report the folder diagnostic when that is the
    // first blocking cause.
    const diagnostic = await prepareSideEffect(
      options, dataDir, guard, nowMs, approvedBotsRoot, [], dueKey,
    );
    if (!diagnostic.ok) {
      const failure = diagnostic.failure;
      const reason = forwardReason(failure.reason, 'backup-failed');
      if (failure.code === 'folder-required') {
        return recordRunFailure(failure.code, failure.dueKey ?? dueKey, at, reason);
      }
      if (failure.code === 'invalid-settings' || failure.code === 'settings-unavailable') {
        return makeRunResult(failure.code, failure.dueKey ?? dueKey, at, reason);
      }
    }
    return recordRunFailure('failed', dueKey, at, 'bot-list-failed');
  }
  const freshIds = new Set(listed.bots.map((bot) => bot.id));
  setBackupKnownBotIdResolver((botId) => freshIds.has(botId));
  let resolved;
  try {
    resolved = await resolveLocalBotTargets({
      approvedBotsRoot,
      bots: listed.bots.map((bot) => ({ id: bot.id, name: bot.name })),
    });
  } catch {
    resolved = { ok: false as const, reason: 'invalid-bots-root', message: 'local bots root could not be verified' };
  }
  const targets = resolved.ok ? [...resolved.targets] : [];
  const unresolved: Array<{ readonly botId: string | null; readonly reason: string }> = [];
  if (!resolved.ok) {
    for (const bot of listed.bots) unresolved.push({ botId: bot.id, reason: resolved.reason });
  } else {
    for (const entry of resolved.unresolved) {
      unresolved.push({ botId: isValidBackupBotId(entry.botId) ? entry.botId : null, reason: entry.reason });
    }
  }
  for (const entry of listed.unresolved) {
    unresolved.push({
      botId: entry.id !== null && isValidBackupBotId(entry.id) ? entry.id : null,
      reason: entry.reason,
    });
  }
  const targetHomes = targets.map((entry) => entry.physicalHome);
  const initialStep = await prepareSideEffect(options, dataDir, guard, nowMs, approvedBotsRoot, targetHomes, dueKey);
  if (!initialStep.ok) {
    const failure = initialStep.failure;
    const reason = forwardReason(failure.reason, 'backup-failed');
    if (failure.code === 'folder-required') {
      return recordRunFailure(failure.code, failure.dueKey ?? dueKey, at, reason);
    }
    return makeRunResult(failure.code, failure.dueKey ?? dueKey, at, reason);
  }
  dueKey = initialStep.value.dueKey;
  const approvals = await loadOabcSecretApprovals(dataDir);
  if (!approvals.ok) return recordRunFailure('failed', dueKey, at, 'write-dir-unavailable');

  const outcomes: OabcBackupBotRunOutcome[] = [];
  let retention: OabcBackupRetentionSummary | null = null;
  let retentionFailed = false;

  for (const target of targets) {
    const step = await prepareSideEffect(options, dataDir, guard, nowMs, approvedBotsRoot, targetHomes, dueKey);
    if (!step.ok) return abortStep(step.failure, dueKey, at, outcomes, retention);
    if (await lease.assertOwned() !== true) {
      return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
    }
    const backupId = randomBytes(16).toString('hex');
    const created = await createBotBackupPack({
      capability: step.value.folder.capability,
      homeRoot: target.physicalHome,
      botId: target.botId,
      botName: target.botName,
      category: 'daily-bots',
      reason: options.trigger === 'manual' ? 'manual-retry' : 'scheduled-daily',
      createdAt: at,
      backupId,
      approvals: approvals.store.approvals,
      publishFence: lease,
    });
    if (!created.ok) {
      if (created.reason === 'lock-lost' && created.published === true) {
        return makeRunResult('busy', dueKey, at, 'publish-unresolved', outcomes, retention, {
          category: 'daily-bots', backupId, botId: target.botId,
        });
      }
      if (created.reason === 'lock-lost') {
        return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
      }
      if (created.code === 'LOCKED' || created.reason === 'locked') {
        return makeRunResult('busy', dueKey, at, 'snapshot-lock-busy', outcomes, retention);
      }
      const reason = forwardReason(created.reason, 'pack-failed');
      const outcome: OabcBackupBotRunOutcome = {
        botId: target.botId,
        dueKey,
        outcome: 'failed',
        code: 'pack-failed',
        reason,
        omissions: [],
        omissionsTruncated: false,
        at,
      };
      outcomes.push(outcome);
      if (await lease.assertOwned() !== true) {
        return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
      }
      recordBackupEvent({ kind: 'failed', dueKey, botId: target.botId, code: 'pack-failed' });
      continue;
    }
    const sanitized = sanitizeOmissions(created.omissions);
    const omissionsTruncated = created.omissionsTruncated === true || sanitized.truncated;
    const partial = created.consistency === 'partial' || created.partial === true
      || sanitized.omissions.length > 0 || omissionsTruncated;
    const outcome: OabcBackupBotRunOutcome = {
      botId: target.botId,
      dueKey,
      outcome: partial ? 'incomplete' : 'ok',
      code: partial ? 'pack-partial' : 'backup-ok',
      reason: null,
      omissions: sanitized.omissions,
      omissionsTruncated,
      at,
    };
    outcomes.push(outcome);
    if (await lease.assertOwned() !== true) {
      return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
    }
    if (partial) {
      recordBackupEvent({ kind: 'incomplete', dueKey, botId: target.botId, code: 'pack-partial' });
    } else {
      recordBackupOutcome({ kind: 'ok', dueKey, botId: target.botId, code: 'backup-ok' });
    }
  }

  for (const entry of unresolved) {
    const step = await prepareSideEffect(options, dataDir, guard, nowMs, approvedBotsRoot, targetHomes, dueKey);
    if (!step.ok) return abortStep(step.failure, dueKey, at, outcomes, retention);
    if (await lease.assertOwned() !== true) {
      return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
    }
    const reason = forwardReason(entry.reason, 'backup-skipped');
    const outcome: OabcBackupBotRunOutcome = {
      botId: entry.botId,
      dueKey,
      outcome: 'skipped',
      code: 'backup-skipped',
      reason,
      omissions: [],
      omissionsTruncated: false,
      at,
    };
    outcomes.push(outcome);
    if (await lease.assertOwned() !== true) {
      return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
    }
    recordBackupEvent({
      kind: 'incomplete',
      dueKey,
      ...(entry.botId !== null ? { botId: entry.botId } : {}),
      code: 'backup-skipped',
    });
  }

  const retentionBots: RetentionBotHome[] = targets.map((target) => ({
    botId: target.botId,
    homeRoot: target.physicalHome,
  }));
  const cleanerStep = await prepareSideEffect(options, dataDir, guard, nowMs, approvedBotsRoot, targetHomes, dueKey);
  if (!cleanerStep.ok) return abortStep(cleanerStep.failure, dueKey, at, outcomes, retention);
  if (cleanerStep.value.backup.enabled) {
    if (await lease.assertOwned() !== true) {
      return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
    }
    const cleaner = await cleanKeptVersions({
      dataDir,
      capability: cleanerStep.value.folder.capability,
      operationLock: lease,
      bots: retentionBots,
      now: at,
    });
    let summary = buildRetentionSummary(cleaner, null);
    if (await lease.assertOwned() !== true || cleaner.code === 'busy') {
      return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, summary);
    }
    if (cleaner.code !== 'ok') {
      retention = summary;
      retentionFailed = true;
    } else {
      const pruneStep = await prepareSideEffect(options, dataDir, guard, nowMs, approvedBotsRoot, targetHomes, dueKey);
      if (!pruneStep.ok) {
        retention = summary;
        return abortStep(pruneStep.failure, dueKey, at, outcomes, retention);
      }
      if (await lease.assertOwned() !== true) {
        retention = summary;
        return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
      }
      const pruned = await pruneRetention({
        dataDir,
        capability: pruneStep.value.folder.capability,
        operationLock: lease,
        bots: retentionBots,
        retentionDays: pruneStep.value.backup.retentionDays,
        timeZone: resolveLocalScheduleTimeZone(),
        now: at,
      });
      summary = buildRetentionSummary(cleaner, pruned);
      retention = summary;
      if (await lease.assertOwned() !== true || pruned.code === 'busy') {
        return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
      }
      retentionFailed = pruned.code !== 'ok';
    }
  }

  const finalStep = await prepareSideEffect(options, dataDir, guard, nowMs, approvedBotsRoot, targetHomes, dueKey);
  if (!finalStep.ok) return abortStep(finalStep.failure, dueKey, at, outcomes, retention);
  if (await lease.assertOwned() !== true) {
    return makeRunResult('busy', dueKey, at, 'lock-lost', outcomes, retention);
  }
  const hasFailed = outcomes.some((entry) => entry.outcome === 'failed');
  const hasIncomplete = outcomes.some((entry) => entry.outcome === 'incomplete' || entry.outcome === 'skipped');
  if (retentionFailed) {
    recordBackupEvent({ kind: 'incomplete', dueKey, code: 'backup-incomplete' });
  }
  const code: OabcBackupRunCode = hasFailed
    ? 'failed'
    : hasIncomplete || retentionFailed
      ? 'incomplete'
      : 'ok';
  return makeRunResult(code, dueKey, at, null, outcomes, retention);
}

function resolveJobDataDir(options: OabcBackupJobOptions): string {
  return options.dataDir ?? options.store.root;
}

async function finalizeJobResult(
  options: OabcBackupJobOptions,
  dataDir: string,
  lease: LockLease,
  result: OabcBackupRunResult,
): Promise<OabcBackupRunResult> {
  if (await lease.assertOwned() !== true) {
    const reason = result.unresolvedPublication !== undefined ? 'publish-unresolved' : 'lock-lost';
    return makeRunResult('busy', result.dueKey, result.at, reason, result.bots, result.retention,
      result.unresolvedPublication);
  }
  if (applyRunToSchedule(result)) await persistScheduleState(dataDir);
  return result;
}

const committedResults = new WeakSet<object>();

async function runOabcBackupJobCore(options: OabcBackupJobOptions): Promise<OabcBackupRunResult> {
  const dataDir = resolveJobDataDir(options);
  if (options.operationLock) {
    const result = await executeOabcBackupJob(options, dataDir, options.operationLock, null);
    return finalizeJobResult(options, dataDir, options.operationLock, result);
  }
  let observedResult: OabcBackupRunResult | null = null;
  const locked = await withOabcJobLock(dataDir, async (lease) => {
    const execute = async (guard: SettingsMutationGuard | null): Promise<OabcBackupRunResult> => {
      const result = await executeOabcBackupJob(options, dataDir, lease, guard);
      const finalized = await finalizeJobResult(options, dataDir, lease, result);
      observedResult = finalized;
      return finalized;
    };
    if (options.trigger === 'scheduled') {
      if (typeof options.store.withSettingsMutationGuard !== 'function') {
        const at = new Date((options.now ?? Date.now)()).toISOString();
        return makeRunResult('settings-unavailable', null, at, 'settings-unreadable');
      }
      return options.store.withSettingsMutationGuard((guard) => execute(guard));
    }
    return execute(null);
  });
  if (!locked.ok) {
    const at = new Date((options.now ?? Date.now)()).toISOString();
    if (locked.code === 'RELEASE_FAILED' && observedResult !== null) {
      const result = observedResult as OabcBackupRunResult;
      const reason = result.unresolvedPublication !== undefined ? 'publish-unresolved' : 'lock-release-failed';
      return makeRunResult('busy', result.dueKey, result.at, reason, result.bots, result.retention,
        result.unresolvedPublication);
    }
    const busy = locked.busy === true || locked.code === 'LOCKED' || locked.code === 'LOCK_TIMEOUT';
    return makeRunResult(busy ? 'busy' : 'failed', null, at, busy ? 'job-lock-busy' : 'job-lock-failed');
  }
  return locked.value;
}

export async function runOabcBackupJob(options: OabcBackupJobOptions): Promise<OabcBackupRunResult> {
  const result = await runOabcBackupJobCore(options);
  if (result.code === 'busy') applyRunToSchedule(result);
  committedResults.add(result);
  return result;
}

export async function resolveOabcBackupDueKeyForFailure(
  store: Pick<Store, 'getSettings'>,
  nowMs: number,
): Promise<string | null> {
  try {
    const loaded = await refreshScheduleSettings(store);
    if (!loaded.ok) return null;
    return computeLatestBackupDueSlot(loaded.backup, nowMs)?.dueKey ?? null;
  } catch {
    return null;
  }
}

export function buildOabcBackupFailureResult(dueKey: string | null, nowMs: number): OabcBackupRunResult {
  const at = new Date(nowMs).toISOString();
  setBackupKnownBotIdResolver(() => false);
  recordBackupEvent({ kind: 'failed', dueKey: dueKey ?? 'unknown', code: 'backup-failed' });
  return makeRunResult('failed', dueKey, at, 'backup-failed');
}

export interface OabcBackupTickResult {
  readonly ran: boolean;
  readonly dueKey?: string | null;
  readonly code?: OabcBackupRunCode;
  readonly reason?: string;
  readonly bots?: readonly OabcBackupBotRunOutcome[];
  readonly retention?: OabcBackupRetentionSummary | null;
  readonly unresolvedPublication?: OabcBackupUnresolvedPublication;
}

export interface OabcBackupSchedulerRunInput {
  readonly dueKey: string;
  readonly nowMs: number;
}

export interface OabcBackupSchedulerOptions {
  readonly store: Pick<Store, 'root' | 'getSettings'> & Partial<Pick<Store, 'withSettingsMutationGuard'>>;
  readonly now?: () => number;
  readonly cliRunner?: CliRunner;
  readonly approvedBotsRoot?: string;
  readonly intervalMs?: number;
  /** Test-only separate-disk override; defaults to the fail-closed production probe. */
  readonly sameDiskProbe?: BackupSameDiskProbe;
  readonly runJob?: (input: OabcBackupSchedulerRunInput) => Promise<OabcBackupRunResult>;
  readonly checkFolder?: (settings: BackupSettings) => Promise<boolean>;
}

async function defaultFolderUsable(
  store: Pick<Store, 'root'>,
  settings: BackupSettings,
  sameDiskProbe?: BackupSameDiskProbe,
): Promise<boolean> {
  try {
    const roots = resolveLiveBackupProtectedRoots({ extraSharedRoots: settings.extraSharedRoots });
    if (!roots) return false;
    const folder = await resolveBackupFolderForUse({ dataDir: store.root, protectedRoots: roots, sameDiskProbe });
    return folder.ok;
  } catch {
    return false;
  }
}

export class OabcBackupScheduler {
  private readonly store: Pick<Store, 'root' | 'getSettings'> & Partial<Pick<Store, 'withSettingsMutationGuard'>>;
  private readonly now: () => number;
  private readonly cliRunner: CliRunner | undefined;
  private readonly approvedBotsRoot: string | undefined;
  private readonly sameDiskProbe: BackupSameDiskProbe | undefined;
  private readonly intervalMs: number;
  private readonly runJob: (input: OabcBackupSchedulerRunInput) => Promise<OabcBackupRunResult>;
  private readonly checkFolder: (settings: BackupSettings) => Promise<boolean>;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private activeTick: Promise<OabcBackupTickResult> | null = null;

  constructor(options: OabcBackupSchedulerOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => Date.now());
    this.cliRunner = options.cliRunner;
    this.approvedBotsRoot = options.approvedBotsRoot;
    this.sameDiskProbe = options.sameDiskProbe;
    this.intervalMs = typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? options.intervalMs
      : 60_000;
    this.runJob = options.runJob ?? ((input) => runOabcBackupJob({
      store: this.store,
      trigger: 'scheduled',
      dueKey: input.dueKey,
      now: this.now,
      ...(this.cliRunner !== undefined ? { cliRunner: this.cliRunner } : {}),
      ...(this.approvedBotsRoot !== undefined ? { approvedBotsRoot: this.approvedBotsRoot } : {}),
      ...(this.sameDiskProbe !== undefined ? { sameDiskProbe: this.sameDiskProbe } : {}),
    }));
    this.checkFolder = options.checkFolder ?? ((settings) => defaultFolderUsable(this.store, settings, this.sameDiskProbe));
    scheduleState = loadPersistedScheduleState(this.store.root);
  }

  start(): void {
    if (this.timer !== null || this.stopped) return;
    void this.tick().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const active = this.activeTick;
    if (active) {
      try {
        await active;
      } catch {
        // The tick reports its own outcome; stop only drains it.
      }
    }
  }

  tick(): Promise<OabcBackupTickResult> {
    if (this.stopped) return Promise.resolve({ ran: false, reason: 'stopped' });
    if (this.ticking) return Promise.resolve({ ran: false, reason: 'in-progress' });
    this.ticking = true;
    const run = this.tickOnce().finally(() => {
      this.ticking = false;
      if (this.activeTick === run) this.activeTick = null;
    });
    this.activeTick = run;
    return run;
  }

  private async tickOnce(): Promise<OabcBackupTickResult> {
    const nowMs = this.now();
    const loaded = await refreshScheduleSettings(this.store);
    if (!loaded.ok) {
      scheduleState.state = loaded.code === 'invalid-settings' ? 'invalid-settings' : 'unavailable';
      scheduleState.dueKey = null;
      return { ran: false, reason: loaded.reason };
    }
    const backup = loaded.backup;
    const featureEnabled = getOabcFeatureFlags().isEnabled('schedulerBackup');
    if (!featureEnabled || !backup.enabled || backup.folder === null) {
      scheduleState.state = 'disabled';
      scheduleState.dueKey = null;
      return { ran: false, reason: 'disabled' };
    }
    const due = computeLatestBackupDueSlot(backup, nowMs);
    if (!due) {
      scheduleState.state = 'invalid-settings';
      scheduleState.dueKey = null;
      return { ran: false, reason: 'invalid-schedule' };
    }
    scheduleState.dueKey = due.dueKey;
    const last = scheduleState.lastOutcome;
    if (last !== null && last.dueKey === due.dueKey) {
      scheduleState.state = 'idle';
      return { ran: false, dueKey: due.dueKey, reason: 'slot-done' };
    }
    const folderUsable = await this.checkFolder(backup);
    if (!folderUsable) {
      scheduleState.state = 'folder-required';
      recordBackupEvent({ kind: 'failed', dueKey: due.dueKey, code: 'backup-failed' });
      return { ran: false, dueKey: due.dueKey, reason: 'folder-required' };
    }
    if (this.stopped) return { ran: false, dueKey: due.dueKey, reason: 'stopped' };
    scheduleState.state = 'running';
    let result: OabcBackupRunResult;
    try {
      result = await this.runJob({ dueKey: due.dueKey, nowMs });
    } catch {
      recordBackupEvent({ kind: 'failed', dueKey: due.dueKey, code: 'backup-failed' });
      scheduleState.state = 'interrupted';
      return { ran: false, dueKey: due.dueKey, reason: 'interrupted' };
    }
    if (!committedResults.has(result)) {
      if (typeof this.store.withSettingsMutationGuard === 'function') {
        await this.store.withSettingsMutationGuard(async () => {
          await applyAndPersist(result, this.store.root);
        });
      } else {
        await applyAndPersist(result, this.store.root);
      }
    }
    if (result.code === 'busy') {
      if (committedResults.has(result)) applyRunToSchedule(result);
      scheduleState.state = 'idle';
      return {
        ran: false, dueKey: due.dueKey, code: result.code, reason: result.reason ?? 'busy',
        bots: result.bots, retention: result.retention,
        ...(result.unresolvedPublication !== undefined
          ? { unresolvedPublication: result.unresolvedPublication } : {}),
      };
    }
    if (result.code === 'disabled') {
      scheduleState.state = 'disabled';
      return { ran: false, dueKey: due.dueKey, code: result.code, reason: result.reason ?? 'disabled' };
    }
    if (result.code === 'skipped') {
      scheduleState.state = 'idle';
      return { ran: false, dueKey: due.dueKey, code: result.code, reason: result.reason ?? 'schedule-changed' };
    }
    if (result.code === 'folder-required') {
      scheduleState.state = 'folder-required';
      return { ran: false, dueKey: due.dueKey, code: result.code, reason: result.reason ?? 'folder-required' };
    }
    if (result.code === 'invalid-settings') {
      scheduleState.state = 'invalid-settings';
      return { ran: false, dueKey: due.dueKey, code: result.code, reason: result.reason ?? 'invalid-settings' };
    }
    if (result.code === 'settings-unavailable') {
      scheduleState.state = 'unavailable';
      return { ran: false, dueKey: due.dueKey, code: result.code, reason: result.reason ?? 'settings-unavailable' };
    }
    scheduleState.state = 'idle';
    return { ran: true, dueKey: due.dueKey, code: result.code, ...(result.reason !== null ? { reason: result.reason } : {}) };
  }
}

export function createOabcBackupScheduler(options: OabcBackupSchedulerOptions): OabcBackupScheduler {
  return new OabcBackupScheduler(options);
}

const FORWARDED_REASONS: ReadonlySet<string> = new Set([
  'lock-lost',
  'lock-release-failed',
  'publish-unresolved',
  'invalid-schedule',
  'disabled',
  'schedule-changed',
  'bot-list-failed',
  'protected-roots-unavailable',
  'settings-unreadable',
  'folder-unset',
  'folder-invalid',
  'invalid-input',
  'checkout-refused',
  'folder-missing',
  'folder-required',
  'write-dir-unavailable',
  'snapshot-lock-busy',
  'snapshot-lock-failed',
  'job-lock-busy',
  'job-lock-failed',
  'pack-failed',
  'backup-skipped',
  'backup-settings-invalid',
  'staging-unavailable',
  'lock-unavailable',
  'target-exists',
  'staging-exists',
  'unreadable-home',
  'invalid-home',
  'unsafe-home',
  'unreadable',
  'not-an-object',
  'unknown-field',
  'invalid-enabled',
  'invalid-time',
  'invalid-cadence',
  'invalid-retention-days',
  'invalid-folder',
  'unsafe-folder',
  'invalid-extra-shared-roots',
  'invalid-extra-shared-root',
  'duplicate-extra-shared-root',
  'unsafe-extra-shared-root',
  'invalid-stored-settings',
  'missing-field',
  'invalid-entry',
  'missing-id',
  'invalid-id',
  'missing-name',
  'duplicate-id',
  'invalid-request',
  'invalid-bots-root',
  'unapproved-bots-root',
  'missing-bots-root',
  'bots-root-not-directory',
  'unsafe-bots-root',
  'invalid-bot-id',
  'invalid-bot-name',
  'bot-not-listed',
  'duplicate-bot-id',
  'invalid-binding',
  'duplicate-binding',
  'missing-home',
  'not-directory',
  'link-or-reparse',
  'alias-collision',
  'unsafe-home-path',
  'duplicate-home',
  'home-identity-unavailable',
  'identity-mismatch',
  'full-disk',
  'disk-check-failed',
  'verification-failed',
  'plan-failed',
  'delete-failed',
  'busy',
  'skipped',
  'ok',
  'binary',
  'linked',
  'unknown-entry',
  'over-limit',
  'unsafe-name',
  'unapproved-secret',
  'name-secret',
  'backslash',
  'bot-id',
  'bot-name',
  'bytes',
  'consistency',
  'created-at',
  'drive-letter',
  'empty-segment',
  'exporter-version',
  'file-bytes',
  'file-hash',
  'file-path',
  'files',
  'local',
  'missing-optional',
  'not-nfc',
  'not-object',
  'not-relative',
  'omissions',
  'reason',
  'reserved-name',
  'schema-version',
  'source',
  'too-many-files',
  'too-many-omissions',
  'total-bytes',
  'trailing-dot-space',
  'time-zone',
  'week-start',
  'daily-recent-day',
  'daily-weekly-checkpoint',
  'future-dated',
  'git-bundle-awaiting-proof',
  'git-bundle-latest-ref',
  'git-bundle-superseded',
  'pre-change-latest-scope',
  'pre-change-recent',
  'unknown-category',
  'unverified-manifest',
  'update-over-count',
  'update-within-count',
]);

export const OABC_BACKUP_UI_REASONS: readonly string[] = Object.freeze([
  ...FORWARDED_REASONS,
  'empty-path',
  'too-long',
  'control-character',
  'not-absolute',
  'unc-path',
  'device-path',
  'ads-stream',
  'traversal',
  'aliased-spelling',
  'short-name',
  'invalid-character',
  'device-name',
  'unsafe-approved-root',
  'duplicate-root-alias',
  'unsafe-protected-root',
  'root-missing',
  'root-not-directory',
  'outside-approved-root',
  'not-found',
  'link',
  'reparse-point',
  'hardlink',
  'protected-scope-overlap',
  'invalid-root',
  'unsafe-root',
  'root-invalid',
  'root-changed',
  'capability-required',
  'capability-expired',
  'category',
  'backup-id',
  'ambiguous',
  'root-mismatch',
  'snapshot-changed',
  'lock-not-owned',
  'reader-closed',
  'folder-changed',
  'missing-file',
  'payload-unreadable',
  'hash-mismatch',
  'size-mismatch',
  'unexpected-file',
  'invalid-path',
  'duplicate-path',
  'path-prefix',
  'not-included',
  'invalid-bots',
  'invalid-bot',
  'invalid-bot-home',
  'duplicate-bot',
  'unexpected-entry',
  'missing-verified-copy',
  'marker',
  'marker-bot-unknown',
  'owner-unknown',
  'kept-files',
  'cleaner-deleted',
  'cleaner-keep',
  'not-a-directory',
  'unexpected-entry-type',
  'too-large',
  'changed-during-read',
  'snapshot-unreadable',
  'missing-entry',
  'manifest-size',
  'hash-size',
  'manifest-unreadable',
  'hash-format',
  'manifest-json',
  'source-not-local',
  'manifest-not-canonical',
  'payload-link',
  'manifest-too-large',
  'duplicate-write',
  'cleanup',
  'write',
  'verify',
  'publish',
  'unsupported-option',
  'reader-failed',
  'invalid-reader',
  'invalid-policy',
  'invalid-now',
  'duplicate-snapshot',
  'unverified-local-copy',
  'foreign-local-copy',
  'too-many-snapshots',
  'unknown',
]);

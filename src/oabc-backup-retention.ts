// OABC P1 local foundation — pure backup retention policy and planner.
//
// This module is deliberately pure: it imports no filesystem, clock, route,
// broker, scheduler or UI code. `planRetention` returns typed decisions and
// candidate lists only. It never deletes, moves, writes or publishes anything.
// B2 must reverify each candidate under its operation lock immediately before
// deletion and stop without deleting if verification fails.
//
// Safety rules:
//   - A snapshot is planned from its **verified** manifest only. `createdAt`
//     comes from a manifest that parses exactly and whose canonical digest
//     matches the supplied `manifestSha256`.
//   - Missing/corrupt manifests, unknown categories, legacy snapshots and every
//     explicit protection marker are preserved. They are never prune candidates.
//   - Only `daily-bots` and `pre-change` snapshots can become automatic prune
//     candidates. `update` over-count entries are manual-purge candidates only.
//   - Calendar days and Monday-based weeks use the timezone frozen in the
//     policy. Ordering ties use UTC `createdAt` then `backupId`.
//   - The caller supplies `now`; the module never reads the clock.

import {
  type BackupConsistency,
  type VerifiedLocalCopy,
  BACKUP_CATEGORIES,
  isVerifiedLocalCopy,
  manifestSha256,
} from './oabc-backup';

export const RETENTION_POLICY_SCHEMA_VERSION = 1;
export const RETENTION_PLAN_SCHEMA_VERSION = 1;

const MAX_RETENTION_SNAPSHOTS = 5000;
const MAX_NAME_LENGTH = 200;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface RetentionPolicy {
  readonly schemaVersion: 1;
  /** IANA timezone captured from the recording machine and frozen in policy. */
  readonly timeZone: string;
  readonly weekStartsOn: 'monday';
  /** Latest snapshot per each of the most recent N successful days (daily). */
  readonly dailyKeepDays: number;
  /** Latest snapshot per each of the most recent N successful weeks (daily). */
  readonly weeklyCheckpoints: number;
  readonly preChangeKeepDays: number;
  /** Update checkpoints counted by snapshot count, latest first (1..20). */
  readonly updateCheckpoints: number;
  readonly preDeleteKeepDays: number;
  readonly migrationKeepDays: number;
}

export const RETENTION_PROTECTION_MARKERS = [
  'pinned',
  'in-use',
  'known-good',
  'd2-held',
  'unknown-legacy',
  'update-required',
  'journal-referenced',
  'referenced',
] as const;

export type RetentionProtection = (typeof RETENTION_PROTECTION_MARKERS)[number];

export interface ObservedRetentionSnapshot {
  readonly category: string;
  readonly backupId: string;
  /**
   * Sealed contract from full local snapshot verification under the prune
   * lock (`verifyBackupSnapshot(...).verifiedCopy`). Raw manifests, caller
   * payload arrays and foreign/imported copies are not accepted.
   */
  readonly localCopy: VerifiedLocalCopy;
  readonly protection?: readonly RetentionProtection[];
  /** Pre-change scope key. Defaults to `default`. */
  readonly scope?: string;
  /** Git bundle ref key. Defaults to `default`. */
  readonly ref?: string;
  /** Verified ledger approval for pre-delete retention. */
  readonly ownerApproved?: boolean;
  /** Canonical ISO-UTC time the owner approved the pre-delete. */
  readonly ownerApprovedAt?: string;
  /** Verified acceptance for migration retention. */
  readonly acceptanceApproved?: boolean;
  /** Canonical ISO-UTC time the acceptance was recorded. */
  readonly acceptanceApprovedAt?: string;
  /** Proof an alternative restore exists for a git bundle. */
  readonly alternativeRestoreProven?: boolean;
}

export type RetentionAction = 'keep' | 'auto-prune-candidate' | 'manual-purge-candidate' | 'preserve';

export type RetentionReason =
  | 'daily-recent-day'
  | 'daily-weekly-checkpoint'
  | 'daily-outside-window'
  | 'pre-change-recent'
  | 'pre-change-latest-scope'
  | 'pre-change-outside-window'
  | 'update-within-count'
  | 'update-over-count'
  | 'pre-delete-within-window'
  | 'pre-delete-expired'
  | 'pre-delete-awaiting-owner'
  | 'migration-within-window'
  | 'migration-expired'
  | 'migration-awaiting-acceptance'
  | 'git-bundle-latest-ref'
  | 'git-bundle-superseded'
  | 'git-bundle-awaiting-proof'
  | 'protected'
  | 'future-dated'
  | 'no-newer-verified-copy'
  | 'unverified-manifest'
  | 'unknown-category';

export interface RetentionDecision {
  readonly category: string;
  readonly backupId: string;
  readonly createdAt: string | null;
  readonly digest: string | null;
  readonly scope: string | null;
  readonly botId: string | null;
  readonly consistency: BackupConsistency | null;
  readonly partial: boolean;
  readonly omissionCount: number | null;
  readonly omissionsTruncated: boolean;
  readonly action: RetentionAction;
  readonly reason: RetentionReason;
  readonly protectedBy: readonly RetentionProtection[];
}

export interface RetentionPlan {
  readonly schemaVersion: 1;
  readonly evaluatedAt: string;
  readonly timeZone: string;
  readonly policy: RetentionPolicy;
  readonly decisions: readonly RetentionDecision[];
  readonly autoPruneCandidates: readonly RetentionDecision[];
  readonly manualPurgeCandidates: readonly RetentionDecision[];
  readonly kept: readonly RetentionDecision[];
  readonly preserved: readonly RetentionDecision[];
}

export type RetentionPlanFailureReason =
  | 'invalid-policy'
  | 'invalid-input'
  | 'invalid-now'
  | 'duplicate-snapshot'
  | 'identity-mismatch'
  | 'unverified-local-copy'
  | 'foreign-local-copy'
  | 'too-many-snapshots';

export type RetentionPlanResult =
  | { ok: true; plan: RetentionPlan }
  | { ok: false; reason: RetentionPlanFailureReason; message: string };

function failure(reason: RetentionPlanFailureReason, message: string): RetentionPlanResult {
  return { ok: false, reason, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSafeIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

const POLICY_FIELDS = new Set([
  'schemaVersion',
  'timeZone',
  'weekStartsOn',
  'dailyKeepDays',
  'weeklyCheckpoints',
  'preChangeKeepDays',
  'updateCheckpoints',
  'preDeleteKeepDays',
  'migrationKeepDays',
]);

/**
 * Validates a frozen retention policy. Unknown fields, unsupported timezones
 * and out-of-range counts fail closed instead of being defaulted.
 */
export function validateRetentionPolicy(raw: unknown): { ok: true; policy: RetentionPolicy } | { ok: false; reason: string; message: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not-object', message: 'retention policy must be an object' };
  for (const key of Object.keys(raw)) {
    if (!POLICY_FIELDS.has(key)) return { ok: false, reason: 'unknown-field', message: 'retention policy contains an unsupported field' };
  }
  if (raw.schemaVersion !== RETENTION_POLICY_SCHEMA_VERSION) {
    return { ok: false, reason: 'schema-version', message: 'retention policy schema is unsupported' };
  }
  if (!isValidTimeZone(raw.timeZone)) return { ok: false, reason: 'time-zone', message: 'retention policy timezone is invalid' };
  if (raw.weekStartsOn !== 'monday') return { ok: false, reason: 'week-start', message: 'weeks must start on Monday' };
  const ranges: ReadonlyArray<[keyof RetentionPolicy, number, number]> = [
    ['dailyKeepDays', 1, 365],
    ['weeklyCheckpoints', 0, 52],
    ['preChangeKeepDays', 1, 365],
    ['updateCheckpoints', 1, 20],
    ['preDeleteKeepDays', 1, 365],
    ['migrationKeepDays', 1, 365],
  ];
  const policy: Record<string, unknown> = {
    schemaVersion: RETENTION_POLICY_SCHEMA_VERSION,
    timeZone: raw.timeZone,
    weekStartsOn: 'monday',
  };
  for (const [field, min, max] of ranges) {
    const value = raw[field];
    if (!isSafeIntegerInRange(value, min, max)) {
      return { ok: false, reason: String(field), message: 'retention policy count is out of range' };
    }
    policy[field] = value;
  }
  return { ok: true, policy: Object.freeze(policy as unknown as RetentionPolicy) };
}

export interface CreateRetentionPolicyInput {
  readonly timeZone: string;
  readonly dailyKeepDays?: number;
  readonly weeklyCheckpoints?: number;
  readonly preChangeKeepDays?: number;
  readonly updateCheckpoints?: number;
  readonly preDeleteKeepDays?: number;
  readonly migrationKeepDays?: number;
}

/** Builds a policy from the DESIGN §6 defaults with an explicit timezone. */
export function createRetentionPolicy(input: CreateRetentionPolicyInput): RetentionPolicy {
  return {
    schemaVersion: RETENTION_POLICY_SCHEMA_VERSION,
    timeZone: input.timeZone,
    weekStartsOn: 'monday',
    dailyKeepDays: input.dailyKeepDays ?? 14,
    weeklyCheckpoints: input.weeklyCheckpoints ?? 4,
    preChangeKeepDays: input.preChangeKeepDays ?? 7,
    updateCheckpoints: input.updateCheckpoints ?? 3,
    preDeleteKeepDays: input.preDeleteKeepDays ?? 7,
    migrationKeepDays: input.migrationKeepDays ?? 30,
  };
}

interface CalendarParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function calendarParts(date: Date, timeZone: string): CalendarParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    era: 'short',
  }).formatToParts(date);
  let yearOfEra = 0;
  let month = 0;
  let day = 0;
  let beforeCommonEra = false;
  for (const part of parts) {
    if (part.type === 'year') yearOfEra = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'era') beforeCommonEra = part.value.startsWith('B');
  }
  // `Intl` reports 1 BC as year-of-era 1. Astronomical ISO year 0000 is the
  // same instant, so BC years must be shifted by one. Only non-negative
  // four-digit years reach this module (the manifest timestamp pattern), so
  // the result is 0000..9999 for every accepted `createdAt`.
  const year = beforeCommonEra ? 1 - yearOfEra : yearOfEra;
  return { year, month, day };
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Four-digit year so years below 100 keep their canonical ISO spelling.
 * A Monday computed from early year 0000 can fall in astronomical year -1;
 * that one expanded spelling is `-0001` and sorts before `0000`.
 */
function padYear(year: number): string {
  return year < 0 ? `-${String(-year).padStart(4, '0')}` : String(year).padStart(4, '0');
}

/**
 * Canonical calendar key (`YYYY-MM-DD`) for numeric parts. Characters are only
 * for display and matching: ordering must use {@link compareCalendarParts},
 * because expanded years (`10000`) and BCE years (`-0001`) are not sortable as
 * strings.
 */
function formatCalendarDay(parts: CalendarParts): string {
  return `${padYear(parts.year)}-${pad(parts.month)}-${pad(parts.day)}`;
}

/** Numeric, chronological comparison of calendar parts (years are variable width). */
function compareCalendarParts(left: CalendarParts, right: CalendarParts): number {
  if (left.year !== right.year) return left.year - right.year;
  if (left.month !== right.month) return left.month - right.month;
  return left.day - right.day;
}

/** Local calendar day parts in the frozen policy timezone. */
function retentionDayParts(createdAt: string, timeZone: string): CalendarParts {
  return calendarParts(new Date(createdAt), timeZone);
}

/** Monday-based week start (numeric parts) for a local calendar day. */
function startOfMondayWeek(parts: CalendarParts): CalendarParts {
  // `Date.UTC` maps years 0..99 to 1900..1999; setUTCFullYear keeps the year.
  const localMidnightUtc = new Date(0);
  localMidnightUtc.setUTCHours(0, 0, 0, 0);
  localMidnightUtc.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  const daysSinceMonday = (localMidnightUtc.getUTCDay() + 6) % 7;
  localMidnightUtc.setUTCDate(localMidnightUtc.getUTCDate() - daysSinceMonday);
  return {
    year: localMidnightUtc.getUTCFullYear(),
    month: localMidnightUtc.getUTCMonth() + 1,
    day: localMidnightUtc.getUTCDate(),
  };
}

/** Calendar-day key (`YYYY-MM-DD`) in the frozen policy timezone. */
export function retentionDayKey(createdAt: string, timeZone: string): string {
  return formatCalendarDay(retentionDayParts(createdAt, timeZone));
}

/** Monday-based week key (`YYYY-MM-DD` of that week's Monday) in `timeZone`. */
export function retentionWeekKey(createdAt: string, timeZone: string): string {
  return formatCalendarDay(startOfMondayWeek(retentionDayParts(createdAt, timeZone)));
}

interface NormalizedEntry {
  readonly index: number;
  readonly category: string;
  readonly backupId: string;
  readonly createdAt: string | null;
  readonly createdAtMs: number;
  readonly digest: string | null;
  readonly botId: string | null;
  readonly consistency: BackupConsistency | null;
  readonly omissionCount: number | null;
  readonly omissionsTruncated: boolean;
  readonly scope: string;
  readonly ref: string;
  readonly protection: readonly RetentionProtection[];
  readonly ownerApproved: boolean;
  readonly ownerApprovedAt: string | null;
  readonly acceptanceApproved: boolean;
  readonly acceptanceApprovedAt: string | null;
  readonly alternativeRestoreProven: boolean;
}

const ENTRY_FIELDS = new Set([
  'category',
  'backupId',
  'localCopy',
  'protection',
  'scope',
  'ref',
  'ownerApproved',
  'ownerApprovedAt',
  'acceptanceApproved',
  'acceptanceApprovedAt',
  'alternativeRestoreProven',
]);

function normalizeProtection(raw: unknown): readonly RetentionProtection[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<RetentionProtection>();
  for (const value of raw) {
    if (typeof value !== 'string' || !(RETENTION_PROTECTION_MARKERS as readonly string[]).includes(value)) return null;
    if (seen.has(value as RetentionProtection)) return null;
    seen.add(value as RetentionProtection);
  }
  return Object.freeze([...seen]);
}

function normalizeName(value: unknown): string | null {
  if (value === undefined) return 'default';
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_NAME_LENGTH || CONTROL_CHAR_PATTERN.test(value)) return null;
  return value;
}

function compareEntryAsc(left: NormalizedEntry, right: NormalizedEntry): number {
  if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
  if (left.backupId === right.backupId) return 0;
  return left.backupId < right.backupId ? -1 : 1;
}

interface CalendarRow {
  readonly entry: NormalizedEntry;
  readonly day: CalendarParts;
  readonly dayKey: string;
  readonly week: CalendarParts;
  readonly weekKey: string;
}

function calendarRows(entries: readonly NormalizedEntry[], timeZone: string): CalendarRow[] {
  return entries.map((entry) => {
    const day = retentionDayParts(entry.createdAt!, timeZone);
    const week = startOfMondayWeek(day);
    return { entry, day, dayKey: formatCalendarDay(day), week, weekKey: formatCalendarDay(week) };
  });
}

/**
 * Selects the canonical keys of the `limit` chronologically newest distinct
 * days or week starts. Sorted by numeric year/month/day, never by string, so a
 * local year 10000 sorts after 9999 and BCE years sort before year zero.
 */
function distinctCalendarKeysDescending(
  rows: readonly CalendarRow[],
  partsOf: (row: CalendarRow) => CalendarParts,
  keyOf: (row: CalendarRow) => string,
  limit: number,
): Set<string> {
  const newestFirst = [...rows].sort((left, right) => compareCalendarParts(partsOf(right), partsOf(left)));
  const keys = new Set<string>();
  for (const row of newestFirst) {
    if (keys.size >= limit) break;
    keys.add(keyOf(row));
  }
  return keys;
}

interface DecisionState {
  action: RetentionAction;
  reason: RetentionReason;
}

const CATEGORY_ORDER = new Map<string, number>(BACKUP_CATEGORIES.map((category, index) => [category, index]));

function sortDecisions(decisions: readonly RetentionDecision[]): RetentionDecision[] {
  return [...decisions].sort((left, right) => {
    const leftOrder = CATEGORY_ORDER.get(left.category) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = CATEGORY_ORDER.get(right.category) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    const leftMs = left.createdAt === null ? -1 : Date.parse(left.createdAt);
    const rightMs = right.createdAt === null ? -1 : Date.parse(right.createdAt);
    if (leftMs !== rightMs) return leftMs - rightMs;
    if (left.backupId === right.backupId) return 0;
    return left.backupId < right.backupId ? -1 : 1;
  });
}

function applyProtection(state: DecisionState, entry: NormalizedEntry): void {
  if (entry.protection.length > 0) {
    state.action = 'preserve';
    state.reason = 'protected';
  }
}

function pickLatestPreferringComplete(entries: readonly NormalizedEntry[]): NormalizedEntry | null {
  if (entries.length === 0) return null;
  const complete = entries.filter((entry) => entry.consistency !== 'partial');
  const pool = complete.length > 0 ? complete : entries;
  return [...pool].sort(compareEntryAsc).at(-1)!;
}

function markLatest(map: Map<number, DecisionState>, entries: readonly NormalizedEntry[], state: DecisionState): void {
  const latest = pickLatestPreferringComplete(entries);
  if (!latest) return;
  map.set(latest.index, state);
}

function newerCopyGroupKey(entry: NormalizedEntry): string {
  if (entry.category === 'pre-change') {
    return `pre-change\u0000${entry.botId ?? ''}\u0000${entry.scope}`;
  }
  return `${entry.category}\u0000${entry.botId ?? ''}`;
}

/**
 * DESIGN C: prune only after a newer verified copy for that bot/category, and
 * a partial pack never replaces a complete copy. For pre-change packs the
 * scope is part of the identity as well.
 */
function hasNewerReplacement(
  entry: NormalizedEntry,
  entries: readonly NormalizedEntry[],
  futureDated: ReadonlySet<number>,
): boolean {
  const group = newerCopyGroupKey(entry);
  return entries.some((other) => {
    if (other.index === entry.index || other.createdAt === null || futureDated.has(other.index)) return false;
    if (newerCopyGroupKey(other) !== group) return false;
    if (compareEntryAsc(other, entry) <= 0) return false;
    return entry.consistency !== 'partial' ? other.consistency === 'stable' : true;
  });
}

/**
 * Plans retention from sealed local-copy verification contracts. The caller
 * must populate `localCopy` only from full local snapshot verification under
 * the prune lock (for example `verifyBackupSnapshot(...).verifiedCopy`);
 * missing, forged, foreign or corrupt copies fail closed. Nothing is deleted
 * here; the result only classifies snapshots and names candidates a later
 * chunk may prune or require an owner to purge manually.
 */
export function planRetention(
  policyRaw: unknown,
  observed: readonly ObservedRetentionSnapshot[],
  options: { readonly now: string },
): RetentionPlanResult {
  const policyResult = validateRetentionPolicy(policyRaw);
  if (!policyResult.ok) return failure('invalid-policy', policyResult.message);
  const policy = policyResult.policy;
  if (!isPlainObject(options) || !isValidIsoUtc(options.now)) {
    return failure('invalid-now', 'now must be canonical ISO UTC');
  }
  const nowMs = Date.parse(options.now);
  if (!Array.isArray(observed)) return failure('invalid-input', 'observed snapshots must be an array');
  if (observed.length > MAX_RETENTION_SNAPSHOTS) return failure('too-many-snapshots', 'too many snapshots to evaluate');

  const entries: NormalizedEntry[] = [];
  const seenIdentity = new Set<string>();
  for (let index = 0; index < observed.length; index += 1) {
    const raw = observed[index];
    if (!isPlainObject(raw)) return failure('invalid-input', 'observed snapshot entry is invalid');
    for (const key of Object.keys(raw)) {
      if (!ENTRY_FIELDS.has(key)) return failure('invalid-input', 'observed snapshot contains an unsupported field');
    }
    const category = raw.category;
    if (typeof category !== 'string' || !category.trim() || category.length > 64 || CONTROL_CHAR_PATTERN.test(category)) {
      return failure('invalid-input', 'snapshot category is invalid');
    }
    const backupId = raw.backupId;
    if (typeof backupId !== 'string' || !BACKUP_ID_PATTERN.test(backupId)) {
      return failure('invalid-input', 'snapshot backup id is invalid');
    }
    const identity = `${category}/${backupId}`;
    if (seenIdentity.has(identity)) return failure('duplicate-snapshot', 'duplicate snapshot identity');
    seenIdentity.add(identity);
    const protection = normalizeProtection(raw.protection);
    if (protection === null) return failure('invalid-input', 'snapshot protection marker is invalid');
    const scope = normalizeName(raw.scope);
    if (scope === null) return failure('invalid-input', 'snapshot scope key is invalid');
    const ref = normalizeName(raw.ref);
    if (ref === null) return failure('invalid-input', 'snapshot ref key is invalid');
    for (const flag of ['ownerApproved', 'acceptanceApproved', 'alternativeRestoreProven']) {
      if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
        return failure('invalid-input', 'snapshot approval flag is invalid');
      }
    }

    const approvalPairs: ReadonlyArray<readonly ['ownerApproved' | 'acceptanceApproved', 'ownerApprovedAt' | 'acceptanceApprovedAt']> = [
      ['ownerApproved', 'ownerApprovedAt'],
      ['acceptanceApproved', 'acceptanceApprovedAt'],
    ];
    for (const [flag, timestampField] of approvalPairs) {
      const approved = raw[flag] === true;
      const approvedAt = raw[timestampField];
      if (approvedAt !== undefined && !isValidIsoUtc(approvedAt)) {
        return failure('invalid-input', 'snapshot approval timestamp is not canonical ISO UTC');
      }
      if (approvedAt !== undefined && !approved) {
        return failure('invalid-input', 'snapshot approval timestamp requires a true approval flag');
      }
      if (approved && approvedAt === undefined) {
        return failure('invalid-input', 'snapshot approval flag requires a canonical timestamp');
      }
    }

    const localCopy = raw.localCopy;
    if (!isVerifiedLocalCopy(localCopy)) {
      return failure('unverified-local-copy', 'observed snapshot must carry a verified local-copy contract');
    }
    const manifest = localCopy.manifest;
    if (manifest.backupId !== backupId) {
      return failure('identity-mismatch', 'manifest backup id differs from the observed snapshot');
    }
    if (manifest.category !== category) {
      return failure('identity-mismatch', 'manifest category differs from the observed snapshot');
    }
    if (manifest.source.kind !== 'local') {
      return failure('foreign-local-copy', 'foreign or imported packs cannot justify retention pruning');
    }
    const actualDigest = manifestSha256(manifest);
    if (actualDigest !== localCopy.manifestSha256 || !HASH_PATTERN.test(localCopy.manifestSha256)) {
      return failure('unverified-local-copy', 'verified local-copy digest does not match its manifest');
    }
    const createdAt: string | null = manifest.createdAt;
    const digest: string | null = actualDigest;
    const botId: string | null = manifest.botId ?? null;
    const consistency: BackupConsistency | null = manifest.consistency;
    const omissionCount: number | null = manifest.omissions.length;
    const omissionsTruncated = manifest.omissionsTruncated === true;

    const ownerApprovedAt = typeof raw.ownerApprovedAt === 'string' ? raw.ownerApprovedAt : null;
    const acceptanceApprovedAt = typeof raw.acceptanceApprovedAt === 'string' ? raw.acceptanceApprovedAt : null;
    if (createdAt !== null) {
      const createdAtMs = Date.parse(createdAt);
      for (const approvedAt of [ownerApprovedAt, acceptanceApprovedAt]) {
        if (approvedAt !== null && Date.parse(approvedAt) < createdAtMs) {
          return failure('invalid-input', 'snapshot approval timestamp predates the snapshot');
        }
      }
    }

    entries.push({
      index,
      category,
      backupId,
      createdAt,
      createdAtMs: createdAt === null ? 0 : Date.parse(createdAt),
      digest,
      botId,
      consistency,
      omissionCount,
      omissionsTruncated,
      scope,
      ref,
      protection,
      ownerApproved: raw.ownerApproved === true,
      ownerApprovedAt,
      acceptanceApproved: raw.acceptanceApproved === true,
      acceptanceApprovedAt,
      alternativeRestoreProven: raw.alternativeRestoreProven === true,
    });
  }

  const states = new Map<number, DecisionState>();
  const futureDated = new Set<number>();
  for (const entry of entries) {
    if (entry.createdAt !== null && entry.createdAtMs > nowMs) {
      // A future timestamp is not evidence of a successful day or count slot;
      // preserve it explicitly and exclude it from every window.
      states.set(entry.index, { action: 'preserve', reason: 'future-dated' });
      futureDated.add(entry.index);
    } else {
      states.set(entry.index, { action: 'preserve', reason: 'unverified-manifest' });
    }
  }

  const byCategory = new Map<string, NormalizedEntry[]>();
  for (const entry of entries) {
    if (entry.createdAt === null || futureDated.has(entry.index)) continue;
    const list = byCategory.get(entry.category) ?? [];
    list.push(entry);
    byCategory.set(entry.category, list);
  }

  // --- daily-bots: per bot, latest per recent successful day + weekly ------
  const daily = byCategory.get('daily-bots') ?? [];
  if (daily.length > 0) {
    const dailyByBot = new Map<string, NormalizedEntry[]>();
    for (const entry of daily) {
      const botKey = entry.botId ?? '';
      (dailyByBot.get(botKey) ?? dailyByBot.set(botKey, []).get(botKey)!).push(entry);
    }
    for (const botEntries of dailyByBot.values()) {
      // Partial copies never occupy successful-day or weekly checkpoint slots.
      const completeEntries = botEntries.filter((entry) => entry.consistency === 'stable');
      const rows = calendarRows(completeEntries, policy.timeZone);
      const keptDays = distinctCalendarKeysDescending(rows, (row) => row.day, (row) => row.dayKey, policy.dailyKeepDays);
      const keptWeeks = distinctCalendarKeysDescending(rows, (row) => row.week, (row) => row.weekKey, policy.weeklyCheckpoints);
      const byDay = new Map<string, NormalizedEntry[]>();
      const byWeek = new Map<string, NormalizedEntry[]>();
      for (const row of rows) {
        (byDay.get(row.dayKey) ?? byDay.set(row.dayKey, []).get(row.dayKey)!).push(row.entry);
        (byWeek.get(row.weekKey) ?? byWeek.set(row.weekKey, []).get(row.weekKey)!).push(row.entry);
      }
      for (const dayKey of keptDays) {
        markLatest(states, byDay.get(dayKey) ?? [], { action: 'keep', reason: 'daily-recent-day' });
      }
      for (const weekKey of keptWeeks) {
        markLatest(states, byWeek.get(weekKey) ?? [], { action: 'keep', reason: 'daily-weekly-checkpoint' });
      }
      for (const entry of botEntries) {
        const state = states.get(entry.index)!;
        if (state.action === 'keep') continue;
        state.reason = 'daily-outside-window';
        state.action = 'auto-prune-candidate';
        applyProtection(state, entry);
      }
    }
  }

  // --- pre-change: recent days + latest per scope --------------------------
  const preChange = byCategory.get('pre-change') ?? [];
  if (preChange.length > 0) {
    const completePreChange = preChange.filter((entry) => entry.consistency === 'stable');
    const rows = calendarRows(completePreChange, policy.timeZone);
    const keptDays = distinctCalendarKeysDescending(rows, (row) => row.day, (row) => row.dayKey, policy.preChangeKeepDays);
    for (const row of rows) {
      if (keptDays.has(row.dayKey)) {
        states.set(row.entry.index, { action: 'keep', reason: 'pre-change-recent' });
      }
    }
    const byScope = new Map<string, NormalizedEntry[]>();
    for (const entry of preChange) {
      (byScope.get(entry.scope) ?? byScope.set(entry.scope, []).get(entry.scope)!).push(entry);
    }
    for (const scopeEntries of byScope.values()) {
      markLatest(states, scopeEntries, { action: 'keep', reason: 'pre-change-latest-scope' });
    }
    for (const entry of preChange) {
      const state = states.get(entry.index)!;
      if (state.action === 'keep') continue;
      state.reason = 'pre-change-outside-window';
      state.action = 'auto-prune-candidate';
      applyProtection(state, entry);
    }
  }

  // --- update: count-based, manual purge only ------------------------------
  const update = [...(byCategory.get('update') ?? [])].sort(compareEntryAsc).reverse();
  for (const [position, entry] of update.entries()) {
    const state: DecisionState = position < policy.updateCheckpoints
      ? { action: 'keep', reason: 'update-within-count' }
      : { action: 'manual-purge-candidate', reason: 'update-over-count' };
    states.set(entry.index, state);
    applyProtection(state, entry);
  }

  // --- pre-delete / migration: ledger-gated windows ------------------------
  const windowed: ReadonlyArray<{
    category: string;
    days: number;
    approval: 'ownerApproved' | 'acceptanceApproved';
    approvalAt: 'ownerApprovedAt' | 'acceptanceApprovedAt';
    awaiting: RetentionReason;
    within: RetentionReason;
    expired: RetentionReason;
  }> = [
    {
      category: 'pre-delete',
      days: policy.preDeleteKeepDays,
      approval: 'ownerApproved',
      approvalAt: 'ownerApprovedAt',
      awaiting: 'pre-delete-awaiting-owner',
      within: 'pre-delete-within-window',
      expired: 'pre-delete-expired',
    },
    {
      category: 'migration',
      days: policy.migrationKeepDays,
      approval: 'acceptanceApproved',
      approvalAt: 'acceptanceApprovedAt',
      awaiting: 'migration-awaiting-acceptance',
      within: 'migration-within-window',
      expired: 'migration-expired',
    },
  ];
  for (const rule of windowed) {
    for (const entry of byCategory.get(rule.category) ?? []) {
      let state: DecisionState;
      const approvedAt = entry[rule.approvalAt];
      if (!entry[rule.approval] || approvedAt === null) {
        state = { action: 'preserve', reason: rule.awaiting };
      } else if (nowMs - Date.parse(approvedAt) <= rule.days * 24 * 60 * 60 * 1000) {
        state = { action: 'keep', reason: rule.within };
      } else {
        state = { action: 'manual-purge-candidate', reason: rule.expired };
      }
      states.set(entry.index, state);
      applyProtection(state, entry);
    }
  }

  // --- git bundles: latest per ref, purge only after proof -----------------
  const bundles = byCategory.get('git-bundles') ?? [];
  if (bundles.length > 0) {
    const byRef = new Map<string, NormalizedEntry[]>();
    for (const entry of bundles) {
      (byRef.get(entry.ref) ?? byRef.set(entry.ref, []).get(entry.ref)!).push(entry);
    }
    for (const refEntries of byRef.values()) {
      markLatest(states, refEntries, { action: 'keep', reason: 'git-bundle-latest-ref' });
    }
    for (const entry of bundles) {
      const state = states.get(entry.index)!;
      if (state.action === 'keep') continue;
      const next: DecisionState = entry.alternativeRestoreProven
        ? { action: 'manual-purge-candidate', reason: 'git-bundle-superseded' }
        : { action: 'preserve', reason: 'git-bundle-awaiting-proof' };
      applyProtection(next, entry);
      states.set(entry.index, next);
    }
  }

  // --- prune only after a newer verified copy for that bot/category --------
  for (const entry of entries) {
    const state = states.get(entry.index)!;
    if (state.action === 'auto-prune-candidate' && !hasNewerReplacement(entry, entries, futureDated)) {
      state.action = 'preserve';
      state.reason = 'no-newer-verified-copy';
    }
  }

  // --- unknown/legacy categories are always preserved ----------------------
  for (const entry of entries) {
    // Category is caller-supplied even when the manifest is unverified, so an
    // unknown/legacy category can be named safely before the generic reason.
    if (!(BACKUP_CATEGORIES as readonly string[]).includes(entry.category)) {
      states.set(entry.index, { action: 'preserve', reason: 'unknown-category' });
      continue;
    }
    if (entry.createdAt === null) {
      const state = states.get(entry.index)!;
      state.action = 'preserve';
      state.reason = 'unverified-manifest';
    }
  }

  const decisions = sortDecisions(entries.map((entry) => {
    const state = states.get(entry.index)!;
    return Object.freeze({
      category: entry.category,
      backupId: entry.backupId,
      createdAt: entry.createdAt,
      digest: entry.digest,
      scope: entry.createdAt === null ? null : entry.scope,
      botId: entry.createdAt === null ? null : entry.botId,
      consistency: entry.createdAt === null ? null : entry.consistency,
      partial: entry.createdAt === null ? false : entry.consistency === 'partial',
      omissionCount: entry.createdAt === null ? null : entry.omissionCount,
      omissionsTruncated: entry.createdAt === null ? false : entry.omissionsTruncated,
      action: state.action,
      reason: state.reason,
      protectedBy: entry.protection,
    }) satisfies RetentionDecision;
  }));

  const plan: RetentionPlan = Object.freeze({
    schemaVersion: RETENTION_PLAN_SCHEMA_VERSION,
    evaluatedAt: options.now,
    timeZone: policy.timeZone,
    policy,
    decisions: Object.freeze(decisions),
    autoPruneCandidates: Object.freeze(decisions.filter((decision) => decision.action === 'auto-prune-candidate')),
    manualPurgeCandidates: Object.freeze(decisions.filter((decision) => decision.action === 'manual-purge-candidate')),
    kept: Object.freeze(decisions.filter((decision) => decision.action === 'keep')),
    preserved: Object.freeze(decisions.filter((decision) => decision.action === 'preserve')),
  });
  return { ok: true, plan };
}

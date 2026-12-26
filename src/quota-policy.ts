// OABC P1 shared quota policy evaluator (quota-policy.json schema 1).
//
// This module is deliberately independent of the live quota-check adapter
// (`src/adapters/quota.ts`). Nothing here is wired into routes or Auto-pick
// yet: P1 freezes the evaluator + fixtures, P3 switches production over.
//
// Evaluation order follows DESIGN.md §4:
//   1. Orca account identity / availability.
//   2. Owner-verified, fresh windows only; missing or suspicious data is unknown.
//   3. Verified stop wins for every role; verified reserve skips workers/reviewers.
//   4. Unknown policy is applied last and can never bypass a verified gate.

export type QuotaRole = 'coordinator' | 'worker' | 'reviewer';
export type QuotaWindowKey = 'fiveHour' | 'weekly' | 'monthly';
export type QuotaProviderId = 'claude' | 'codex' | 'opencodeGo' | 'antigravity';

export interface QuotaReserveThresholds {
  fiveHour: number;
  weekly: number;
}

export interface QuotaStopThresholds {
  fiveHour: number;
  weekly: number;
  monthly: number;
}

export interface QuotaThresholds {
  reserve: QuotaReserveThresholds;
  stop: QuotaStopThresholds;
  highFiveHour: number;
}

/** Only windows that differ from `defaults` are expected in an override. */
export interface QuotaPolicyOverride {
  reserve?: Partial<QuotaReserveThresholds>;
  stop?: Partial<QuotaStopThresholds>;
  highFiveHour?: number;
}

export type QuotaReserveForMode = 'main' | 'allCoordinators' | 'custom';

export interface QuotaUnknownPolicy {
  /** 2.1 — an Active provider whose quota cannot be read is still usable. */
  allowActive: boolean;
  /** 2.2 — numbers whose account cannot be confirmed are usable with a warning. */
  allowMismatch: boolean;
  /** 2.3 — workers/reviewers may use the coordinator provider when it is unreadable. */
  allowCoordinatorForWorkers: boolean;
}

export interface QuotaPolicyV1 {
  schemaVersion: 1;
  defaults: {
    reserve: QuotaReserveThresholds;
    stop: QuotaStopThresholds;
  };
  overrides: Record<string, QuotaPolicyOverride>;
  reserveFor: {
    mode: QuotaReserveForMode;
    bots: string[];
  };
  unknown: QuotaUnknownPolicy;
  maxCacheAgeMinutes: number;
  zeroPercentWithoutResetIsUnknown: boolean;
  highFiveHour: number;
}

/** Documented schema 1 defaults. A real policy file may only override these. */
export const DEFAULT_QUOTA_POLICY: QuotaPolicyV1 = {
  schemaVersion: 1,
  defaults: {
    reserve: { fiveHour: 65, weekly: 75 },
    stop: { fiveHour: 90, weekly: 95, monthly: 98 },
  },
  overrides: {},
  // Owner decision (2026-12-08): reserve only the main coordinator by default.
  // `allCoordinators` and `custom` remain advanced options.
  reserveFor: { mode: 'main', bots: [] },
  unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: false },
  maxCacheAgeMinutes: 15,
  zeroPercentWithoutResetIsUnknown: true,
  highFiveHour: 50,
};

export const QUOTA_POLICY_SCHEMA_VERSION = 1;

/**
 * Fail-closed policy used when `quota-policy.json` cannot be read or fails
 * validation. It must never widen permission: the Grill Me 2.1/2.2 switches are
 * forced off (instead of the permissive documented defaults), so an invalid
 * file can never turn an owner-disabled unknown/mismatch path back on. Callers
 * must still surface the `corrupt` state to the UI; this function only supplies
 * the runtime thresholds.
 */
export function invalidQuotaPolicyFallback(): QuotaPolicyV1 {
  return {
    ...DEFAULT_QUOTA_POLICY,
    defaults: {
      reserve: { ...DEFAULT_QUOTA_POLICY.defaults.reserve },
      stop: { ...DEFAULT_QUOTA_POLICY.defaults.stop },
    },
    overrides: {},
    reserveFor: { mode: DEFAULT_QUOTA_POLICY.reserveFor.mode, bots: [] },
    unknown: { allowActive: false, allowMismatch: false, allowCoordinatorForWorkers: false },
  };
}

/**
 * Hard server-side cap for `maxCacheAgeMinutes`. The UI edits a bounded value,
 * but the API must enforce the ceiling itself so a crafted policy cannot make
 * the console trust a stale reading for an unbounded time.
 */
export const MAX_QUOTA_CACHE_AGE_MINUTES = 1440;

/** Allowed keys of the `/api/quota-policy` write envelope. */
export const QUOTA_POLICY_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'operation',
  'expectedRevision',
  'policy',
  'currentPassword',
  'overwriteCorrupt',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

interface ReadResult<T> {
  ok: boolean;
  value: T;
}

function readPercent(value: unknown, fallback: number): ReadResult<number> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) {
    return { ok: true, value };
  }
  return { ok: false, value: fallback };
}

function readBoolean(value: unknown, fallback: boolean): ReadResult<boolean> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value === 'boolean') return { ok: true, value };
  return { ok: false, value: fallback };
}

function readPositiveNumber(value: unknown, fallback: number): ReadResult<number> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { ok: true, value };
  }
  return { ok: false, value: fallback };
}

/** Reads an optional nested object, rejecting a malformed non-object value. */
function optionalRecord(
  parent: Record<string, unknown>,
  key: string,
): ReadResult<Record<string, unknown>> {
  const value = parent[key];
  if (value === undefined) return { ok: true, value: {} };
  const record = asRecord(value);
  return record ? { ok: true, value: record } : { ok: false, value: {} };
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Normalizes a raw `quota-policy.json` payload. Returns `null` for a missing or
 * wrong schema marker, malformed safety switches, or any numeric value outside
 * the contract. Missing optional fields fall back to documented defaults; an
 * invalid policy is never silently repaired into an eligible one.
 */
export function normalizeQuotaPolicy(raw: unknown): QuotaPolicyV1 | null {
  const record = asRecord(raw);
  if (!record) return null;
  // An explicit numeric schema-1 marker is required. Aliases are accepted only
  // when they carry the exact literal 1, and any contradictory marker rejects.
  const markers = [record.schemaVersion, record.schema, record.version].filter(
    (value) => value !== undefined,
  );
  if (markers.length === 0 || markers.some((value) => value !== QUOTA_POLICY_SCHEMA_VERSION)) {
    return null;
  }

  const defaultsResult = optionalRecord(record, 'defaults');
  if (!defaultsResult.ok) return null;
  const reserveResult = optionalRecord(defaultsResult.value, 'reserve');
  if (!reserveResult.ok) return null;
  const stopResult = optionalRecord(defaultsResult.value, 'stop');
  if (!stopResult.ok) return null;

  const reserveFiveHour = readPercent(
    reserveResult.value.fiveHour,
    DEFAULT_QUOTA_POLICY.defaults.reserve.fiveHour,
  );
  const reserveWeekly = readPercent(
    reserveResult.value.weekly,
    DEFAULT_QUOTA_POLICY.defaults.reserve.weekly,
  );
  const stopFiveHour = readPercent(
    stopResult.value.fiveHour,
    DEFAULT_QUOTA_POLICY.defaults.stop.fiveHour,
  );
  const stopWeekly = readPercent(
    stopResult.value.weekly,
    DEFAULT_QUOTA_POLICY.defaults.stop.weekly,
  );
  const stopMonthly = readPercent(
    stopResult.value.monthly,
    DEFAULT_QUOTA_POLICY.defaults.stop.monthly,
  );
  if (
    !reserveFiveHour.ok ||
    !reserveWeekly.ok ||
    !stopFiveHour.ok ||
    !stopWeekly.ok ||
    !stopMonthly.ok
  ) {
    return null;
  }
  // A reserve threshold at or above its stop threshold makes the reserve
  // state unreachable and is a contradictory policy: reject it instead of
  // silently repairing it. (The stop gate still wins at runtime.)
  if (reserveFiveHour.value >= stopFiveHour.value || reserveWeekly.value >= stopWeekly.value) {
    return null;
  }

  const overridesResult = optionalRecord(record, 'overrides');
  if (!overridesResult.ok) return null;
  // Null prototype so a provider key of `__proto__`/`constructor` is stored as
  // a plain own property instead of mutating the object prototype.
  const overrides: Record<string, QuotaPolicyOverride> = Object.create(null);
  for (const [provider, value] of Object.entries(overridesResult.value)) {
    const item = asRecord(value);
    if (!item) return null;
    const override: QuotaPolicyOverride = {};
    const rawReserveResult = optionalRecord(item, 'reserve');
    if (!rawReserveResult.ok) return null;
    const rawReserve = rawReserveResult.value;
    const nextReserve: Partial<QuotaReserveThresholds> = {};
    if (rawReserve.fiveHour !== undefined) {
      const read = readPercent(rawReserve.fiveHour, 0);
      if (!read.ok) return null;
      nextReserve.fiveHour = read.value;
    }
    if (rawReserve.weekly !== undefined) {
      const read = readPercent(rawReserve.weekly, 0);
      if (!read.ok) return null;
      nextReserve.weekly = read.value;
    }
    if (Object.keys(nextReserve).length > 0) override.reserve = nextReserve;

    const rawStopResult = optionalRecord(item, 'stop');
    if (!rawStopResult.ok) return null;
    const rawStop = rawStopResult.value;
    const nextStop: Partial<QuotaStopThresholds> = {};
    if (rawStop.fiveHour !== undefined) {
      const read = readPercent(rawStop.fiveHour, 0);
      if (!read.ok) return null;
      nextStop.fiveHour = read.value;
    }
    if (rawStop.weekly !== undefined) {
      const read = readPercent(rawStop.weekly, 0);
      if (!read.ok) return null;
      nextStop.weekly = read.value;
    }
    if (rawStop.monthly !== undefined) {
      const read = readPercent(rawStop.monthly, 0);
      if (!read.ok) return null;
      nextStop.monthly = read.value;
    }
    if (Object.keys(nextStop).length > 0) override.stop = nextStop;

    if (item.highFiveHour !== undefined) {
      const read = readPercent(item.highFiveHour, 0);
      if (!read.ok) return null;
      override.highFiveHour = read.value;
    }
    if (Object.keys(override).length > 0) overrides[provider] = override;
  }

  const reserveForResult = optionalRecord(record, 'reserveFor');
  if (!reserveForResult.ok) return null;
  const reserveFor = reserveForResult.value;
  let mode: QuotaReserveForMode = DEFAULT_QUOTA_POLICY.reserveFor.mode;
  if (reserveFor.mode !== undefined) {
    if (reserveFor.mode === 'main' || reserveFor.mode === 'custom' || reserveFor.mode === 'allCoordinators') {
      mode = reserveFor.mode;
    } else {
      return null;
    }
  }
  let bots: string[] = [];
  if (reserveFor.bots !== undefined) {
    // The custom reserve list is a selection, not a suggestion: malformed,
    // blank or duplicate IDs reject the policy instead of being filtered into
    // a different selection. IDs are exact bot keys, so untrimmed entries
    // would not match `bot.json` and are rejected too.
    if (!Array.isArray(reserveFor.bots)) return null;
    const seenBots = new Set<string>();
    const parsedBots: string[] = [];
    for (const entry of reserveFor.bots) {
      if (typeof entry !== 'string') return null;
      if (!entry || entry !== entry.trim()) return null;
      if (seenBots.has(entry)) return null;
      seenBots.add(entry);
      parsedBots.push(entry);
    }
    bots = parsedBots;
  }
  if (mode === 'custom') {
    // Custom reserve must name at least one real bot ID.
    if (bots.length === 0) return null;
  } else {
    bots = [];
  }

  const unknownResult = optionalRecord(record, 'unknown');
  if (!unknownResult.ok) return null;
  const unknown = unknownResult.value;
  const allowActive = readBoolean(unknown.allowActive, DEFAULT_QUOTA_POLICY.unknown.allowActive);
  const allowMismatch = readBoolean(unknown.allowMismatch, DEFAULT_QUOTA_POLICY.unknown.allowMismatch);
  const allowCoordinatorForWorkers = readBoolean(
    unknown.allowCoordinatorForWorkers,
    DEFAULT_QUOTA_POLICY.unknown.allowCoordinatorForWorkers,
  );
  if (!allowActive.ok || !allowMismatch.ok || !allowCoordinatorForWorkers.ok) return null;

  const maxCacheAgeMinutes = readPositiveNumber(
    record.maxCacheAgeMinutes,
    DEFAULT_QUOTA_POLICY.maxCacheAgeMinutes,
  );
  if (!maxCacheAgeMinutes.ok) return null;
  if (maxCacheAgeMinutes.value > MAX_QUOTA_CACHE_AGE_MINUTES) return null;
  const zeroPercentWithoutResetIsUnknown = readBoolean(
    record.zeroPercentWithoutResetIsUnknown,
    DEFAULT_QUOTA_POLICY.zeroPercentWithoutResetIsUnknown,
  );
  if (!zeroPercentWithoutResetIsUnknown.ok) return null;
  const highFiveHour = readPercent(record.highFiveHour, DEFAULT_QUOTA_POLICY.highFiveHour);
  if (!highFiveHour.ok) return null;

  return {
    schemaVersion: QUOTA_POLICY_SCHEMA_VERSION,
    defaults: {
      reserve: { fiveHour: reserveFiveHour.value, weekly: reserveWeekly.value },
      stop: {
        fiveHour: stopFiveHour.value,
        weekly: stopWeekly.value,
        monthly: stopMonthly.value,
      },
    },
    // Rebuild a plain object for the public shape after the null-prototype
    // accumulation above; `Object.fromEntries` defines `__proto__` as an own
    // data property instead of invoking the setter.
    overrides: Object.fromEntries(Object.entries(overrides)),
    reserveFor: { mode, bots },
    unknown: {
      allowActive: allowActive.value,
      allowMismatch: allowMismatch.value,
      allowCoordinatorForWorkers: allowCoordinatorForWorkers.value,
    },
    maxCacheAgeMinutes: maxCacheAgeMinutes.value,
    zeroPercentWithoutResetIsUnknown: zeroPercentWithoutResetIsUnknown.value,
    highFiveHour: highFiveHour.value,
  };
}

/** Resolves defaults + the provider's partial override. */
export function resolveQuotaThresholds(policy: QuotaPolicyV1, provider: string): QuotaThresholds {
  const override = policy.overrides[provider] ?? {};
  return {
    reserve: { ...policy.defaults.reserve, ...override.reserve },
    stop: { ...policy.defaults.stop, ...override.stop },
    highFiveHour: override.highFiveHour ?? policy.highFiveHour,
  };
}

export interface ReserveProviderSources {
  mainCoordinatorProvider?: string | null;
  departmentHeadProviders?: string[];
  /** Provider keys resolved from `reserveFor.bots` by the caller. */
  customBotProviders?: string[];
}

/**
 * Pure `reserveFor` resolution. The caller reads Orca relations and `bot.json`
 * `agent` values; this function never reads Orca or account data itself.
 */
export function resolveReserveProviders(
  policy: QuotaPolicyV1,
  sources: ReserveProviderSources = {},
): string[] {
  const main = typeof sources.mainCoordinatorProvider === 'string' ? sources.mainCoordinatorProvider.trim() : '';
  switch (policy.reserveFor.mode) {
    case 'main':
      return main ? [main] : [];
    case 'custom':
      return uniqueStrings(sources.customBotProviders);
    case 'allCoordinators':
    default: {
      const providers = uniqueStrings([main, ...(sources.departmentHeadProviders ?? [])]);
      return providers;
    }
  }
}

export interface QuotaWindowInput {
  /** `null` is "no data": arithmetic 0, never full. */
  usedPercent: number | null;
  resetsAt?: number | null;
  windowMinutes?: number;
  /** Provider explicitly declares a not-started window (a valid zero). */
  notStarted?: boolean;
}

export interface QuotaAccountInput {
  state?: 'available' | 'disconnected' | 'unavailable' | 'blocked' | 'unknown';
  activeAccountId?: string | null;
  /** The account the quota numbers belong to, as reported by Orca. */
  ownerAccountId?: string | null;
  /** Explicit result of the account-ownership check when IDs are unavailable. */
  ownsQuota?: boolean | null;
}

export interface QuotaUnitInput {
  provider: string;
  pool?: string | null;
  /** Omit only when the caller has already verified account ownership. */
  account?: QuotaAccountInput;
  freshness?: 'fresh' | 'stale' | 'unknown';
  error?: string | null;
  windows?: {
    fiveHour?: QuotaWindowInput | null;
    weekly?: QuotaWindowInput | null;
    monthly?: QuotaWindowInput | null;
  };
}

export type QuotaWindowStatus = 'known' | 'not-started' | 'no-data' | 'unknown';

export interface QuotaWindowResult {
  key: QuotaWindowKey;
  present: boolean;
  reportedPercent: number | null;
  /** Null percentages contribute 0, but are never treated as a full window. */
  arithmeticPercent: number;
  resetsAt: number | null;
  status: QuotaWindowStatus;
  reasonCode: string | null;
}

export type QuotaUnitStatus = 'ready' | 'high' | 'reserve' | 'stop' | 'unknown' | 'unreadable' | 'excluded';
export type QuotaDisposition = 'keep' | 'skip' | 'stop';
export type QuotaAccountOwnership = 'verified' | 'mismatch' | 'unverified' | 'excluded';

export interface QuotaUnitEvaluation {
  provider: string;
  pool: string | null;
  status: QuotaUnitStatus;
  /** What the launcher/resolver should do with this candidate. */
  disposition: QuotaDisposition;
  critical: boolean;
  accountOwnership: QuotaAccountOwnership;
  windows: Record<QuotaWindowKey, QuotaWindowResult>;
  gates: {
    stop: boolean;
    reserve: boolean;
    reserveApplicable: boolean;
    reserveIncomplete: boolean;
  };
  /** Stable reason codes for every consumer (launcher, Console, Sunday, UI). */
  warnings: string[];
  reasonCode: string;
}

export interface QuotaUnitContext {
  policy: QuotaPolicyV1;
  role: QuotaRole;
  /** Provider keys resolved from `reserveFor` (coordinators that keep reserve). */
  reserveProviders: readonly string[];
  nowMs?: number;
}

export interface QuotaEvaluationInput {
  policy: QuotaPolicyV1;
  role: QuotaRole;
  reserveProviders: readonly string[];
  units: QuotaUnitInput[];
  nowMs?: number;
}

export interface QuotaEvaluation {
  role: QuotaRole;
  reserveProviders: string[];
  units: QuotaUnitEvaluation[];
}

const WINDOW_KEYS: QuotaWindowKey[] = ['fiveHour', 'weekly', 'monthly'];

function evaluateWindow(
  key: QuotaWindowKey,
  input: QuotaWindowInput | null | undefined,
  policy: QuotaPolicyV1,
  nowMs: number,
): QuotaWindowResult {
  if (input === undefined) {
    return {
      key,
      present: false,
      reportedPercent: null,
      arithmeticPercent: 0,
      resetsAt: null,
      status: 'no-data',
      reasonCode: 'missing-window',
    };
  }
  const window = input === null ? null : input;
  if (window === null) {
    return {
      key,
      present: true,
      reportedPercent: null,
      arithmeticPercent: 0,
      resetsAt: null,
      status: 'no-data',
      reasonCode: 'null-percent',
    };
  }
  const reported = asFiniteNumber(window.usedPercent);
  const resetsAt =
    typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt) && window.resetsAt > 0
      ? window.resetsAt
      : null;
  if (reported === null || reported < 0 || reported > 100) {
    return {
      key,
      present: true,
      reportedPercent: null,
      arithmeticPercent: 0,
      resetsAt,
      status: 'no-data',
      reasonCode: reported === null ? 'null-percent' : 'invalid-percent',
    };
  }
  // A provider-declared not-started window is trustworthy only as a real zero
  // and only before its reported reset epoch. Contradictory data is unknown.
  if (window.notStarted === true) {
    if (reported !== 0) {
      return {
        key,
        present: true,
        reportedPercent: reported,
        arithmeticPercent: reported,
        resetsAt,
        status: 'unknown',
        reasonCode: 'not-started-nonzero',
      };
    }
    if (resetsAt !== null && resetsAt <= nowMs) {
      return {
        key,
        present: true,
        reportedPercent: 0,
        arithmeticPercent: 0,
        resetsAt,
        status: 'unknown',
        reasonCode: 'reset-passed-without-new-reading',
      };
    }
    return {
      key,
      present: true,
      reportedPercent: 0,
      arithmeticPercent: 0,
      resetsAt,
      status: 'not-started',
      reasonCode: null,
    };
  }
  if (reported === 0 && resetsAt === null && policy.zeroPercentWithoutResetIsUnknown) {
    return {
      key,
      present: true,
      reportedPercent: 0,
      arithmeticPercent: 0,
      resetsAt,
      status: 'unknown',
      reasonCode: 'zero-without-reset',
    };
  }
  // After the reported reset time, do not assume the bucket is free again.
  if (resetsAt !== null && resetsAt <= nowMs) {
    return {
      key,
      present: true,
      reportedPercent: reported,
      arithmeticPercent: reported,
      resetsAt,
      status: 'unknown',
      reasonCode: 'reset-passed-without-new-reading',
    };
  }
  return {
    key,
    present: true,
    reportedPercent: reported,
    arithmeticPercent: reported,
    resetsAt,
    status: 'known',
    reasonCode: null,
  };
}

function isTrusted(window: QuotaWindowResult): boolean {
  return window.status === 'known' || window.status === 'not-started';
}

function accountState(input: QuotaUnitInput): {
  ownership: QuotaAccountOwnership;
  reasonCode: string | null;
} {
  const account = input.account;
  // No account proof at all is never "verified".
  if (!account) return { ownership: 'unverified', reasonCode: 'account-unverified' };
  const state = account.state;
  if (state === 'disconnected' || state === 'unavailable' || state === 'blocked') {
    return { ownership: 'excluded', reasonCode: `account-${state}` };
  }
  // Only an explicitly available account can own a reading. Missing or unknown
  // state must not fall through to an ID comparison that looks verified, unless
  // the caller supplies the contract's explicit ownership proof.
  if (state === 'unknown') return { ownership: 'unverified', reasonCode: 'account-unknown' };
  if (state !== undefined && state !== 'available') {
    return { ownership: 'unverified', reasonCode: 'account-state-missing' };
  }
  if (account.ownsQuota === false) return { ownership: 'mismatch', reasonCode: 'account-mismatch' };
  const owner = typeof account.ownerAccountId === 'string' && account.ownerAccountId.trim()
    ? account.ownerAccountId.trim()
    : null;
  const active = typeof account.activeAccountId === 'string' && account.activeAccountId.trim()
    ? account.activeAccountId.trim()
    : null;
  if (account.ownsQuota === true) {
    // Contradictory evidence: an explicit ownership claim cannot stand when the
    // supplied account IDs name different non-empty accounts. The proof is
    // discarded so its numbers can never feed a gate.
    if (owner && active && owner !== active) {
      return { ownership: 'mismatch', reasonCode: 'account-mismatch' };
    }
    return { ownership: 'verified', reasonCode: null };
  }
  if (state !== 'available') return { ownership: 'unverified', reasonCode: 'account-state-missing' };
  if (owner && active) {
    return owner === active
      ? { ownership: 'verified', reasonCode: null }
      : { ownership: 'mismatch', reasonCode: 'account-mismatch' };
  }
  return { ownership: 'unverified', reasonCode: 'account-unverified' };
}

function unreadableDisposition(
  policy: QuotaPolicyV1,
  role: QuotaRole,
  provider: string,
  reserveProviders: readonly string[],
  reasonCode: string,
): QuotaDisposition {
  // 2.3: for workers/reviewers, an unreadable coordinator provider is gated by
  // allowCoordinatorForWorkers before any mismatch/active rule. When the switch
  // is off, neither allowMismatch nor allowActive may keep the candidate.
  const reservedWorkerProvider = role !== 'coordinator' && reserveProviders.includes(provider);
  if (reservedWorkerProvider && !policy.unknown.allowCoordinatorForWorkers) return 'skip';
  // Each remaining switch keeps its own meaning.
  if (reasonCode === 'account-mismatch') return policy.unknown.allowMismatch ? 'keep' : 'skip';
  if (
    reasonCode === 'account-unverified' ||
    reasonCode === 'account-unknown' ||
    reasonCode === 'account-state-missing'
  ) {
    // Missing proof or an unknown account state is not proof that the provider
    // is Active. Account identity and Active availability are prerequisites for
    // any policy switch, so neither allowCoordinatorForWorkers nor allowActive
    // can keep such a candidate. A coordinator/reserve switch only lifts the
    // reserved-provider quota restriction; it cannot establish an Active
    // account.
    return 'skip';
  }
  // 2.1: a coordinator whose provider is unreadable keeps the candidate.
  if (role === 'coordinator') return 'keep';
  return policy.unknown.allowActive ? 'keep' : 'skip';
}

function unknownDisposition(
  policy: QuotaPolicyV1,
  role: QuotaRole,
  reserveApplicable: boolean,
): QuotaDisposition {
  if (reserveApplicable && role !== 'coordinator') {
    // Incomplete or wholly unknown reserve windows are the coordinator-provider
    // unknown case: the coordinator switch only lifts the provider restriction,
    // then the normal allowActive policy decides.
    if (!policy.unknown.allowCoordinatorForWorkers) return 'skip';
  }
  return policy.unknown.allowActive ? 'keep' : 'skip';
}

function makeUnitResult(
  input: QuotaUnitInput,
  accountOwnership: QuotaAccountOwnership,
  windows: Record<QuotaWindowKey, QuotaWindowResult>,
  reserveApplicable: boolean,
  fields: Omit<QuotaUnitEvaluation, 'provider' | 'pool' | 'accountOwnership' | 'windows' | 'gates'> & {
    gates: Partial<QuotaUnitEvaluation['gates']>;
  },
): QuotaUnitEvaluation {
  return {
    provider: input.provider,
    pool: input.pool ?? null,
    accountOwnership,
    windows,
    ...fields,
    gates: {
      stop: false,
      reserve: false,
      reserveApplicable,
      reserveIncomplete: false,
      ...fields.gates,
    },
  };
}

/**
 * Evaluates one quota unit (provider + pool). Antigravity `flash` and `argon`
 * are separate units, so a gate in one pool never consumes the other bucket.
 */
export function evaluateQuotaUnit(input: QuotaUnitInput, context: QuotaUnitContext): QuotaUnitEvaluation {
  const policy = context.policy;
  const nowMs = context.nowMs ?? Date.now();
  const thresholds = resolveQuotaThresholds(policy, input.provider);
  const reserveApplicable = context.reserveProviders.includes(input.provider);
  const windows: Record<QuotaWindowKey, QuotaWindowResult> = {
    fiveHour: evaluateWindow('fiveHour', input.windows?.fiveHour, policy, nowMs),
    weekly: evaluateWindow('weekly', input.windows?.weekly, policy, nowMs),
    monthly: evaluateWindow('monthly', input.windows?.monthly, policy, nowMs),
  };
  const account = accountState(input);

  if (account.ownership === 'excluded') {
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'excluded',
      disposition: 'skip',
      critical: false,
      warnings: [account.reasonCode ?? 'account-excluded'],
      reasonCode: account.reasonCode ?? 'account-excluded',
      gates: {},
    });
  }

  if (account.ownership === 'mismatch' || account.ownership === 'unverified') {
    const reasonCode = account.reasonCode ?? 'account-unverified';
    // 2.2: unconfirmed numbers never decide gates, even with 100% showing.
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'unreadable',
      disposition: unreadableDisposition(policy, context.role, input.provider, context.reserveProviders, reasonCode),
      critical: false,
      warnings: [reasonCode],
      reasonCode,
      gates: { stop: false, reserve: false, reserveIncomplete: false },
    });
  }

  const freshness = input.freshness;
  const errorText = typeof input.error === 'string' ? input.error.trim() : '';
  if (errorText || freshness !== 'fresh') {
    const reasonCode = errorText
      ? 'provider-error'
      : freshness === undefined
        ? 'freshness-missing'
        : freshness === 'stale'
          ? 'stale-reading'
          : 'freshness-unknown';
    const warnings = [reasonCode];
    if (context.role !== 'coordinator' && reserveApplicable) warnings.push('coordinator-provider-unreadable');
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'unreadable',
      disposition: unreadableDisposition(policy, context.role, input.provider, context.reserveProviders, reasonCode),
      critical: false,
      warnings,
      reasonCode,
      gates: { stop: false, reserve: false, reserveIncomplete: false },
    });
  }

  const entries = WINDOW_KEYS.map((key) => [key, windows[key]] as const);
  const trusted = entries.filter(([, window]) => isTrusted(window));
  if (trusted.length === 0) {
    const suspicious = entries.find(([, window]) => window.present && (window.status === 'unknown' || window.status === 'no-data'));
    if (suspicious) {
      const [, window] = suspicious;
      const reasonCode = window.reasonCode ?? 'window-unknown';
      return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
        status: 'unknown',
        disposition: unknownDisposition(policy, context.role, reserveApplicable),
        critical: false,
        warnings: [reasonCode],
        reasonCode,
        gates: { reserveIncomplete: reserveApplicable },
      });
    }
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'unreadable',
      disposition: unreadableDisposition(policy, context.role, input.provider, context.reserveProviders, 'no-windows'),
      critical: false,
      warnings: ['no-windows'],
      reasonCode: 'no-windows',
      gates: {},
    });
  }

  // Verified stop gate wins for every role, even when another window is unknown.
  const stop =
    entries.some(([key, window]) => isTrusted(window) && window.arithmeticPercent >= thresholds.stop[key]) ||
    entries.some(([, window]) => isTrusted(window) && window.arithmeticPercent >= 100);
  if (stop) {
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'stop',
      disposition: 'stop',
      critical: true,
      warnings: ['stop-gate'],
      reasonCode: 'stop-gate',
      gates: { stop: true },
    });
  }

  // Verified reserve gate (5h / week) for the providers that keep coordinator reserve.
  const reserve =
    reserveApplicable &&
    entries.some(
      ([key, window]) =>
        (key === 'fiveHour' || key === 'weekly') &&
        isTrusted(window) &&
        window.arithmeticPercent >= thresholds.reserve[key],
    );
  if (reserve) {
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'reserve',
      disposition: context.role === 'coordinator' ? 'keep' : 'skip',
      critical: false,
      warnings: ['reserve-gate'],
      reasonCode: 'reserve-gate',
      gates: { reserve: true },
    });
  }

  const reserveIncomplete =
    reserveApplicable && (!isTrusted(windows.fiveHour) || !isTrusted(windows.weekly));
  if (reserveIncomplete) {
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'unknown',
      disposition: unknownDisposition(policy, context.role, reserveApplicable),
      critical: false,
      warnings: ['reserve-window-incomplete'],
      reasonCode: 'reserve-window-incomplete',
      gates: { reserveIncomplete: true },
    });
  }

  // Any explicitly-present window without usable data makes the unit unknown.
  const suspicious = entries.find(
    ([, window]) => window.present && (window.status === 'unknown' || window.status === 'no-data'),
  );
  if (suspicious) {
    const [, window] = suspicious;
    const reasonCode = window.reasonCode ?? 'window-unknown';
    return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
      status: 'unknown',
      disposition: unknownDisposition(policy, context.role, reserveApplicable),
      critical: false,
      warnings: [reasonCode],
      reasonCode,
      gates: { reserveIncomplete: false },
    });
  }

  const high = isTrusted(windows.fiveHour) && windows.fiveHour.arithmeticPercent >= thresholds.highFiveHour;
  return makeUnitResult(input, account.ownership, windows, reserveApplicable, {
    status: high ? 'high' : 'ready',
    disposition: 'keep',
    critical: false,
    warnings: [],
    reasonCode: high ? 'high-five-hour' : 'ready',
    gates: {},
  });
}

/** Evaluates every unit and returns stable per-unit dispositions. */
export function evaluateQuotaPolicy(input: QuotaEvaluationInput): QuotaEvaluation {
  const context: QuotaUnitContext = {
    policy: input.policy,
    role: input.role,
    reserveProviders: input.reserveProviders,
    nowMs: input.nowMs,
  };
  return {
    role: input.role,
    reserveProviders: [...input.reserveProviders],
    units: input.units.map((unit) => evaluateQuotaUnit(unit, context)),
  };
}

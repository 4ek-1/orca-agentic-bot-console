// Synthetic parity fixtures for the OABC P1 quota policy evaluator.
//
// All values here are invented. No account IDs, e-mails, tokens or real usage
// numbers are read from Orca, Sunday or any machine.

import {
  DEFAULT_QUOTA_POLICY,
  normalizeQuotaPolicy,
  type QuotaAccountInput,
  type QuotaDisposition,
  type QuotaPolicyOverride,
  type QuotaPolicyV1,
  type QuotaReserveForMode,
  type QuotaReserveThresholds,
  type QuotaRole,
  type QuotaStopThresholds,
  type QuotaUnitInput,
  type QuotaUnitStatus,
  type QuotaUnknownPolicy,
  type QuotaWindowInput,
} from './quota-policy';

/** Fixed clock so reset-time fixtures never depend on the wall clock. */
export const FIXTURE_NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
export const FIXTURE_RESET_AT = FIXTURE_NOW + 60 * 60 * 1000;

export interface FixtureWindowOptions {
  /** `null` means no known reset time; omitted means one hour after FIXTURE_NOW. */
  resetsAt?: number | null;
  windowMinutes?: number;
  notStarted?: boolean;
}

export function fixtureWindow(usedPercent: number | null, options: FixtureWindowOptions = {}): QuotaWindowInput {
  const resetsAt = options.resetsAt === undefined ? FIXTURE_RESET_AT : options.resetsAt;
  return {
    usedPercent,
    resetsAt: usedPercent === null ? null : resetsAt,
    ...(options.windowMinutes === undefined ? {} : { windowMinutes: options.windowMinutes }),
    ...(options.notStarted === undefined ? {} : { notStarted: options.notStarted }),
  };
}

export const VERIFIED_ACCOUNT: QuotaAccountInput = {
  state: 'available',
  activeAccountId: 'acct-main',
  ownerAccountId: 'acct-main',
};

export const MISMATCHED_ACCOUNT: QuotaAccountInput = {
  state: 'available',
  activeAccountId: 'acct-main',
  ownerAccountId: 'acct-other',
};

export interface QuotaUnitFixtureWindows {
  fiveHour?: QuotaWindowInput | null;
  weekly?: QuotaWindowInput | null;
  monthly?: QuotaWindowInput | null;
}

export function quotaUnit(
  provider: string,
  windows: QuotaUnitFixtureWindows,
  options: Partial<QuotaUnitInput> = {},
): QuotaUnitInput {
  return {
    provider,
    pool: null,
    account: VERIFIED_ACCOUNT,
    freshness: 'fresh',
    windows,
    ...options,
  };
}

export interface QuotaPolicyPatch {
  defaults?: {
    reserve?: Partial<QuotaReserveThresholds>;
    stop?: Partial<QuotaStopThresholds>;
  };
  overrides?: Record<string, QuotaPolicyOverride>;
  reserveFor?: {
    mode?: QuotaReserveForMode;
    bots?: string[];
  };
  unknown?: Partial<QuotaUnknownPolicy>;
  maxCacheAgeMinutes?: number;
  zeroPercentWithoutResetIsUnknown?: boolean;
  highFiveHour?: number;
}

/** Builds a valid schema 1 policy with only the requested differences. */
export function fixturePolicy(patch: QuotaPolicyPatch = {}): QuotaPolicyV1 {
  const raw = {
    ...DEFAULT_QUOTA_POLICY,
    defaults: {
      reserve: { ...DEFAULT_QUOTA_POLICY.defaults.reserve, ...patch.defaults?.reserve },
      stop: { ...DEFAULT_QUOTA_POLICY.defaults.stop, ...patch.defaults?.stop },
    },
    overrides: patch.overrides ?? {},
    reserveFor: {
      mode: patch.reserveFor?.mode ?? DEFAULT_QUOTA_POLICY.reserveFor.mode,
      bots: patch.reserveFor?.bots ?? [],
    },
    unknown: { ...DEFAULT_QUOTA_POLICY.unknown, ...patch.unknown },
    maxCacheAgeMinutes: patch.maxCacheAgeMinutes ?? DEFAULT_QUOTA_POLICY.maxCacheAgeMinutes,
    zeroPercentWithoutResetIsUnknown:
      patch.zeroPercentWithoutResetIsUnknown ?? DEFAULT_QUOTA_POLICY.zeroPercentWithoutResetIsUnknown,
    highFiveHour: patch.highFiveHour ?? DEFAULT_QUOTA_POLICY.highFiveHour,
  };
  const policy = normalizeQuotaPolicy(raw);
  if (!policy) throw new Error('fixturePolicy produced an invalid schema 1 policy');
  return policy;
}

export interface ExpectedQuotaUnit {
  status: QuotaUnitStatus;
  disposition: QuotaDisposition;
  /** Reason codes that must be present in `warnings`. */
  warnings?: string[];
  critical?: boolean;
  stopGate?: boolean;
  reserveGate?: boolean;
}

export interface QuotaPolicyParityCase {
  id: string;
  description: string;
  policy: QuotaPolicyV1;
  role: QuotaRole;
  reserveProviders: string[];
  units: QuotaUnitInput[];
  expected: ExpectedQuotaUnit[];
}

const DEFAULT_POLICY = fixturePolicy();
const RESERVE_CLAUDE = ['claude'];

/**
 * One case per required parity theme. `expected` is aligned with `units` so
 * repeated provider keys (including Antigravity pools) stay unambiguous.
 */
export const QUOTA_POLICY_PARITY_CASES: QuotaPolicyParityCase[] = [
  {
    id: 'reserve-threshold-boundaries',
    description: 'Reserve uses >= at 5h 65 and week 75; non-reserve providers ignore reserve.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(64.9), weekly: fixtureWindow(10) }),
      quotaUnit('codex', { fiveHour: fixtureWindow(65), weekly: fixtureWindow(10) }),
      quotaUnit('claude', { fiveHour: fixtureWindow(65), weekly: fixtureWindow(10) }),
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(74.9) }),
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(75) }),
    ],
    expected: [
      { status: 'high', disposition: 'keep' },
      { status: 'high', disposition: 'keep' },
      { status: 'reserve', disposition: 'skip', reserveGate: true },
      { status: 'ready', disposition: 'keep' },
      { status: 'reserve', disposition: 'skip', reserveGate: true },
    ],
  },
  {
    id: 'stop-threshold-boundaries',
    description: 'Stop uses >= at 5h 90, week 95, month 98, and 100 in any reported window.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('codex', { fiveHour: fixtureWindow(89.9), weekly: fixtureWindow(10) }),
      quotaUnit('codex', { fiveHour: fixtureWindow(90), weekly: fixtureWindow(10) }),
      quotaUnit('codex', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(94.9) }),
      quotaUnit('codex', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(95) }),
      quotaUnit('opencodeGo', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10), monthly: fixtureWindow(97.9) }),
      quotaUnit('opencodeGo', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10), monthly: fixtureWindow(98) }),
      quotaUnit('opencodeGo', { fiveHour: fixtureWindow(100), weekly: fixtureWindow(10) }),
    ],
    expected: [
      { status: 'high', disposition: 'keep' },
      { status: 'stop', disposition: 'stop', critical: true, stopGate: true },
      { status: 'ready', disposition: 'keep' },
      { status: 'stop', disposition: 'stop', critical: true, stopGate: true },
      { status: 'ready', disposition: 'keep' },
      { status: 'stop', disposition: 'stop', critical: true, stopGate: true },
      { status: 'stop', disposition: 'stop', critical: true, stopGate: true },
    ],
  },
  {
    id: 'known-stop-with-unknown-window',
    description: 'A trusted stop window stops every role even when another window has no data.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', { fiveHour: fixtureWindow(90), weekly: null })],
    expected: [{ status: 'stop', disposition: 'stop', critical: true, stopGate: true }],
  },
  {
    id: 'null-percent-never-full',
    description: 'A null percentage is arithmetic 0 / no data; it can never imply a full window.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('codex', { fiveHour: fixtureWindow(null), weekly: fixtureWindow(null) })],
    expected: [{ status: 'unknown', disposition: 'keep', warnings: ['null-percent'], stopGate: false, reserveGate: false }],
  },
  {
    id: 'zero-without-reset-is-unknown',
    description: '0% with no reset time remains unknown, not a usable free bucket.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('codex', { fiveHour: fixtureWindow(0, { resetsAt: null }), weekly: fixtureWindow(10) })],
    expected: [{ status: 'unknown', disposition: 'keep', warnings: ['zero-without-reset'] }],
  },
  {
    id: 'zero-with-reset-is-valid',
    description: '0% with a future reset time is a valid known zero.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('codex', { fiveHour: fixtureWindow(0), weekly: fixtureWindow(10) })],
    expected: [{ status: 'ready', disposition: 'keep' }],
  },
  {
    id: 'zero-not-started-is-valid',
    description: 'A provider-declared not-started window is a valid zero even without a reset.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('codex', {
        fiveHour: fixtureWindow(0, { resetsAt: null, notStarted: true }),
        weekly: fixtureWindow(10),
      }),
    ],
    expected: [{ status: 'ready', disposition: 'keep' }],
  },
  {
    id: 'mismatch-default-usable-with-warning',
    description: 'Default allowMismatch=true keeps the candidate, but unconfirmed numbers never decide gates.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(100), weekly: fixtureWindow(100) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [
      {
        status: 'unreadable',
        disposition: 'keep',
        warnings: ['account-mismatch'],
        critical: false,
        stopGate: false,
        reserveGate: false,
      },
    ],
  },
  {
    id: 'mismatch-switch-off-is-fail-closed',
    description: 'allowMismatch=false excludes an account whose numbers cannot be confirmed.',
    policy: fixturePolicy({ unknown: { allowMismatch: false } }),
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-mismatch'] }],
  },
  {
    id: 'coordinator-unreadable-worker-default',
    description: 'An unreadable coordinator provider is reported unreadable, and workers skip it by default.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'claude',
        { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
        { error: 'quota source unavailable' },
      ),
    ],
    expected: [
      {
        status: 'unreadable',
        disposition: 'skip',
        warnings: ['provider-error', 'coordinator-provider-unreadable'],
      },
    ],
  },
  {
    id: 'coordinator-unreadable-coordinator-keeps-order',
    description: 'A coordinator keeps an unreadable provider in profile order and reports it as unreadable.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', {}, { error: 'quota source unavailable' })],
    expected: [{ status: 'unreadable', disposition: 'keep', warnings: ['provider-error'] }],
  },
  {
    id: 'coordinator-unreadable-worker-switch-on',
    description: 'allowCoordinatorForWorkers=true lets workers keep an unreadable coordinator provider.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', {}, { error: 'quota source unavailable' })],
    expected: [
      {
        status: 'unreadable',
        disposition: 'keep',
        warnings: ['provider-error', 'coordinator-provider-unreadable'],
      },
    ],
  },
  {
    id: 'reserve-mismatch-worker-switch-off',
    description: 'A reserved-provider mismatch skips workers when allowCoordinatorForWorkers is off, even with allowMismatch on.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-mismatch'] }],
  },
  {
    id: 'reserve-mismatch-worker-switch-on',
    description: 'allowCoordinatorForWorkers=true lets a worker use a reserved-provider mismatch under allowMismatch=true.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [{ status: 'unreadable', disposition: 'keep', warnings: ['account-mismatch'] }],
  },
  {
    id: 'reserve-mismatch-reviewer-switch-off',
    description: 'A reserved-provider mismatch skips reviewers when allowCoordinatorForWorkers is off.',
    policy: DEFAULT_POLICY,
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-mismatch'] }],
  },
  {
    id: 'reserve-mismatch-reviewer-switch-on',
    description: 'allowCoordinatorForWorkers=true lets a reviewer use a reserved-provider mismatch under allowMismatch=true.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true } }),
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [{ status: 'unreadable', disposition: 'keep', warnings: ['account-mismatch'] }],
  },
  {
    id: 'reserve-mismatch-coordinator-switch-on-mismatch-off',
    description: 'The coordinator-provider switch does not override allowMismatch=false.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true, allowMismatch: false } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: MISMATCHED_ACCOUNT }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-mismatch'] }],
  },
  {
    id: 'reserve-unverified-worker-switch-off',
    description: 'Unverified ownership on a reserved provider skips workers even with allowActive on.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: { state: 'available' } }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unverified'] }],
  },
  {
    id: 'reserve-unverified-reviewer-switch-on',
    description:
      'allowCoordinatorForWorkers=true cannot keep an unverified reserved provider: the switch cannot prove an Active account.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true, allowActive: true } }),
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: { state: 'available' } }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unverified'] }],
  },
  {
    id: 'reserve-missing-account-worker-both-switches-on-blocks',
    description:
      'Missing account proof on a reserved provider skips a worker even with allowCoordinatorForWorkers and allowActive on.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true, allowActive: true } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: undefined }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unverified'], stopGate: false }],
  },
  {
    id: 'reserve-missing-account-reviewer-both-switches-on-blocks',
    description:
      'Missing account proof on a reserved provider skips a reviewer even with allowCoordinatorForWorkers and allowActive on.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true, allowActive: true } }),
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: undefined }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unverified'], stopGate: false }],
  },
  {
    id: 'reserve-unknown-account-worker-both-switches-on-blocks',
    description:
      'state=unknown on a reserved provider skips a worker even with allowCoordinatorForWorkers and allowActive on.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true, allowActive: true } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'claude',
        { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
        { account: { state: 'unknown', activeAccountId: 'acct-main', ownerAccountId: 'acct-main' } },
      ),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unknown'], stopGate: false }],
  },
  {
    id: 'reserve-unknown-account-reviewer-both-switches-on-blocks',
    description:
      'state=unknown on a reserved provider skips a reviewer even with allowCoordinatorForWorkers and allowActive on.',
    policy: fixturePolicy({ unknown: { allowCoordinatorForWorkers: true, allowActive: true } }),
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'claude',
        { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
        { account: { state: 'unknown', activeAccountId: 'acct-main', ownerAccountId: 'acct-main' } },
      ),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unknown'], stopGate: false }],
  },
  {
    id: 'not-started-contradictory-nonzero',
    description: 'notStarted=true with a non-zero percentage is contradictory and cannot apply a stop gate.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('codex', {
        fiveHour: fixtureWindow(90, { resetsAt: FIXTURE_RESET_AT, notStarted: true }),
        weekly: fixtureWindow(10),
      }),
    ],
    expected: [{ status: 'unknown', disposition: 'keep', warnings: ['not-started-nonzero'], stopGate: false }],
  },
  {
    id: 'not-started-passed-reset',
    description: 'notStarted=true after its reset epoch is stale and remains unknown, not a free window.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('codex', {
        fiveHour: fixtureWindow(0, { resetsAt: FIXTURE_NOW - 60_000, notStarted: true }),
        weekly: fixtureWindow(10),
      }),
    ],
    expected: [
      { status: 'unknown', disposition: 'keep', warnings: ['reset-passed-without-new-reading'], stopGate: false },
    ],
  },
  {
    id: 'allow-active-switch-off',
    description: 'allowActive=false makes an unknown non-reserve provider skip for workers.',
    policy: fixturePolicy({ unknown: { allowActive: false } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('codex', { fiveHour: fixtureWindow(0, { resetsAt: null }), weekly: fixtureWindow(10) })],
    expected: [{ status: 'unknown', disposition: 'skip', warnings: ['zero-without-reset'] }],
  },
  {
    id: 'reserve-window-incomplete-worker',
    description: 'A missing reserve window makes workers/reviewers skip the coordinator provider by default.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: null })],
    expected: [
      { status: 'unknown', disposition: 'skip', warnings: ['reserve-window-incomplete'], reserveGate: false },
    ],
  },
  {
    id: 'reserve-window-incomplete-coordinator',
    description: 'A coordinator follows the normal unknown policy for an incomplete reserve window.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: null })],
    expected: [{ status: 'unknown', disposition: 'keep', warnings: ['reserve-window-incomplete'] }],
  },
  {
    id: 'reserve-window-incomplete-worker-coordinator-switch-on-active-off',
    description:
      'The coordinator switch cannot bypass allowActive=false for an incomplete reserve window (worker).',
    policy: fixturePolicy({ unknown: { allowActive: false, allowCoordinatorForWorkers: true } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: null })],
    expected: [{ status: 'unknown', disposition: 'skip', warnings: ['reserve-window-incomplete'] }],
  },
  {
    id: 'reserve-window-incomplete-reviewer-coordinator-switch-on-active-off',
    description:
      'The coordinator switch cannot bypass allowActive=false for an incomplete reserve window (reviewer).',
    policy: fixturePolicy({ unknown: { allowActive: false, allowCoordinatorForWorkers: true } }),
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: null })],
    expected: [{ status: 'unknown', disposition: 'skip', warnings: ['reserve-window-incomplete'] }],
  },
  {
    id: 'reserve-zero-without-reset-worker-coordinator-switch-on-active-off',
    description:
      'The coordinator switch cannot bypass allowActive=false for a zero-without-reset reserve window (worker).',
    policy: fixturePolicy({ unknown: { allowActive: false, allowCoordinatorForWorkers: true } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('claude', {
        fiveHour: fixtureWindow(10),
        weekly: fixtureWindow(10),
        monthly: fixtureWindow(0, { resetsAt: null }),
      }),
    ],
    expected: [{ status: 'unknown', disposition: 'skip', warnings: ['zero-without-reset'] }],
  },
  {
    id: 'reserve-wholly-unknown-reviewer-coordinator-switch-on-active-off',
    description:
      'The coordinator switch cannot bypass allowActive=false for a wholly unknown reserve window (reviewer).',
    policy: fixturePolicy({ unknown: { allowActive: false, allowCoordinatorForWorkers: true } }),
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('claude', { fiveHour: null, weekly: null })],
    expected: [{ status: 'unknown', disposition: 'skip', warnings: ['null-percent'] }],
  },
  {
    id: 'non-reserve-missing-account-worker-blocks',
    description: 'Missing account proof blocks a non-reserved worker even with allowActive=true.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('codex', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account: undefined }),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unverified'], stopGate: false }],
  },
  {
    id: 'non-reserve-unknown-account-reviewer-blocks',
    description: 'An unknown account state blocks a non-reserved reviewer even with allowActive=true.',
    policy: DEFAULT_POLICY,
    role: 'reviewer',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'codex',
        { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
        { account: { state: 'unknown', activeAccountId: 'acct-main', ownerAccountId: 'acct-main' } },
      ),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-unknown'], stopGate: false }],
  },
  {
    id: 'proven-account-unreadable-quota-follows-active-switch',
    description: 'A proven Active account with unreadable quota follows allowActive for non-reserved providers.',
    policy: fixturePolicy({ unknown: { allowActive: false } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit('codex', {}, { account: VERIFIED_ACCOUNT, freshness: 'stale' }),
      quotaUnit('opencodeGo', {}, { account: VERIFIED_ACCOUNT, freshness: 'fresh' }),
    ],
    expected: [
      { status: 'unreadable', disposition: 'skip', warnings: ['stale-reading'] },
      { status: 'unreadable', disposition: 'skip', warnings: ['no-windows'] },
    ],
  },
  {
    id: 'proven-account-unreadable-quota-default-keeps',
    description: 'The same proven Active account is kept when allowActive is on.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('codex', {}, { account: VERIFIED_ACCOUNT, freshness: 'stale' })],
    expected: [{ status: 'unreadable', disposition: 'keep', warnings: ['stale-reading'] }],
  },
  {
    id: 'contradictory-ownership-proof-is-mismatch',
    description:
      'ownsQuota=true with distinct active and owner IDs is contradictory and never verified, ready, stop or reserve.',
    policy: DEFAULT_POLICY,
    role: 'coordinator',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'claude',
        { fiveHour: fixtureWindow(100), weekly: fixtureWindow(100) },
        {
          account: {
            state: 'available',
            ownsQuota: true,
            activeAccountId: 'acct-main',
            ownerAccountId: 'acct-other',
          },
        },
      ),
    ],
    expected: [
      {
        status: 'unreadable',
        disposition: 'keep',
        warnings: ['account-mismatch'],
        stopGate: false,
        reserveGate: false,
      },
    ],
  },
  {
    id: 'contradictory-ownership-proof-switch-off-skips',
    description: 'Contradictory ownership proof skips under allowMismatch=false.',
    policy: fixturePolicy({ unknown: { allowMismatch: false } }),
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'claude',
        { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
        {
          account: {
            state: 'available',
            ownsQuota: true,
            activeAccountId: 'acct-main',
            ownerAccountId: 'acct-other',
          },
        },
      ),
    ],
    expected: [{ status: 'unreadable', disposition: 'skip', warnings: ['account-mismatch'] }],
  },
  {
    id: 'antigravity-pools-stay-separate',
    description: 'A stop/reserve gate in the Antigravity flash pool never consumes the argon pool bucket.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: ['antigravity'],
    units: [
      quotaUnit('antigravity', { fiveHour: fixtureWindow(100), weekly: fixtureWindow(100) }, { pool: 'flash' }),
      quotaUnit('antigravity', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { pool: 'argon' }),
      quotaUnit('antigravity', { fiveHour: fixtureWindow(80), weekly: fixtureWindow(80) }, { pool: 'flash' }),
      quotaUnit('antigravity', { fiveHour: fixtureWindow(20), weekly: fixtureWindow(20) }, { pool: 'argon' }),
    ],
    expected: [
      { status: 'stop', disposition: 'stop', critical: true, stopGate: true },
      { status: 'ready', disposition: 'keep', stopGate: false },
      { status: 'reserve', disposition: 'skip', reserveGate: true },
      { status: 'ready', disposition: 'keep', reserveGate: false },
    ],
  },
  {
    id: 'reserve-ignored-for-non-reserve-provider',
    description: 'The reserve gate only applies to providers selected by reserveFor.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [quotaUnit('codex', { fiveHour: fixtureWindow(80), weekly: fixtureWindow(80) })],
    expected: [{ status: 'high', disposition: 'keep', reserveGate: false }],
  },
  {
    id: 'blocked-account-is-excluded',
    description: 'Disconnected/unavailable/blocked accounts are excluded before quota evaluation.',
    policy: DEFAULT_POLICY,
    role: 'worker',
    reserveProviders: RESERVE_CLAUDE,
    units: [
      quotaUnit(
        'claude',
        { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
        { account: { ...VERIFIED_ACCOUNT, state: 'blocked' } },
      ),
    ],
    expected: [{ status: 'excluded', disposition: 'skip', warnings: ['account-blocked'] }],
  },
];

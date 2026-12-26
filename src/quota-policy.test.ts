import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_QUOTA_POLICY,
  evaluateQuotaPolicy,
  evaluateQuotaUnit,
  normalizeQuotaPolicy,
  resolveQuotaThresholds,
  resolveReserveProviders,
  type QuotaUnitContext,
} from './quota-policy';
import {
  FIXTURE_NOW,
  QUOTA_POLICY_PARITY_CASES,
  fixturePolicy,
  fixtureWindow,
  quotaUnit,
} from './quota-policy.fixtures';

const DEFAULT_CONTEXT: QuotaUnitContext = {
  policy: fixturePolicy(),
  role: 'coordinator',
  reserveProviders: [],
  nowMs: FIXTURE_NOW,
};

test('schema 1 defaults match DESIGN §4', () => {
  assert.equal(DEFAULT_QUOTA_POLICY.schemaVersion, 1);
  assert.deepEqual(DEFAULT_QUOTA_POLICY.defaults.reserve, { fiveHour: 65, weekly: 75 });
  assert.deepEqual(DEFAULT_QUOTA_POLICY.defaults.stop, { fiveHour: 90, weekly: 95, monthly: 98 });
  assert.equal(DEFAULT_QUOTA_POLICY.reserveFor.mode, 'main');
  assert.deepEqual(DEFAULT_QUOTA_POLICY.reserveFor.bots, []);
  assert.deepEqual(DEFAULT_QUOTA_POLICY.unknown, {
    allowActive: true,
    allowMismatch: true,
    allowCoordinatorForWorkers: false,
  });
  assert.equal(DEFAULT_QUOTA_POLICY.maxCacheAgeMinutes, 15);
  assert.equal(DEFAULT_QUOTA_POLICY.zeroPercentWithoutResetIsUnknown, true);
  assert.equal(DEFAULT_QUOTA_POLICY.highFiveHour, 50);
  assert.deepEqual(DEFAULT_QUOTA_POLICY.overrides, {});
});

test('normalization fills defaults, keeps switch values and rejects other schemas', () => {
  const minimal = normalizeQuotaPolicy({ schemaVersion: 1 });
  assert.ok(minimal);
  assert.deepEqual(minimal, DEFAULT_QUOTA_POLICY);

  const switched = normalizeQuotaPolicy({
    schema: 1,
    unknown: { allowActive: false, allowMismatch: false, allowCoordinatorForWorkers: true },
  });
  assert.ok(switched);
  assert.deepEqual(switched.unknown, {
    allowActive: false,
    allowMismatch: false,
    allowCoordinatorForWorkers: true,
  });

  assert.equal(normalizeQuotaPolicy({ schemaVersion: 2 }), null);
  assert.equal(normalizeQuotaPolicy(null), null);
  assert.equal(normalizeQuotaPolicy([]), null);
});

test('invalid or incomplete policy is rejected, not repaired into an eligible policy', () => {
  const invalid = [
    {},
    { schemaVersion: '1' },
    { schemaVersion: null },
    { schemaVersion: 1, version: 2 },
    { schemaVersion: 1, defaults: { reserve: { fiveHour: 101 } } },
    { schemaVersion: 1, defaults: { reserve: { weekly: -1 } } },
    { schemaVersion: 1, defaults: { stop: { weekly: Number.NaN } } },
    { schemaVersion: 1, defaults: { stop: { monthly: 101 } } },
    { schemaVersion: 1, highFiveHour: Number.POSITIVE_INFINITY },
    { schemaVersion: 1, overrides: { claude: { stop: { fiveHour: 120 } } } },
    { schemaVersion: 1, overrides: { claude: { reserve: { weekly: -0.1 } } } },
    { schemaVersion: 1, maxCacheAgeMinutes: 0 },
    { schemaVersion: 1, maxCacheAgeMinutes: -5 },
    { schemaVersion: 1, maxCacheAgeMinutes: Number.NaN },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: [] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: ['', '   '] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: ['valid', 7, 'missing'] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: ['bot-a', 'bot-a'] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: ['bot-a', ' bot-a'] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: ['bot-a', 'bot-a '] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: ['bot-a', null] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: [1] } },
    { schemaVersion: 1, reserveFor: { mode: 'custom', bots: 'bot-a' } },
    { schemaVersion: 1, reserveFor: { mode: 'main', bots: ['bot-a', 7] } },
    { schemaVersion: 1, reserveFor: { mode: 'bogus' } },
    { schemaVersion: 1, unknown: { allowActive: 'true' } },
    { schemaVersion: 1, unknown: { allowCoordinatorForWorkers: 0 } },
  ];
  for (const raw of invalid) {
    assert.equal(normalizeQuotaPolicy(raw), null, JSON.stringify(raw));
  }

  const custom = normalizeQuotaPolicy({
    schemaVersion: 1,
    reserveFor: { mode: 'custom', bots: ['bot-a', 'bot-b'] },
  });
  assert.ok(custom);
  assert.deepEqual(custom.reserveFor, { mode: 'custom', bots: ['bot-a', 'bot-b'] });

  const partialDefaults = normalizeQuotaPolicy({
    schemaVersion: 1,
    defaults: { reserve: { weekly: 70 } },
    maxCacheAgeMinutes: 30,
  });
  assert.ok(partialDefaults);
  assert.deepEqual(partialDefaults.defaults.reserve, { fiveHour: 65, weekly: 70 });
  assert.deepEqual(partialDefaults.defaults.stop, { fiveHour: 90, weekly: 95, monthly: 98 });
  assert.equal(partialDefaults.maxCacheAgeMinutes, 30);
});

test('provider overrides only replace the fields they name', () => {
  const policy = normalizeQuotaPolicy({
    schemaVersion: 1,
    overrides: {
      claude: { reserve: { fiveHour: 50 }, stop: { monthly: 99 }, highFiveHour: 40 },
    },
  });
  assert.ok(policy);
  const thresholds = resolveQuotaThresholds(policy, 'claude');
  assert.deepEqual(thresholds.reserve, { fiveHour: 50, weekly: 75 });
  assert.deepEqual(thresholds.stop, { fiveHour: 90, weekly: 95, monthly: 99 });
  assert.equal(thresholds.highFiveHour, 40);

  const untouched = resolveQuotaThresholds(policy, 'codex');
  assert.deepEqual(untouched.reserve, DEFAULT_QUOTA_POLICY.defaults.reserve);
  assert.deepEqual(untouched.stop, DEFAULT_QUOTA_POLICY.defaults.stop);
  assert.equal(untouched.highFiveHour, 50);
});

test('reserveFor resolves main, allCoordinators and custom from caller-supplied relations', () => {
  const main = fixturePolicy({ reserveFor: { mode: 'main', bots: ['ignored'] } });
  assert.deepEqual(
    resolveReserveProviders(main, {
      mainCoordinatorProvider: 'claude',
      departmentHeadProviders: ['codex'],
    }),
    ['claude'],
  );

  const all = fixturePolicy({ reserveFor: { mode: 'allCoordinators', bots: [] } });
  assert.deepEqual(
    resolveReserveProviders(all, {
      mainCoordinatorProvider: 'claude',
      departmentHeadProviders: ['codex', 'claude', 'opencodeGo'],
    }),
    ['claude', 'codex', 'opencodeGo'],
  );

  const custom = fixturePolicy({ reserveFor: { mode: 'custom', bots: ['bot-a'] } });
  assert.deepEqual(
    resolveReserveProviders(custom, { customBotProviders: ['opencodeGo', 'opencodeGo'] }),
    ['opencodeGo'],
  );

  // An unresolved custom selection stays empty; it must never inherit the main
  // or department-head providers.
  assert.deepEqual(
    resolveReserveProviders(custom, {
      mainCoordinatorProvider: 'claude',
      departmentHeadProviders: ['codex'],
      customBotProviders: [],
    }),
    [],
  );

  const normalized = normalizeQuotaPolicy({ schemaVersion: 1, reserveFor: { mode: 'main', bots: ['bot-a'] } });
  assert.ok(normalized);
  assert.deepEqual(normalized.reserveFor.bots, []);
});

for (const fixture of QUOTA_POLICY_PARITY_CASES) {
  test(`parity: ${fixture.id} — ${fixture.description}`, () => {
    const result = evaluateQuotaPolicy({
      policy: fixture.policy,
      role: fixture.role,
      reserveProviders: fixture.reserveProviders,
      units: fixture.units,
      nowMs: FIXTURE_NOW,
    });

    assert.equal(result.units.length, fixture.expected.length, `${fixture.id}: unit count`);
    fixture.expected.forEach((expected, index) => {
      const actual = result.units[index];
      const label = `${fixture.id}[${index}] ${actual.provider}/${actual.pool ?? '-'}`;
      assert.equal(actual.status, expected.status, `${label}: status`);
      assert.equal(actual.disposition, expected.disposition, `${label}: disposition`);
      assert.notEqual(actual.status, 'failed', `${label}: unreadable is never reported as failed`);
      if (expected.critical !== undefined) assert.equal(actual.critical, expected.critical, `${label}: critical`);
      if (expected.stopGate !== undefined) assert.equal(actual.gates.stop, expected.stopGate, `${label}: stop gate`);
      if (expected.reserveGate !== undefined) {
        assert.equal(actual.gates.reserve, expected.reserveGate, `${label}: reserve gate`);
      }
      for (const code of expected.warnings ?? []) {
        assert.ok(actual.warnings.includes(code), `${label}: warning ${code} (got ${actual.warnings.join(',')})`);
      }
    });
  });
}

test('null percentage is arithmetic 0 and reported as no data', () => {
  const result = evaluateQuotaUnit(
    quotaUnit('codex', { fiveHour: fixtureWindow(null), weekly: fixtureWindow(10) }),
    DEFAULT_CONTEXT,
  );
  assert.equal(result.windows.fiveHour.reportedPercent, null);
  assert.equal(result.windows.fiveHour.arithmeticPercent, 0);
  assert.equal(result.windows.fiveHour.status, 'no-data');
  assert.equal(result.windows.fiveHour.reasonCode, 'null-percent');
  assert.equal(result.gates.stop, false);
  assert.equal(result.status, 'unknown');
});

test('zero with reset, zero without reset and not-started are distinguishable', () => {
  const withReset = evaluateQuotaUnit(
    quotaUnit('codex', { fiveHour: fixtureWindow(0), weekly: fixtureWindow(10) }),
    DEFAULT_CONTEXT,
  );
  assert.equal(withReset.windows.fiveHour.status, 'known');
  assert.equal(withReset.windows.fiveHour.arithmeticPercent, 0);

  const withoutReset = evaluateQuotaUnit(
    quotaUnit('codex', { fiveHour: fixtureWindow(0, { resetsAt: null }), weekly: fixtureWindow(10) }),
    DEFAULT_CONTEXT,
  );
  assert.equal(withoutReset.windows.fiveHour.status, 'unknown');
  assert.equal(withoutReset.windows.fiveHour.reasonCode, 'zero-without-reset');

  const notStarted = evaluateQuotaUnit(
    quotaUnit('codex', {
      fiveHour: fixtureWindow(0, { resetsAt: null, notStarted: true }),
      weekly: fixtureWindow(10),
    }),
    DEFAULT_CONTEXT,
  );
  assert.equal(notStarted.windows.fiveHour.status, 'not-started');
  assert.equal(notStarted.windows.fiveHour.reasonCode, null);
});

test('account proof and freshness are required before a unit can be ready', () => {
  const noAccount = evaluateQuotaUnit(
    {
      provider: 'codex',
      freshness: 'fresh',
      windows: { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
    },
    DEFAULT_CONTEXT,
  );
  assert.equal(noAccount.accountOwnership, 'unverified');
  assert.equal(noAccount.status, 'unreadable');
  assert.notEqual(noAccount.status, 'ready');
  assert.equal(noAccount.gates.stop, false);

  const unknownState = evaluateQuotaUnit(
    quotaUnit(
      'codex',
      { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
      { account: { state: 'unknown', activeAccountId: 'acct-main', ownerAccountId: 'acct-main' } },
    ),
    DEFAULT_CONTEXT,
  );
  assert.equal(unknownState.accountOwnership, 'unverified');
  assert.equal(unknownState.status, 'unreadable');
  assert.equal(unknownState.reasonCode, 'account-unknown');

  const missingFreshness = evaluateQuotaUnit(
    quotaUnit('codex', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { freshness: undefined }),
    DEFAULT_CONTEXT,
  );
  assert.equal(missingFreshness.status, 'unreadable');
  assert.equal(missingFreshness.reasonCode, 'freshness-missing');
  assert.equal(missingFreshness.gates.stop, false);

  const explicitProof = evaluateQuotaUnit(
    quotaUnit(
      'codex',
      { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
      { account: { ownsQuota: true } },
    ),
    DEFAULT_CONTEXT,
  );
  assert.equal(explicitProof.accountOwnership, 'verified');
  assert.equal(explicitProof.status, 'ready');
  assert.equal(explicitProof.disposition, 'keep');
});

test('explicit ownership proof still feeds verified stop gates', () => {
  const result = evaluateQuotaUnit(
    quotaUnit(
      'codex',
      { fiveHour: fixtureWindow(90), weekly: fixtureWindow(10) },
      { account: { state: 'available', ownsQuota: true } },
    ),
    DEFAULT_CONTEXT,
  );
  assert.equal(result.accountOwnership, 'verified');
  assert.equal(result.status, 'stop');
  assert.equal(result.gates.stop, true);
});

test('contradictory ownership proof is discarded as mismatch', () => {
  const contradictory = evaluateQuotaUnit(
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
    { policy: fixturePolicy(), role: 'coordinator', reserveProviders: ['claude'], nowMs: FIXTURE_NOW },
  );
  assert.equal(contradictory.accountOwnership, 'mismatch');
  assert.equal(contradictory.status, 'unreadable');
  assert.equal(contradictory.reasonCode, 'account-mismatch');
  assert.notEqual(contradictory.status, 'ready');
  assert.equal(contradictory.gates.stop, false);
  assert.equal(contradictory.gates.reserve, false);
  assert.equal(contradictory.disposition, 'keep');

  const failClosed = evaluateQuotaUnit(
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
    {
      policy: fixturePolicy({ unknown: { allowMismatch: false } }),
      role: 'coordinator',
      reserveProviders: ['claude'],
      nowMs: FIXTURE_NOW,
    },
  );
  assert.equal(failClosed.accountOwnership, 'mismatch');
  assert.equal(failClosed.status, 'unreadable');
  assert.equal(failClosed.disposition, 'skip');
  assert.equal(failClosed.gates.stop, false);
  assert.equal(failClosed.gates.reserve, false);

  // The explicit proof stands only when the supplied IDs agree.
  const agreeing = evaluateQuotaUnit(
    quotaUnit(
      'claude',
      { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) },
      {
        account: {
          state: 'available',
          ownsQuota: true,
          activeAccountId: 'acct-main',
          ownerAccountId: 'acct-main',
        },
      },
    ),
    { policy: fixturePolicy(), role: 'coordinator', reserveProviders: ['claude'], nowMs: FIXTURE_NOW },
  );
  assert.equal(agreeing.accountOwnership, 'verified');
  assert.equal(agreeing.status, 'ready');
});

test('missing account identity blocks non-reserved candidates even with allowActive on', () => {
  const context: QuotaUnitContext = {
    policy: fixturePolicy({ unknown: { allowActive: true } }),
    role: 'worker',
    reserveProviders: ['claude'],
    nowMs: FIXTURE_NOW,
  };
  for (const account of [
    undefined,
    { state: 'unknown' as const, activeAccountId: 'acct-main', ownerAccountId: 'acct-main' },
    { state: 'available' as const },
  ]) {
    const result = evaluateQuotaUnit(
      quotaUnit('codex', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account }),
      context,
    );
    assert.equal(result.status, 'unreadable');
    assert.equal(result.disposition, 'skip', `account ${JSON.stringify(account)}`);
  }
});

test('account proof is a prerequisite for a reserved-provider policy switch', () => {
  // Both switches on: the coordinator switch only lifts the reserve-provider
  // quota restriction; it cannot establish that the account is Active.
  const permissive = fixturePolicy({
    unknown: { allowActive: true, allowCoordinatorForWorkers: true },
  });
  for (const role of ['worker', 'reviewer'] as const) {
    for (const account of [
      undefined,
      { state: 'unknown' as const, activeAccountId: 'acct-main', ownerAccountId: 'acct-main' },
    ]) {
      const result = evaluateQuotaUnit(
        quotaUnit('claude', { fiveHour: fixtureWindow(10), weekly: fixtureWindow(10) }, { account }),
        { policy: permissive, role, reserveProviders: ['claude'], nowMs: FIXTURE_NOW },
      );
      assert.equal(result.status, 'unreadable');
      assert.equal(result.accountOwnership, 'unverified');
      assert.equal(result.disposition, 'skip', `${role} account ${JSON.stringify(account)}`);
      assert.equal(result.gates.stop, false);
      assert.equal(result.gates.reserve, false);
    }
  }
});

test('unknown switches cannot bypass a verified stop gate', () => {
  const permissive = fixturePolicy({
    unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: true },
  });
  const result = evaluateQuotaUnit(
    quotaUnit('claude', { fiveHour: fixtureWindow(100), weekly: fixtureWindow(100) }),
    { policy: permissive, role: 'worker', reserveProviders: ['claude'], nowMs: FIXTURE_NOW },
  );
  assert.equal(result.status, 'stop');
  assert.equal(result.disposition, 'stop');
  assert.equal(result.gates.stop, true);
});

test('unknown switches cannot bypass a verified reserve gate', () => {
  const permissive = fixturePolicy({
    unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: true },
  });
  const result = evaluateQuotaUnit(
    quotaUnit('claude', { fiveHour: fixtureWindow(80), weekly: fixtureWindow(80) }),
    { policy: permissive, role: 'worker', reserveProviders: ['claude'], nowMs: FIXTURE_NOW },
  );
  assert.equal(result.status, 'reserve');
  assert.equal(result.disposition, 'skip');
  assert.equal(result.gates.reserve, true);
});

// ---------------------------------------------------------------------------
// P3 security fix round 4 (Low 2): policy hardening
// ---------------------------------------------------------------------------

test('normalize rejects maxCacheAgeMinutes above the 1440 server cap', () => {
  const base = { ...DEFAULT_QUOTA_POLICY, maxCacheAgeMinutes: 1440 };
  assert.ok(normalizeQuotaPolicy(base));
  const tooHigh = normalizeQuotaPolicy({ ...DEFAULT_QUOTA_POLICY, maxCacheAgeMinutes: 1441 });
  assert.equal(tooHigh, null);
});

test('normalize rejects reserve thresholds that are at or above the matching stop threshold', () => {
  const atStop = normalizeQuotaPolicy({
    ...DEFAULT_QUOTA_POLICY,
    defaults: {
      reserve: { fiveHour: 90, weekly: 75 },
      stop: { fiveHour: 90, weekly: 95, monthly: 98 },
    },
  });
  assert.equal(atStop, null, 'reserve.fiveHour == stop.fiveHour is contradictory');
  const aboveStop = normalizeQuotaPolicy({
    ...DEFAULT_QUOTA_POLICY,
    defaults: {
      reserve: { fiveHour: 65, weekly: 96 },
      stop: { fiveHour: 90, weekly: 95, monthly: 98 },
    },
  });
  assert.equal(aboveStop, null, 'reserve.weekly > stop.weekly is contradictory');
  const valid = normalizeQuotaPolicy({
    ...DEFAULT_QUOTA_POLICY,
    defaults: {
      reserve: { fiveHour: 60, weekly: 70 },
      stop: { fiveHour: 90, weekly: 95, monthly: 98 },
    },
  });
  assert.ok(valid);
});

test('provider overrides use own keys and cannot pollute Object.prototype', () => {
  const policy = normalizeQuotaPolicy({
    ...DEFAULT_QUOTA_POLICY,
    overrides: JSON.parse('{"__proto__":{"reserve":{"fiveHour":10}}}'),
  });
  assert.ok(policy);
  assert.equal(({} as any).reserve, undefined, 'Object.prototype is untouched');
  assert.equal(Object.prototype.hasOwnProperty.call(policy!.overrides, '__proto__'), true);
});

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BackupManifest, VerifiedLocalCopy } from './oabc-backup';
import { loadBackupModuleWithSyntheticAcl } from './oabc-backup-test-support';
import { cleanupSuiteTempDir, createSuiteTempDirSync } from './test-temp-dirs';

const backup = loadBackupModuleWithSyntheticAcl();
const { canonicalManifestJson, parseBackupManifest, sha256Hex, verifySnapshotDirectorySync } = backup;
const { createRetentionPolicy, planRetention, retentionDayKey, retentionWeekKey, validateRetentionPolicy } = require('./oabc-backup-retention') as typeof import('./oabc-backup-retention');
type ObservedRetentionSnapshot = import('./oabc-backup-retention').ObservedRetentionSnapshot;
type RetentionPolicy = import('./oabc-backup-retention').RetentionPolicy;

const EMPTY_HASH = sha256Hex('');
const fixtureRoot = createSuiteTempDirSync('oabc-retention-');
let fixtureCapability: import('./oabc-backup').BackupRootCapability;
let fixtureCounter = 0;

before(async () => {
  const volumeRoot = path.parse(fixtureRoot).root;
  const result = await backup.validateBackupRoot({ root: fixtureRoot, protectedRoots: {
    botHomes: [path.join(volumeRoot, 'retention-protected-bots')],
    install: [path.join(volumeRoot, 'retention-protected-install')],
    sharedOrSynced: [],
    checkout: [path.join(volumeRoot, 'retention-protected-checkout')],
  } });
  if (!result.ok) throw new Error(result.reason);
  fixtureCapability = result.capability;
});

after(async () => {
  await cleanupSuiteTempDir(fixtureRoot);
});

function policy(overrides: Partial<RetentionPolicy> = {}): RetentionPolicy {
  return { ...createRetentionPolicy({ timeZone: 'UTC' }), ...overrides };
}

function builtRaw(rawManifest: Record<string, unknown>): {
  manifest: BackupManifest;
  manifestSha256: string;
  localCopy: VerifiedLocalCopy;
} {
  const parsed = parseBackupManifest(rawManifest);
  if (!parsed.ok) throw new Error(`fixture manifest invalid: ${parsed.reason}`);
  const manifest = parsed.manifest;
  fixtureCounter += 1;
  const directory = path.join(fixtureRoot, `snapshot-${String(fixtureCounter).padStart(4, '0')}`);
  const payloadDirectory = path.join(directory, 'payload', 'bots');
  fs.mkdirSync(payloadDirectory, { recursive: true });
  const payloadPath = path.join(payloadDirectory, 'notes.md');
  fs.writeFileSync(payloadPath, Buffer.alloc(0));
  const manifestBytes = Buffer.from(canonicalManifestJson(manifest), 'utf8');
  const digest = sha256Hex(manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.sha256'), `${digest}\n`, 'utf8');
  const localCopy = verifySnapshotDirectorySync(fixtureCapability, directory);
  return {
    manifest: localCopy.manifest,
    manifestSha256: localCopy.manifestSha256,
    localCopy,
  };
}

function built(
  category: string,
  createdAt: string,
  backupId: string,
  overrides: Record<string, unknown> = {},
): { manifest: BackupManifest; manifestSha256: string; localCopy: VerifiedLocalCopy } {
  return builtRaw({
    schemaVersion: 1,
    backupId,
    category,
    createdAt,
    reason: 'synthetic retention fixture',
    source: { kind: 'local' },
    bytes: 0,
    files: [{ path: 'bots/notes.md', bytes: 0, sha256: EMPTY_HASH }],
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: 'stable',
    ...overrides,
  });
}

function observed(
  category: string,
  createdAt: string,
  backupId: string,
  extra: Omit<ObservedRetentionSnapshot, 'category' | 'backupId' | 'localCopy'> = {},
): ObservedRetentionSnapshot {
  const fixture = built(category, createdAt, backupId);
  return {
    category,
    backupId,
    localCopy: fixture.localCopy,
    ...extra,
  };
}

function plan(policyValue: RetentionPolicy, snapshots: readonly ObservedRetentionSnapshot[], now = '2026-12-31T00:00:00.000Z') {
  const result = planRetention(policyValue, snapshots, { now });
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.plan;
}

function decision(planValue: ReturnType<typeof plan>, backupId: string) {
  const found = planValue.decisions.find((entry) => entry.backupId === backupId);
  assert.ok(found, `missing decision for ${backupId}`);
  return found;
}

// ---------------------------------------------------------------------------
// Policy validation
// ---------------------------------------------------------------------------

test('retention policy rejects unknown fields, bad timezones and out-of-range counts', () => {
  const valid = createRetentionPolicy({ timeZone: 'Asia/Bangkok' });
  assert.equal(validateRetentionPolicy(valid).ok, true);

  const invalid: Array<[Record<string, unknown>, string]> = [
    [{ ...valid, extra: true }, 'unknown-field'],
    [{ ...valid, schemaVersion: 2 }, 'schema-version'],
    [{ ...valid, timeZone: 'Mars/Olympus' }, 'time-zone'],
    [{ ...valid, timeZone: '' }, 'time-zone'],
    [{ ...valid, weekStartsOn: 'sunday' }, 'week-start'],
    [{ ...valid, dailyKeepDays: 0 }, 'dailyKeepDays'],
    [{ ...valid, weeklyCheckpoints: 53 }, 'weeklyCheckpoints'],
    [{ ...valid, updateCheckpoints: 21 }, 'updateCheckpoints'],
    [{ ...valid, migrationKeepDays: 1.5 }, 'migrationKeepDays'],
    [{ ...valid, preChangeKeepDays: '7' }, 'preChangeKeepDays'],
  ];
  for (const [raw, reason] of invalid) {
    const result = validateRetentionPolicy(raw);
    assert.equal(result.ok, false, reason);
    if (!result.ok) assert.equal(result.reason, reason);
  }
});

test('retention defaults match DESIGN section 6 counts with an explicit timezone', () => {
  const value = createRetentionPolicy({ timeZone: 'Asia/Bangkok' });
  assert.equal(value.dailyKeepDays, 14);
  assert.equal(value.weeklyCheckpoints, 4);
  assert.equal(value.preChangeKeepDays, 7);
  assert.equal(value.updateCheckpoints, 3);
  assert.equal(value.preDeleteKeepDays, 7);
  assert.equal(value.migrationKeepDays, 30);
  assert.equal(value.weekStartsOn, 'monday');
});

// ---------------------------------------------------------------------------
// Daily / weekly windows and timezone boundaries
// ---------------------------------------------------------------------------

test('daily retention keeps the latest snapshot per each of the 14 most recent successful days', () => {
  const snapshots: ObservedRetentionSnapshot[] = [];
  for (let day = 1; day <= 15; day += 1) {
    const createdAt = `2026-12-${String(day).padStart(2, '0')}T03:00:00.000Z`;
    snapshots.push(observed('daily-bots', createdAt, `d202612${String(day).padStart(2, '0')}`));
  }
  const result = plan(policy({ weeklyCheckpoints: 0 }), snapshots);
  assert.equal(decision(result, 'd20261202').action, 'keep');
  assert.equal(decision(result, 'd20261202').reason, 'daily-recent-day');
  assert.equal(decision(result, 'd20261215').action, 'keep');
  assert.equal(decision(result, 'd20261201').action, 'auto-prune-candidate');
  assert.equal(decision(result, 'd20261201').reason, 'daily-outside-window');
  assert.deepEqual(result.autoPruneCandidates.map((entry) => entry.backupId), ['d20261201']);
});

test('calendar days and Monday weeks follow the frozen policy timezone', () => {
  // 2026-12-06T17:30Z is already 2026-12-07 in Bangkok (UTC+7).
  assert.equal(retentionDayKey('2026-12-06T17:30:00.000Z', 'Asia/Bangkok'), '2026-12-07');
  assert.equal(retentionDayKey('2026-12-06T17:30:00.000Z', 'UTC'), '2026-12-06');
  // 2026-12-06T10:00Z is 2026-12-06 (Sunday) in Bangkok (UTC+7).
  assert.equal(retentionWeekKey('2026-12-06T10:00:00.000Z', 'Asia/Bangkok'), '2026-11-30');
  assert.equal(retentionWeekKey('2026-12-07T03:00:00.000Z', 'Asia/Bangkok'), '2026-12-07');

  const snapshots = [
    observed('daily-bots', '2026-12-06T16:30:00.000Z', 'tz0000001'),
    observed('daily-bots', '2026-12-06T17:30:00.000Z', 'tz0000002'),
    observed('daily-bots', '2026-12-06T18:30:00.000Z', 'tz0000003'),
  ];
  const result = plan(policy({ timeZone: 'Asia/Bangkok', weeklyCheckpoints: 0 }), snapshots);
  // 17:30Z and 18:30Z are both Bangkok Dec 7; 16:30Z is Bangkok Dec 6.
  assert.equal(decision(result, 'tz0000003').action, 'keep');
  assert.equal(decision(result, 'tz0000002').action, 'auto-prune-candidate');
  assert.equal(decision(result, 'tz0000001').action, 'keep');
});

test('weekly checkpoints keep the latest verified snapshot per each of 4 weeks', () => {
  const snapshots: ObservedRetentionSnapshot[] = [
    // Week of 2026-11-23
    observed('daily-bots', '2026-11-23T03:00:00.000Z', 'w1older01'),
    observed('daily-bots', '2026-11-28T03:00:00.000Z', 'w1latest1'),
    // Week of 2026-11-30
    observed('daily-bots', '2026-11-30T03:00:00.000Z', 'w2older01'),
    observed('daily-bots', '2026-12-05T03:00:00.000Z', 'w2latest1'),
    // Week of 2026-12-07
    observed('daily-bots', '2026-12-07T03:00:00.000Z', 'w3latest1'),
    // Week of 2026-12-14
    observed('daily-bots', '2026-12-14T03:00:00.000Z', 'w4latest1'),
  ];
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 4 }), snapshots);
  for (const backupId of ['w1latest1', 'w2latest1', 'w3latest1', 'w4latest1']) {
    assert.equal(decision(result, backupId).action, 'keep', backupId);
    assert.equal(decision(result, backupId).reason, 'daily-weekly-checkpoint', backupId);
  }
  assert.equal(decision(result, 'w1older01').action, 'auto-prune-candidate');
  assert.equal(decision(result, 'w2older01').action, 'auto-prune-candidate');
});

test('day and week windows use the most recent successful days, not calendar gaps', () => {
  const snapshots = [
    observed('daily-bots', '2026-01-01T03:00:00.000Z', 'gap000001'),
    observed('daily-bots', '2026-12-01T03:00:00.000Z', 'gap000002'),
    observed('daily-bots', '2026-12-02T03:00:00.000Z', 'gap000003'),
  ];
  const result = plan(policy({ weeklyCheckpoints: 0 }), snapshots);
  assert.equal(decision(result, 'gap000001').action, 'keep');
  assert.equal(decision(result, 'gap000002').action, 'keep');
  assert.equal(decision(result, 'gap000003').action, 'keep');
});

test('equal timestamps break ties deterministically by backup id', () => {
  const snapshots = [
    observed('daily-bots', '2026-12-07T03:00:00.000Z', 'tie00000a'),
    observed('daily-bots', '2026-12-07T03:00:00.000Z', 'tie00000b'),
  ];
  const result = plan(policy({ weeklyCheckpoints: 0 }), snapshots);
  assert.equal(decision(result, 'tie00000b').action, 'keep');
  assert.equal(decision(result, 'tie00000a').action, 'auto-prune-candidate');

  const updates = [1, 2, 3, 4].map((index) => observed(
    'update',
    '2026-12-07T03:00:00.000Z',
    `uptie0000${index}`,
  ));
  const updatePlan = plan(policy({ updateCheckpoints: 1 }), updates);
  assert.equal(decision(updatePlan, 'uptie00004').action, 'keep');
  assert.equal(decision(updatePlan, 'uptie00003').action, 'manual-purge-candidate');
});

// ---------------------------------------------------------------------------
// Protection markers and unverified manifests
// ---------------------------------------------------------------------------

test('every protection marker preserves a snapshot that would otherwise be prunable', () => {
  const markers = ['pinned', 'in-use', 'known-good', 'd2-held', 'unknown-legacy', 'update-required', 'journal-referenced'] as const;
  const snapshots: ObservedRetentionSnapshot[] = [
    observed('daily-bots', '2026-12-07T03:00:00.000Z', 'keep00001'),
  ];
  markers.forEach((marker, index) => {
    const day = String(index + 1).padStart(2, '0');
    snapshots.push(observed('daily-bots', `2026-11-${day}T03:00:00.000Z`, `protect${index + 1}`, {
      protection: [marker],
    }));
  });
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), snapshots);
  for (let index = 0; index < markers.length; index += 1) {
    const entry = decision(result, `protect${index + 1}`);
    assert.equal(entry.action, 'preserve', markers[index]);
    assert.equal(entry.reason, 'protected');
    assert.deepEqual(entry.protectedBy, [markers[index]]);
  }
});

test('missing, forged and digest-mismatched local copies fail closed', () => {
  const fixture = built('daily-bots', '2026-11-01T03:00:00.000Z', 'corrupt01');
  for (const entry of [
    { category: 'daily-bots', backupId: 'missing01' },
    { category: 'daily-bots', backupId: 'forged01', localCopy: { ...fixture.localCopy } },
    { category: 'daily-bots', backupId: 'forged02', localCopy: JSON.parse(JSON.stringify(fixture.localCopy)) },
    { category: 'daily-bots', backupId: 'corrupt01', manifest: fixture.manifest, manifestSha256: 'f'.repeat(64) },
  ] as unknown as ObservedRetentionSnapshot[]) {
    const result = planRetention(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), [entry], { now: '2026-12-31T00:00:00.000Z' });
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(['unverified-local-copy', 'invalid-input'].includes(result.reason), result.reason);
  }
});

test('a verified local-copy identity that differs from the observed snapshot fails closed', () => {
  const fixture = built('daily-bots', '2026-12-07T03:00:00.000Z', 'identity01');
  const result = planRetention(policy(), [
    {
      category: 'daily-bots',
      backupId: 'identity02',
      localCopy: fixture.localCopy,
    },
  ], { now: '2026-12-31T00:00:00.000Z' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'identity-mismatch');
});

// ---------------------------------------------------------------------------
// Pre-change, update and ledger-gated categories
// ---------------------------------------------------------------------------

test('pre-change keeps the 7 recent days and the latest snapshot per scope', () => {
  const snapshots: ObservedRetentionSnapshot[] = [];
  for (let day = 1; day <= 8; day += 1) {
    const createdAt = `2026-11-${String(day).padStart(2, '0')}T03:00:00.000Z`;
    snapshots.push(observed('pre-change', createdAt, `pcscope0${day}`, { scope: 'bot-a' }));
  }
  // A lone snapshot for another scope is always kept even though it is old.
  snapshots.push(observed('pre-change', '2026-10-01T03:00:00.000Z', 'pcscope0b', { scope: 'bot-b' }));
  const result = plan(policy(), snapshots);
  assert.equal(decision(result, 'pcscope0b').action, 'keep');
  assert.equal(decision(result, 'pcscope0b').reason, 'pre-change-latest-scope');
  assert.equal(decision(result, 'pcscope01').action, 'auto-prune-candidate');
  assert.equal(decision(result, 'pcscope01').reason, 'pre-change-outside-window');
  assert.equal(decision(result, 'pcscope02').action, 'keep');
  assert.equal(decision(result, 'pcscope08').action, 'keep');
});

test('update retention keeps the latest 3 by count and makes the rest manual purge candidates', () => {
  const snapshots = [0, 1, 2, 3, 4, 5].map((index) => observed(
    'update',
    `2026-12-0${index + 1}T03:00:00.000Z`,
    `update000${index}`,
  ));
  snapshots.push(observed('update', '2026-11-01T03:00:00.000Z', 'update000p', { protection: ['pinned'] }));
  snapshots.push(observed('update', '2026-10-01T03:00:00.000Z', 'update000q', { protection: ['update-required'] }));
  const result = plan(policy(), snapshots);
  for (const backupId of ['update0003', 'update0004', 'update0005']) {
    assert.equal(decision(result, backupId).action, 'keep', backupId);
    assert.equal(decision(result, backupId).reason, 'update-within-count', backupId);
  }
  for (const backupId of ['update0000', 'update0001', 'update0002']) {
    assert.equal(decision(result, backupId).action, 'manual-purge-candidate', backupId);
    assert.equal(decision(result, backupId).reason, 'update-over-count', backupId);
  }
  assert.equal(decision(result, 'update000p').reason, 'protected');
  assert.equal(decision(result, 'update000q').reason, 'protected');
  assert.equal(result.autoPruneCandidates.some((entry) => entry.category === 'update'), false);
});

test('pre-delete and migration stay preserved until their verified approval exists', () => {
  const snapshots: ObservedRetentionSnapshot[] = [
    observed('pre-delete', '2026-11-01T03:00:00.000Z', 'predelete1'),
    observed('pre-delete', '2026-11-02T03:00:00.000Z', 'predelete2', {
      ownerApproved: true,
      ownerApprovedAt: '2026-11-03T03:00:00.000Z',
    }),
    observed('pre-delete', '2026-12-28T03:00:00.000Z', 'predelete3', {
      ownerApproved: true,
      ownerApprovedAt: '2026-12-28T03:00:00.000Z',
    }),
    observed('migration', '2026-01-01T03:00:00.000Z', 'migration1'),
    observed('migration', '2026-01-02T03:00:00.000Z', 'migration2', {
      acceptanceApproved: true,
      acceptanceApprovedAt: '2026-01-03T03:00:00.000Z',
    }),
    observed('migration', '2026-12-20T03:00:00.000Z', 'migration3', {
      acceptanceApproved: true,
      acceptanceApprovedAt: '2026-12-20T03:00:00.000Z',
    }),
    observed('migration', '2026-09-01T03:00:00.000Z', 'migration4', {
      acceptanceApproved: true,
      acceptanceApprovedAt: '2026-09-02T03:00:00.000Z',
      protection: ['d2-held'],
    }),
  ];
  const result = plan(policy(), snapshots);
  assert.equal(decision(result, 'predelete1').reason, 'pre-delete-awaiting-owner');
  assert.equal(decision(result, 'predelete1').action, 'preserve');
  assert.equal(decision(result, 'predelete2').reason, 'pre-delete-expired');
  assert.equal(decision(result, 'predelete2').action, 'manual-purge-candidate');
  assert.equal(decision(result, 'predelete3').reason, 'pre-delete-within-window');
  assert.equal(decision(result, 'migration1').reason, 'migration-awaiting-acceptance');
  assert.equal(decision(result, 'migration2').reason, 'migration-expired');
  assert.equal(decision(result, 'migration3').reason, 'migration-within-window');
  assert.equal(decision(result, 'migration4').reason, 'protected');
});

test('approval flags and canonical approval timestamps must agree', () => {
  const cases: Array<[ObservedRetentionSnapshot, string]> = [
    [{ category: 'pre-delete', backupId: 'approval01', ownerApproved: true } as unknown as ObservedRetentionSnapshot, 'approval flag requires a canonical timestamp'],
    [{ category: 'pre-delete', backupId: 'approval02', ownerApprovedAt: '2026-12-01T00:00:00.000Z' } as unknown as ObservedRetentionSnapshot, 'timestamp requires a true flag'],
    [{ category: 'pre-delete', backupId: 'approval03', ownerApproved: true, ownerApprovedAt: '2026-12-01' } as unknown as ObservedRetentionSnapshot, 'not canonical'],
    [{ category: 'migration', backupId: 'approval04', acceptanceApproved: true, acceptanceApprovedAt: '2026-02-30T00:00:00.000Z' } as unknown as ObservedRetentionSnapshot, 'invalid calendar date'],
  ];
  for (const [snapshot, label] of cases) {
    const result = planRetention(policy(), [snapshot], { now: '2026-12-31T00:00:00.000Z' });
    assert.equal(result.ok, false, label);
    if (!result.ok) assert.equal(result.reason, 'invalid-input', label);
  }

  const fixture = built('pre-delete', '2026-12-10T00:00:00.000Z', 'approval05');
  const preCreation = planRetention(policy(), [{
    category: 'pre-delete',
    backupId: 'approval05',
    localCopy: fixture.localCopy,
    ownerApproved: true,
    ownerApprovedAt: '2026-12-09T23:59:59.999Z',
  }], { now: '2026-12-31T00:00:00.000Z' });
  assert.equal(preCreation.ok, false);
  if (!preCreation.ok) assert.equal(preCreation.reason, 'invalid-input');
});

test('pre-delete and migration windows are measured from the approval timestamps', () => {
  const snapshots: ObservedRetentionSnapshot[] = [
    // Old snapshots with recent approvals stay inside their windows.
    observed('pre-delete', '2026-01-01T03:00:00.000Z', 'approved01', {
      ownerApproved: true,
      ownerApprovedAt: '2026-12-29T03:00:00.000Z',
    }),
    // Old snapshots with aged approvals become manual-purge candidates.
    observed('pre-delete', '2026-01-02T03:00:00.000Z', 'approved02', {
      ownerApproved: true,
      ownerApprovedAt: '2026-11-01T03:00:00.000Z',
    }),
    observed('migration', '2026-01-03T03:00:00.000Z', 'approved03', {
      acceptanceApproved: true,
      acceptanceApprovedAt: '2026-12-10T03:00:00.000Z',
    }),
    observed('migration', '2026-01-04T03:00:00.000Z', 'approved04', {
      acceptanceApproved: true,
      acceptanceApprovedAt: '2026-10-01T03:00:00.000Z',
    }),
  ];
  const result = plan(policy(), snapshots);
  assert.equal(decision(result, 'approved01').action, 'keep');
  assert.equal(decision(result, 'approved01').reason, 'pre-delete-within-window');
  assert.equal(decision(result, 'approved02').action, 'manual-purge-candidate');
  assert.equal(decision(result, 'approved02').reason, 'pre-delete-expired');
  assert.equal(decision(result, 'approved03').action, 'keep');
  assert.equal(decision(result, 'approved03').reason, 'migration-within-window');
  assert.equal(decision(result, 'approved04').action, 'manual-purge-candidate');
  assert.equal(decision(result, 'approved04').reason, 'migration-expired');
});

test('future-dated snapshots are preserved and consume no window or count slots', () => {
  const now = '2026-12-07T00:00:00.000Z';
  const snapshots: ObservedRetentionSnapshot[] = [
    observed('daily-bots', '2026-12-05T03:00:00.000Z', 'futured01'),
    observed('daily-bots', '2026-12-06T03:00:00.000Z', 'futured02'),
    observed('daily-bots', '2026-12-10T03:00:00.000Z', 'futured03'),
    observed('pre-change', '2026-01-01T03:00:00.000Z', 'futurep01', { scope: 'bot-a' }),
    observed('pre-change', '2026-12-11T03:00:00.000Z', 'futurep02', { scope: 'bot-a' }),
    observed('update', '2026-12-06T03:00:00.000Z', 'futureu01'),
    observed('update', '2026-12-20T03:00:00.000Z', 'futureu02'),
  ];
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0, preChangeKeepDays: 1, updateCheckpoints: 1 }), snapshots, now);

  // The future daily snapshot does not displace the latest real day.
  assert.equal(decision(result, 'futured02').reason, 'daily-recent-day');
  assert.equal(decision(result, 'futured01').action, 'auto-prune-candidate');
  // The future pre-change snapshot does not take the latest-per-scope slot.
  assert.equal(decision(result, 'futurep01').reason, 'pre-change-latest-scope');
  // The future update snapshot does not take the count slot.
  assert.equal(decision(result, 'futureu01').reason, 'update-within-count');

  for (const backupId of ['futured03', 'futurep02', 'futureu02']) {
    assert.equal(decision(result, backupId).action, 'preserve', backupId);
    assert.equal(decision(result, backupId).reason, 'future-dated', backupId);
  }
  assert.equal(result.autoPruneCandidates.some((entry) => entry.reason === 'future-dated'), false);
  assert.equal(result.manualPurgeCandidates.some((entry) => entry.reason === 'future-dated'), false);
});

test('unknown/legacy categories cannot carry a verified local copy and fail closed', () => {
  let invalidManifest = false;
  try {
    builtRaw({
      schemaVersion: 1,
      backupId: 'unknown002',
      category: 'legacy-unknown',
      createdAt: '2026-12-07T03:00:00.000Z',
      reason: 'synthetic legacy fixture',
      source: { kind: 'local' },
      bytes: 0,
      files: [{ path: 'bots/notes.md', bytes: 0, sha256: EMPTY_HASH }],
      missingOptional: [],
      exporterVersion: '1.0.0',
      consistency: 'stable',
    });
  } catch {
    invalidManifest = true;
  }
  assert.equal(invalidManifest, true);
  const result = planRetention(policy(), [
    { category: 'legacy-unknown', backupId: 'unknown001' },
  ] as unknown as ObservedRetentionSnapshot[], { now: '2026-12-31T00:00:00.000Z' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'unverified-local-copy');
});

test('day and week keys keep four-digit years below 100', () => {
  assert.equal(retentionDayKey('0050-06-15T00:00:00.000Z', 'UTC'), '0050-06-15');
  assert.equal(retentionDayKey('0099-12-31T00:00:00.000Z', 'UTC'), '0099-12-31');
  // 0050-06-15 is a Wednesday, so the Monday-based week starts on 0050-06-13.
  assert.equal(retentionWeekKey('0050-06-15T00:00:00.000Z', 'UTC'), '0050-06-13');
  assert.equal(retentionWeekKey('0055-01-01T00:00:00.000Z', 'UTC'), '0054-12-28');
});

test('day and week keys keep astronomical year zero distinct from year 1', () => {
  assert.equal(retentionDayKey('0000-01-01T00:00:00.000Z', 'UTC'), '0000-01-01');
  assert.equal(retentionDayKey('0001-01-01T00:00:00.000Z', 'UTC'), '0001-01-01');
  assert.notEqual(
    retentionDayKey('0000-01-01T00:00:00.000Z', 'UTC'),
    retentionDayKey('0001-01-01T00:00:00.000Z', 'UTC'),
  );

  // UTC 0000-12-31 is 1 BC, but Bangkok (UTC+7) is already 0001-01-01 AD.
  assert.equal(retentionDayKey('0000-12-31T18:00:00.000Z', 'UTC'), '0000-12-31');
  assert.equal(retentionDayKey('0000-12-31T18:00:00.000Z', 'Asia/Bangkok'), '0001-01-01');

  // 0000-01-01 is a Saturday, so its Monday week starts in astronomical year -1.
  assert.equal(retentionWeekKey('0000-01-01T00:00:00.000Z', 'UTC'), '-0001-12-27');
  assert.equal(retentionWeekKey('0000-01-02T00:00:00.000Z', 'UTC'), '-0001-12-27');
  assert.equal(retentionWeekKey('0000-01-03T00:00:00.000Z', 'UTC'), '0000-01-03');
  assert.equal(retentionWeekKey('0001-01-01T00:00:00.000Z', 'UTC'), '0001-01-01');
  assert.notEqual(
    retentionWeekKey('0000-01-01T00:00:00.000Z', 'UTC'),
    retentionWeekKey('0001-01-01T00:00:00.000Z', 'UTC'),
  );
});

test('retention keeps and prunes distinct year-zero days and weeks', () => {
  const daySnapshots = [
    observed('daily-bots', '0000-01-01T03:00:00.000Z', 'zeroday01'),
    observed('daily-bots', '0001-01-01T03:00:00.000Z', 'oneyday01'),
  ];
  const dayPlan = plan(
    policy({ dailyKeepDays: 2, weeklyCheckpoints: 0 }),
    daySnapshots,
    '0001-01-02T00:00:00.000Z',
  );
  // Distinct day keys give each snapshot its own recent-day slot.
  assert.equal(decision(dayPlan, 'zeroday01').action, 'keep');
  assert.equal(decision(dayPlan, 'zeroday01').reason, 'daily-recent-day');
  assert.equal(decision(dayPlan, 'oneyday01').action, 'keep');
  assert.equal(decision(dayPlan, 'oneyday01').reason, 'daily-recent-day');

  const dayPrunePlan = plan(
    policy({ dailyKeepDays: 2, weeklyCheckpoints: 0 }),
    [
      observed('daily-bots', '0000-01-01T03:00:00.000Z', 'zeroday01'),
      observed('daily-bots', '0000-01-02T03:00:00.000Z', 'twoday01'),
      observed('daily-bots', '0001-01-01T03:00:00.000Z', 'oneyday01'),
    ],
    '0001-01-02T00:00:00.000Z',
  );
  // The two newest distinct days win the two slots; the oldest day is pruned.
  assert.equal(decision(dayPrunePlan, 'twoday01').action, 'keep');
  assert.equal(decision(dayPrunePlan, 'oneyday01').action, 'keep');
  assert.equal(decision(dayPrunePlan, 'zeroday01').action, 'auto-prune-candidate');
  assert.equal(decision(dayPrunePlan, 'zeroday01').reason, 'daily-outside-window');

  const weekSnapshots = [
    observed('daily-bots', '0000-01-01T03:00:00.000Z', 'zeroweek1'),
    observed('daily-bots', '0001-01-01T03:00:00.000Z', 'oneweek01'),
  ];
  const weekPlan = plan(
    policy({ dailyKeepDays: 1, weeklyCheckpoints: 2 }),
    weekSnapshots,
    '0001-01-02T00:00:00.000Z',
  );
  // Only the newest day is a daily slot; the older snapshot survives because
  // its Monday week is a distinct checkpoint from year 1.
  assert.equal(decision(weekPlan, 'oneweek01').action, 'keep');
  assert.equal(decision(weekPlan, 'zeroweek1').action, 'keep');
  assert.equal(decision(weekPlan, 'zeroweek1').reason, 'daily-weekly-checkpoint');

  const weekPrunePlan = plan(
    policy({ dailyKeepDays: 1, weeklyCheckpoints: 2 }),
    [
      observed('daily-bots', '0000-01-01T03:00:00.000Z', 'zeroweek1'),
      observed('daily-bots', '0000-12-25T03:00:00.000Z', 'oldweek01'),
      observed('daily-bots', '0001-01-01T03:00:00.000Z', 'oneweek01'),
    ],
    '0001-01-02T00:00:00.000Z',
  );
  // Two newest distinct weeks fill the checkpoints; the oldest week is pruned.
  assert.equal(decision(weekPrunePlan, 'oldweek01').action, 'keep');
  assert.equal(decision(weekPrunePlan, 'oneweek01').action, 'keep');
  assert.equal(decision(weekPrunePlan, 'zeroweek1').action, 'auto-prune-candidate');
  assert.equal(decision(weekPrunePlan, 'zeroweek1').reason, 'daily-outside-window');
});

test('Pacific/Kiritimati local year 10000 sorts after 9999 and keeps the newest daily snapshot', () => {
  const timeZone = 'Pacific/Kiritimati';
  // UTC 9999-12-30T10:00Z and 9999-12-31T10:00Z are local 9999-12-31 and
  // local 10000-01-01 in UTC+14. The lexical order of those keys is reversed.
  assert.equal(retentionDayKey('9999-12-30T10:00:00.000Z', timeZone), '9999-12-31');
  assert.equal(retentionDayKey('9999-12-31T10:00:00.000Z', timeZone), '10000-01-01');
  assert.equal(retentionWeekKey('9999-12-31T10:00:00.000Z', timeZone), '9999-12-27');
  assert.ok('10000-01-01' < '9999-12-31', 'string order must not be used for calendar selection');

  const now = '9999-12-31T23:59:59.999Z';
  const snapshots = [
    observed('daily-bots', '9999-12-30T10:00:00.000Z', 'local9999a'),
    observed('daily-bots', '9999-12-31T10:00:00.000Z', 'local10000'),
  ];
  const result = plan(policy({ timeZone, dailyKeepDays: 1, weeklyCheckpoints: 0 }), snapshots, now);
  assert.equal(decision(result, 'local10000').action, 'keep');
  assert.equal(decision(result, 'local10000').reason, 'daily-recent-day');
  assert.equal(decision(result, 'local9999a').action, 'auto-prune-candidate');
  assert.equal(decision(result, 'local9999a').reason, 'daily-outside-window');
  assert.deepEqual(result.autoPruneCandidates.map((entry) => entry.backupId), ['local9999a']);
});

test('Pacific/Kiritimati pre-change selection keeps the local year 10000 snapshot', () => {
  const timeZone = 'Pacific/Kiritimati';
  const now = '9999-12-31T23:59:59.999Z';
  const snapshots = [
    observed('pre-change', '9999-12-30T10:00:00.000Z', 'pclocal99', { scope: 'bot-a' }),
    observed('pre-change', '9999-12-31T10:00:00.000Z', 'pclocal10k', { scope: 'bot-a' }),
  ];
  const result = plan(policy({ timeZone, preChangeKeepDays: 1 }), snapshots, now);
  assert.equal(decision(result, 'pclocal10k').action, 'keep');
  assert.equal(decision(result, 'pclocal10k').reason, 'pre-change-latest-scope');
  assert.equal(decision(result, 'pclocal99').action, 'auto-prune-candidate');
  assert.equal(decision(result, 'pclocal99').reason, 'pre-change-outside-window');
  assert.deepEqual(result.autoPruneCandidates.map((entry) => entry.backupId), ['pclocal99']);
});

test('calendar selection orders year zero and year 1 boundaries chronologically', () => {
  assert.equal(retentionDayKey('0000-12-31T23:00:00.000Z', 'UTC'), '0000-12-31');
  assert.equal(retentionDayKey('0001-01-01T00:00:00.000Z', 'UTC'), '0001-01-01');
  // 0000-01-01 is a Saturday, so its Monday week starts in astronomical year -1.
  assert.equal(retentionWeekKey('0000-01-01T00:00:00.000Z', 'UTC'), '-0001-12-27');
  assert.equal(retentionWeekKey('0000-01-03T00:00:00.000Z', 'UTC'), '0000-01-03');
  assert.equal(retentionWeekKey('0001-01-01T00:00:00.000Z', 'UTC'), '0001-01-01');

  // With one day slot, year 1 must win over year 0 (numeric year, not strings).
  const now = '0001-01-02T00:00:00.000Z';
  const dayPlan = plan(
    policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }),
    [
      observed('daily-bots', '0000-12-31T03:00:00.000Z', 'zerolast1'),
      observed('daily-bots', '0001-01-01T03:00:00.000Z', 'oneyfirst'),
    ],
    now,
  );
  assert.equal(decision(dayPlan, 'oneyfirst').action, 'keep');
  assert.equal(decision(dayPlan, 'oneyfirst').reason, 'daily-recent-day');
  assert.equal(decision(dayPlan, 'zerolast1').action, 'auto-prune-candidate');
  assert.equal(decision(dayPlan, 'zerolast1').reason, 'daily-outside-window');

  // Two week checkpoints span the BCE/year-zero boundary; the oldest BCE week
  // must be the one pruned, never the newer year-zero week.
  const weekPlan = plan(
    policy({ dailyKeepDays: 1, weeklyCheckpoints: 2 }),
    [
      observed('daily-bots', '0000-01-01T03:00:00.000Z', 'zeroweekb'), // week -0001-12-27
      observed('daily-bots', '0000-01-03T03:00:00.000Z', 'zeroweekc'), // week 0000-01-03
      observed('daily-bots', '0000-01-10T03:00:00.000Z', 'zeroweekd'), // week 0000-01-10
    ],
    now,
  );
  assert.equal(decision(weekPlan, 'zeroweekd').action, 'keep');
  assert.equal(decision(weekPlan, 'zeroweekd').reason, 'daily-weekly-checkpoint');
  assert.equal(decision(weekPlan, 'zeroweekc').action, 'keep');
  assert.equal(decision(weekPlan, 'zeroweekc').reason, 'daily-weekly-checkpoint');
  assert.equal(decision(weekPlan, 'zeroweekb').action, 'auto-prune-candidate');
  assert.equal(decision(weekPlan, 'zeroweekb').reason, 'daily-outside-window');
});

test('git bundles keep the latest per ref and require proof before purge', () => {
  const snapshots: ObservedRetentionSnapshot[] = [
    observed('git-bundles', '2026-11-01T03:00:00.000Z', 'bundle001', { ref: 'refs/heads/main' }),
    observed('git-bundles', '2026-12-01T03:00:00.000Z', 'bundle002', { ref: 'refs/heads/main' }),
    observed('git-bundles', '2026-10-01T03:00:00.000Z', 'bundle003', { ref: 'refs/tags/v1' }),
    observed('git-bundles', '2026-09-01T03:00:00.000Z', 'bundle004', { ref: 'refs/tags/v1', alternativeRestoreProven: true }),
  ];
  const result = plan(policy(), snapshots);
  assert.equal(decision(result, 'bundle002').reason, 'git-bundle-latest-ref');
  assert.equal(decision(result, 'bundle003').reason, 'git-bundle-latest-ref');
  assert.equal(decision(result, 'bundle001').reason, 'git-bundle-awaiting-proof');
  assert.equal(decision(result, 'bundle001').action, 'preserve');
  assert.equal(decision(result, 'bundle004').reason, 'git-bundle-superseded');
  assert.equal(decision(result, 'bundle004').action, 'manual-purge-candidate');
});

// ---------------------------------------------------------------------------
// Input safety and determinism
// ---------------------------------------------------------------------------

test('retention rejects duplicate identities, unknown markers and invalid input', () => {
  const fixture = built('daily-bots', '2026-12-07T03:00:00.000Z', 'dupe00001');
  const duplicate = planRetention(policy(), [
    { category: 'daily-bots', backupId: 'dupe00001', localCopy: fixture.localCopy },
    { category: 'daily-bots', backupId: 'dupe00001', localCopy: fixture.localCopy },
  ], { now: '2026-12-31T00:00:00.000Z' });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.reason, 'duplicate-snapshot');

  const unknownMarker = planRetention(policy(), [
    { category: 'daily-bots', backupId: 'dupe00002', protection: ['mystery'] as never } as unknown as ObservedRetentionSnapshot,
  ], { now: '2026-12-31T00:00:00.000Z' });
  assert.equal(unknownMarker.ok, false);

  const badNow = planRetention(policy(), [], { now: '2026-12-31' });
  assert.equal(badNow.ok, false);
  if (!badNow.ok) assert.equal(badNow.reason, 'invalid-now');

  const badPolicy = planRetention({ schemaVersion: 1 }, [], { now: '2026-12-31T00:00:00.000Z' });
  assert.equal(badPolicy.ok, false);
  if (!badPolicy.ok) assert.equal(badPolicy.reason, 'invalid-policy');
});

test('retention plans are deterministic, immutable and never mutate the input', () => {
  const snapshotList = [
    observed('daily-bots', '2026-12-07T03:00:00.000Z', 'stable001'),
    observed('daily-bots', '2026-11-07T03:00:00.000Z', 'stable002', { protection: ['pinned'] }),
  ];
  const before = JSON.stringify(snapshotList);
  const first = plan(policy(), snapshotList);
  const second = plan(policy(), snapshotList);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(JSON.stringify(snapshotList), before);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.decisions), true);
  assert.equal(Object.isFrozen(first.policy), true);
  assert.ok(first.decisions.every((entry) => Object.isFrozen(entry)));
});

test('auto-prune candidates are limited to daily and pre-change snapshots', () => {
  const snapshots: ObservedRetentionSnapshot[] = [
    observed('daily-bots', '2026-12-07T03:00:00.000Z', 'eligible1'),
    observed('daily-bots', '2026-01-01T03:00:00.000Z', 'eligible2'),
    observed('pre-change', '2026-01-02T03:00:00.000Z', 'eligible3'),
    observed('pre-change', '2026-12-07T03:00:00.000Z', 'eligible10'),
    observed('update', '2026-01-03T03:00:00.000Z', 'eligible4'),
    observed('update', '2026-01-04T03:00:00.000Z', 'eligible5'),
    observed('update', '2026-01-05T03:00:00.000Z', 'eligible6'),
    observed('update', '2026-01-06T03:00:00.000Z', 'eligible7'),
    observed('pre-delete', '2026-01-07T03:00:00.000Z', 'eligible8', {
      ownerApproved: true,
      ownerApprovedAt: '2026-01-08T03:00:00.000Z',
    }),
    observed('migration', '2026-01-08T03:00:00.000Z', 'eligible9', {
      acceptanceApproved: true,
      acceptanceApprovedAt: '2026-01-09T03:00:00.000Z',
    }),
  ];
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0, preChangeKeepDays: 1 }), snapshots);
  assert.deepEqual(
    [...new Set(result.autoPruneCandidates.map((entry) => entry.category))].sort(),
    ['daily-bots', 'pre-change'],
  );
  assert.equal(result.autoPruneCandidates.some((entry) => entry.category === 'update'), false);
});


// ---------------------------------------------------------------------------
// B1b: per-bot retention, partial packs and newer-verified-copy pruning
// ---------------------------------------------------------------------------

function observedWithManifest(
  category: string,
  createdAt: string,
  backupId: string,
  options: { readonly botId?: string; readonly partial?: boolean; readonly extra?: Partial<ObservedRetentionSnapshot> } = {},
): ObservedRetentionSnapshot {
  const partial = options.partial === true;
  const rawManifest: Record<string, unknown> = {
    schemaVersion: 1,
    backupId,
    category,
    createdAt,
    reason: 'synthetic retention fixture',
    source: { kind: 'local' },
    bytes: 0,
    files: [{ path: 'bots/notes.md', bytes: 0, sha256: EMPTY_HASH }],
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: partial ? 'partial' : 'stable',
    ...(options.botId !== undefined ? { botId: options.botId } : {}),
    ...(partial ? { omissions: [{ path: 'bots/omitted.md', folder: null, reason: 'unapproved-secret', lines: [2] }] } : {}),
  };
  const verified = builtRaw(rawManifest);
  return {
    category,
    backupId,
    localCopy: verified.localCopy,
    ...(options.extra ?? {}),
  };
}

test('daily retention is grouped per bot and needs a newer copy for the same bot', () => {
  const snapshots = [
    observedWithManifest('daily-bots', '2026-12-01T03:00:00.000Z', 'botaa001', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-02T03:00:00.000Z', 'botaa002', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-01T03:00:00.000Z', 'botbb001', { botId: 'bot_b' }),
    observedWithManifest('daily-bots', '2026-12-02T03:00:00.000Z', 'botbb002', { botId: 'bot_b' }),
    observedWithManifest('daily-bots', '2026-12-01T03:00:00.000Z', 'botcc001', { botId: 'bot_c' }),
    observedWithManifest('daily-bots', '2026-12-02T03:00:00.000Z', 'botcc002', { botId: 'bot_c' }),
  ];
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), snapshots);
  for (const backupId of ['botaa002', 'botbb002', 'botcc002']) {
    assert.equal(decision(result, backupId).action, 'keep', backupId);
    assert.equal(decision(result, backupId).reason, 'daily-recent-day', backupId);
  }
  for (const backupId of ['botaa001', 'botbb001', 'botcc001']) {
    assert.equal(decision(result, backupId).action, 'auto-prune-candidate', backupId);
  }
  assert.equal(decision(result, 'botaa002').botId, 'bot_a');
  assert.equal(decision(result, 'botaa002').consistency, 'stable');
  assert.equal(decision(result, 'botaa002').partial, false);
  assert.equal(decision(result, 'botaa002').omissionCount, 0);
});

test('partial packs never replace complete copies and complete packs need a newer complete copy', () => {
  const base = [
    observedWithManifest('daily-bots', '2026-12-01T03:00:00.000Z', 'complete1', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-02T03:00:00.000Z', 'partial02', { botId: 'bot_a', partial: true }),
  ];
  const first = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), base);
  // The complete copy keeps the successful day slot; the partial copy does not occupy it.
  assert.equal(decision(first, 'complete1').action, 'keep');
  assert.equal(decision(first, 'complete1').reason, 'daily-recent-day');
  assert.equal(decision(first, 'partial02').action, 'preserve');
  assert.equal(decision(first, 'partial02').reason, 'no-newer-verified-copy');
  assert.equal(decision(first, 'partial02').partial, true);
  assert.equal(decision(first, 'partial02').consistency, 'partial');
  assert.equal(decision(first, 'partial02').omissionCount, 1);
  assert.ok(decision(first, 'partial02').createdAt !== null);

  const withCompleteNewer = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), [
    ...base,
    observedWithManifest('daily-bots', '2026-12-03T03:00:00.000Z', 'complete3', { botId: 'bot_a' }),
  ]);
  assert.equal(decision(withCompleteNewer, 'complete3').action, 'keep');
  assert.equal(decision(withCompleteNewer, 'complete1').action, 'auto-prune-candidate');
  assert.equal(decision(withCompleteNewer, 'partial02').action, 'auto-prune-candidate');

  // Same day: the older complete copy wins the day slot over a newer partial one.
  const sameDay = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), [
    observedWithManifest('daily-bots', '2026-12-01T03:00:00.000Z', 'complete1', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-01T04:00:00.000Z', 'partial02', { botId: 'bot_a', partial: true }),
  ]);
  assert.equal(decision(sameDay, 'complete1').action, 'keep');
  assert.equal(decision(sameDay, 'complete1').reason, 'daily-recent-day');
  assert.notEqual(decision(sameDay, 'partial02').action, 'keep');

  // Pre-change latest-per-scope prefers complete; an older partial is pruned only
  // after a newer verified copy for the same scope exists.
  const preChange = plan(policy({ preChangeKeepDays: 1, dailyKeepDays: 1, weeklyCheckpoints: 0 }), [
    observedWithManifest('pre-change', '2026-11-01T03:00:00.000Z', 'pcstable1', { botId: 'bot_a', extra: { scope: 'bot-a' } }),
    observedWithManifest('pre-change', '2026-11-02T03:00:00.000Z', 'pcpart001', { botId: 'bot_a', partial: true, extra: { scope: 'bot-a' } }),
    observedWithManifest('pre-change', '2026-11-01T03:00:00.000Z', 'pcoldpart', { botId: 'bot_a', partial: true, extra: { scope: 'bot-x' } }),
    observedWithManifest('pre-change', '2026-11-02T03:00:00.000Z', 'pcxstable', { botId: 'bot_a', extra: { scope: 'bot-x' } }),
  ]);
  assert.equal(decision(preChange, 'pcstable1').action, 'keep');
  assert.equal(decision(preChange, 'pcstable1').reason, 'pre-change-latest-scope');
  assert.equal(decision(preChange, 'pcpart001').action, 'preserve');
  assert.equal(decision(preChange, 'pcpart001').reason, 'no-newer-verified-copy');
  assert.equal(decision(preChange, 'pcxstable').action, 'keep');
  assert.equal(decision(preChange, 'pcoldpart').action, 'auto-prune-candidate');
});

test('partial copies stay out of successful-day and weekly checkpoint slots', () => {
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 1 }), [
    observedWithManifest('daily-bots', '2026-11-30T03:00:00.000Z', 'weekc001', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-08T03:00:00.000Z', 'weekp002', { botId: 'bot_a', partial: true }),
  ]);
  assert.equal(decision(result, 'weekc001').action, 'keep');
  assert.equal(decision(result, 'weekc001').reason, 'daily-weekly-checkpoint');
  assert.equal(decision(result, 'weekp002').action, 'preserve');
  assert.equal(decision(result, 'weekp002').reason, 'no-newer-verified-copy');
  assert.notEqual(decision(result, 'weekp002').reason, 'daily-weekly-checkpoint');
  assert.notEqual(decision(result, 'weekp002').reason, 'daily-recent-day');
});

test('referenced and in-use protection markers preserve a copy from pruning', () => {
  const result = plan(policy({ dailyKeepDays: 1, weeklyCheckpoints: 0 }), [
    observedWithManifest('daily-bots', '2026-12-07T03:00:00.000Z', 'keep00001', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-11-01T03:00:00.000Z', 'referenc1', {
      botId: 'bot_a', extra: { protection: ['referenced'] },
    }),
    observedWithManifest('daily-bots', '2026-11-02T03:00:00.000Z', 'inuse0001', {
      botId: 'bot_a', extra: { protection: ['in-use'] },
    }),
  ]);
  assert.equal(decision(result, 'referenc1').action, 'preserve');
  assert.equal(decision(result, 'referenc1').reason, 'protected');
  assert.deepEqual(decision(result, 'referenc1').protectedBy, ['referenced']);
  assert.equal(decision(result, 'inuse0001').action, 'preserve');
  assert.equal(decision(result, 'inuse0001').reason, 'protected');
});

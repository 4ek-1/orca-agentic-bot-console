import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BackupManifest, BackupProtectedRoots, BackupRootCapability, VerifiedLocalCopy } from './oabc-backup';
import type { LockLease } from './oabc-locks';
import type { ObservedRetentionSnapshot } from './oabc-backup-retention';
import { loadBackupModuleWithSyntheticAcl } from './oabc-backup-test-support';
import { writeOabcMarker } from './oabc-bot-write';
import { withOabcJobLock } from './oabc-write';
import { cleanupSuiteTempDir, createSuiteTempDirSync } from './test-temp-dirs';

const backup = loadBackupModuleWithSyntheticAcl();
const { canonicalManifestJson, parseBackupManifest, sha256Hex, verifySnapshotDirectorySync } = backup;
const {
  createRetentionPolicyFromSettings, planRetentionFromSettings, pruneRetention, cleanKeptVersions, OABC_CLEANER_KEEP_TEXT,
} = require('./oabc-backup-retention-run') as typeof import('./oabc-backup-retention-run');

const EMPTY_HASH = sha256Hex('');
const fixtureRoot = createSuiteTempDirSync('oabc-retention-run-');
let fixtureCapability: BackupRootCapability;
let fixtureCounter = 0;

before(async () => {
  const volumeRoot = path.parse(fixtureRoot).root;
  const result = await backup.validateBackupRoot({ root: fixtureRoot, protectedRoots: {
    botHomes: [path.join(volumeRoot, 'retention-run-protected-bots')],
    install: [path.join(volumeRoot, 'retention-run-protected-install')],
    sharedOrSynced: [],
    checkout: [path.join(volumeRoot, 'retention-run-protected-checkout')],
  } });
  if (!result.ok) throw new Error(result.reason);
  fixtureCapability = result.capability;
});

after(async () => {
  await cleanupSuiteTempDir(fixtureRoot);
});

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
  fs.writeFileSync(path.join(payloadDirectory, 'notes.md'), Buffer.alloc(0));
  const manifestBytes = Buffer.from(canonicalManifestJson(manifest), 'utf8');
  const digest = sha256Hex(manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.sha256'), `${digest}\n`, 'utf8');
  const localCopy = verifySnapshotDirectorySync(fixtureCapability, directory);
  return { manifest: localCopy.manifest, manifestSha256: localCopy.manifestSha256, localCopy };
}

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
  return { category, backupId, localCopy: verified.localCopy, ...(options.extra ?? {}) };
}

function decision(planValue: import('./oabc-backup-retention').RetentionPlan, backupId: string) {
  const found = planValue.decisions.find((entry) => entry.backupId === backupId);
  assert.ok(found, `missing decision for ${backupId}`);
  return found;
}


// ---------------------------------------------------------------------------
// B2 (b3): settings retention wrapper and locked prune
// ---------------------------------------------------------------------------

interface B3Fixture {
  readonly root: string;
  readonly dataDir: string;
  readonly backupRoot: string;
  readonly botsRoot: string;
  readonly capability: BackupRootCapability;
  readonly protectedRoots: BackupProtectedRoots;
}

type B3Pack = Extract<Awaited<ReturnType<typeof backup.createBotBackupPack>>, { ok: true }>;

interface B3PruneScenario {
  readonly fixture: B3Fixture;
  readonly home: string;
  readonly oldPack: B3Pack;
  readonly newerPacks: readonly B3Pack[];
}

const B3_NOW = '2026-12-21T04:00:00.000Z';
const B3_NEWER_TIMES = [
  '2026-11-17T03:00:00.000Z',
  '2026-11-24T03:00:00.000Z',
  '2026-12-01T03:00:00.000Z',
  '2026-12-08T03:00:00.000Z',
] as const;

async function createB3Fixture(): Promise<B3Fixture> {
  const root = createSuiteTempDirSync('oabc-b3-');
  const backupRoot = path.join(root, 'backups');
  const dataDir = path.join(root, 'data');
  const botsRoot = path.join(root, 'bots');
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(botsRoot, { recursive: true });
  const protectedRoots: BackupProtectedRoots = {
    botHomes: [botsRoot],
    install: [path.join(root, 'install')],
    sharedOrSynced: [],
    checkout: [path.join(root, 'checkout')],
  };
  const validated = await backup.validateBackupRoot({ root: backupRoot, protectedRoots });
  if (!validated.ok) throw new Error(`b3 fixture root: ${validated.message}`);
  return { root, dataDir, backupRoot, botsRoot, capability: validated.capability, protectedRoots };
}

function createBotHome(fixture: B3Fixture, botId: string, content = 'hello\n'): string {
  const home = path.join(fixture.botsRoot, botId);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'notes.md'), content, 'utf8');
  return home;
}

async function createB3Pack(
  fixture: B3Fixture,
  options: { home: string; botId: string; category: 'daily-bots' | 'pre-change'; createdAt: string; backupId: string },
): Promise<B3Pack> {
  const created = await backup.createBotBackupPack({
    capability: fixture.capability,
    homeRoot: options.home,
    botId: options.botId,
    category: options.category,
    reason: options.category === 'pre-change' ? 'pre-change' : 'scheduled',
    createdAt: options.createdAt,
    backupId: options.backupId,
    sourceKind: 'local',
  });
  if (!created.ok) assert.fail(JSON.stringify(created));
  return created;
}

async function withFixtureLock<T>(dataDir: string, task: (lease: LockLease) => Promise<T>): Promise<T> {
  const locked = await withOabcJobLock(dataDir, task);
  if (!locked.ok) assert.fail(locked.code);
  return locked.value;
}

async function createPruneScenario(): Promise<B3PruneScenario> {
  const fixture = await createB3Fixture();
  const home = createBotHome(fixture, 'bot_a');
  const oldPack = await createB3Pack(fixture, {
    home, botId: 'bot_a', category: 'daily-bots', createdAt: '2026-10-01T03:00:00.000Z', backupId: 'oldpack001',
  });
  const newerPacks = [];
  for (const [index, createdAt] of B3_NEWER_TIMES.entries()) {
    newerPacks.push(await createB3Pack(fixture, {
      home, botId: 'bot_a', category: 'daily-bots', createdAt, backupId: `newer000${index + 1}`,
    }));
  }
  return { fixture, home, oldPack, newerPacks };
}

function pruneOptions(
  scenario: B3PruneScenario,
  lease: LockLease,
  overrides: Partial<Parameters<typeof pruneRetention>[0]> = {},
): Parameters<typeof pruneRetention>[0] {
  return {
    dataDir: scenario.fixture.dataDir,
    capability: scenario.fixture.capability,
    operationLock: lease,
    bots: [{ botId: 'bot_a', homeRoot: scenario.home }],
    retentionDays: 1,
    timeZone: 'UTC',
    now: B3_NOW,
    ...overrides,
  };
}

function packDirectory(fixture: B3Fixture, category: string, backupId: string): string {
  const categoryDirectory = path.join(fixture.backupRoot, category);
  const name = fs.readdirSync(categoryDirectory).find((entry) => entry.endsWith(`--${backupId}`));
  if (!name) throw new Error(`pack directory not found for ${backupId}`);
  return path.join(categoryDirectory, name);
}

interface B3PruneFsTrace {
  readonly renames: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly unlinks: readonly string[];
  readonly removedDirs: readonly string[];
  restore(): void;
}

function tracePrunePackFs(): B3PruneFsTrace {
  const fsp = fs.promises as unknown as {
    rename: typeof fs.promises.rename;
    unlink: typeof fs.promises.unlink;
    rmdir: typeof fs.promises.rmdir;
  };
  const originalRename = fsp.rename;
  const originalUnlink = fsp.unlink;
  const originalRmdir = fsp.rmdir;
  const originalRenameSync = fs.renameSync;
  const originalRenameCallback = fs.rename;
  const renames: Array<{ readonly from: string; readonly to: string }> = [];
  const unlinks: string[] = [];
  const removedDirs: string[] = [];
  const recordRename = (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]): void => {
    renames.push({ from: String(from), to: String(to) });
  };
  fsp.rename = (async (...args: Parameters<typeof fs.promises.rename>) => {
    recordRename(args[0], args[1]);
    return originalRename(...args);
  }) as typeof fs.promises.rename;
  fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
    recordRename(args[0], args[1]);
    return originalRenameSync(...args);
  }) as typeof fs.renameSync;
  fs.rename = ((...args: Parameters<typeof fs.rename>) => {
    recordRename(args[0], args[1]);
    return originalRenameCallback(...args);
  }) as typeof fs.rename;
  fsp.unlink = (async (...args: Parameters<typeof fs.promises.unlink>) => {
    unlinks.push(String(args[0]));
    return originalUnlink(...args);
  }) as typeof fs.promises.unlink;
  fsp.rmdir = (async (...args: Parameters<typeof fs.promises.rmdir>) => {
    removedDirs.push(String(args[0]));
    return originalRmdir(...args);
  }) as typeof fs.promises.rmdir;
  return {
    renames,
    unlinks,
    removedDirs,
    restore() {
      fsp.rename = originalRename;
      fsp.unlink = originalUnlink;
      fsp.rmdir = originalRmdir;
      fs.renameSync = originalRenameSync;
      fs.rename = originalRenameCallback;
    },
  };
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function assertDeletedAtOriginalPackPaths(
  trace: B3PruneFsTrace,
  backupRoot: string,
  originalDirectories: readonly string[],
): void {
  const candidateRenames = trace.renames.filter((entry) => (
    isPathInside(backupRoot, entry.from) || isPathInside(backupRoot, entry.to)
  ));
  assert.deepEqual(candidateRenames, [], 'prune must not rename candidate packs');
  for (const directory of originalDirectories) {
    assert.ok(trace.removedDirs.includes(directory), `expected rmdir at original pack ${directory}`);
    assert.ok(trace.unlinks.some((entry) => isPathInside(directory, entry)), `expected unlink inside ${directory}`);
  }
  for (const removed of trace.removedDirs) {
    if (!isPathInside(backupRoot, removed)) continue;
    assert.ok(
      originalDirectories.some((directory) => isPathInside(directory, removed)),
      `removed directory is outside original packs: ${removed}`,
    );
  }
  for (const unlinked of trace.unlinks) {
    if (!isPathInside(backupRoot, unlinked)) continue;
    assert.ok(
      originalDirectories.some((directory) => isPathInside(directory, unlinked)),
      `unlinked file is outside original packs: ${unlinked}`,
    );
  }
}

test('settings retention wrapper fixes 4 Monday weeks and protects marker and recent pre-change refs', () => {
  const settingsPolicy = createRetentionPolicyFromSettings({ retentionDays: 30, timeZone: 'Asia/Bangkok' });
  assert.equal(settingsPolicy.dailyKeepDays, 30);
  assert.equal(settingsPolicy.weeklyCheckpoints, 4);
  assert.equal(settingsPolicy.preChangeKeepDays, 7);
  assert.equal(settingsPolicy.weekStartsOn, 'monday');
  assert.equal(settingsPolicy.timeZone, 'Asia/Bangkok');

  const nowMs = Date.parse('2026-12-20T03:00:00.000Z');
  const absentAt = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
  const newerAt = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const absentRaw = {
    schemaVersion: 1,
    backupId: 'absent080',
    category: 'pre-change',
    createdAt: absentAt,
    reason: 'pre-change',
    source: { kind: 'local' },
    bytes: 0,
    files: [],
    missingOptional: ['bots/ghost.md'],
    exporterVersion: '1.0.0',
    consistency: 'partial',
    botId: 'bot_a',
    omissions: [],
  };
  const parsedAbsent = parseBackupManifest(absentRaw);
  if (!parsedAbsent.ok) assert.fail(parsedAbsent.reason);
  const absentDirectory = fs.mkdtempSync(path.join(fixtureRoot, 'absent-'));
  fs.mkdirSync(path.join(absentDirectory, 'payload'));
  const absentManifestBytes = Buffer.from(canonicalManifestJson(parsedAbsent.manifest), 'utf8');
  const absentDigest = sha256Hex(absentManifestBytes);
  fs.writeFileSync(path.join(absentDirectory, 'manifest.json'), absentManifestBytes);
  fs.writeFileSync(path.join(absentDirectory, 'manifest.sha256'), `${absentDigest}\n`, 'utf8');
  const absentLocalCopy = verifySnapshotDirectorySync(fixtureCapability, absentDirectory);
  const absentSnapshot: ObservedRetentionSnapshot = {
    category: 'pre-change', backupId: 'absent080', localCopy: absentLocalCopy, scope: 'bot-a',
  };
  const newer = observedWithManifest('pre-change', newerAt, 'present8', { botId: 'bot_a', extra: { scope: 'bot-a' } });
  const dailyNewer = [
    observedWithManifest('daily-bots', '2026-11-17T03:00:00.000Z', 'weekkeep1', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-11-24T03:00:00.000Z', 'weekkeep2', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-01T03:00:00.000Z', 'weekkeep3', { botId: 'bot_a' }),
    observedWithManifest('daily-bots', '2026-12-08T03:00:00.000Z', 'weekkeep4', { botId: 'bot_a' }),
  ];
  const dailyOld = observedWithManifest('daily-bots', '2026-01-01T03:00:00.000Z', 'oldday001', { botId: 'bot_a' });

  const initial = planRetentionFromSettings({
    retentionDays: 1, timeZone: 'UTC', now: new Date(nowMs).toISOString(),
    observed: [absentSnapshot, newer, ...dailyNewer, dailyOld], markerReferences: ['oldday001'],
  });
  if (!initial.ok) assert.fail(initial.reason);
  const oldDecision = decision(initial.plan, 'oldday001');
  assert.equal(oldDecision.action, 'preserve');
  assert.equal(oldDecision.reason, 'protected');
  assert.deepEqual(oldDecision.protectedBy, ['referenced']);
  const absentDecision = decision(initial.plan, 'absent080');
  assert.equal(absentDecision.action, 'preserve');
  assert.equal(absentDecision.reason, 'protected');
  assert.deepEqual(absentDecision.protectedBy, ['referenced']);
  assert.equal(absentDecision.partial, true);
  assert.equal(absentDecision.omissionCount, 0);

  const laterIso = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
  const later = planRetentionFromSettings({
    retentionDays: 1, timeZone: 'UTC', now: laterIso, observed: [absentSnapshot, newer],
  });
  if (!later.ok) assert.fail(later.reason);
  const eligible = decision(later.plan, 'absent080');
  assert.equal(eligible.action, 'auto-prune-candidate');
  assert.equal(eligible.protectedBy.includes('referenced'), false);

  const unknownMarker = planRetentionFromSettings({
    retentionDays: 1, timeZone: 'UTC', now: new Date(nowMs).toISOString(),
    observed: [...dailyNewer, dailyOld], markerReferenceUnknown: true,
  });
  if (!unknownMarker.ok) assert.fail(unknownMarker.reason);
  assert.equal(decision(unknownMarker.plan, 'oldday001').action, 'preserve');
  assert.deepEqual(decision(unknownMarker.plan, 'oldday001').protectedBy, ['referenced']);
});

test('prune deletes only verified auto-prune candidates under the job lock', async () => {
  const scenario = await createPruneScenario();
  try {
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => pruneRetention(pruneOptions(scenario, lease)));
    assert.equal(result.ok, true, result.reason ?? '');
    assert.equal(result.code, 'ok');
    assert.deepEqual(result.deleted.map((entry) => entry.backupId), ['oldpack001']);
    assert.equal(result.deleted[0]?.category, 'daily-bots');
    const oldCheck = await backup.verifyBackupSnapshot({
      capability: scenario.fixture.capability, category: 'daily-bots', backupId: 'oldpack001',
    });
    assert.equal(oldCheck.ok, false);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'newer0004')), true);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'newer0002')), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune deletes oldest first across daily-bots and pre-change categories', async () => {
  const scenario = await createPruneScenario();
  try {
    await createB3Pack(scenario.fixture, {
      home: scenario.home, botId: 'bot_a', category: 'pre-change',
      createdAt: '2026-09-15T03:00:00.000Z', backupId: 'oldprechg1',
    });
    for (const [index, day] of ['20', '21', '22', '23', '24', '25', '26'].entries()) {
      await createB3Pack(scenario.fixture, {
        home: scenario.home, botId: 'bot_a', category: 'pre-change',
        createdAt: `2026-11-${day}T03:00:00.000Z`, backupId: `newprechg${index + 1}`,
      });
    }
    const oldPreChangeDirectory = packDirectory(scenario.fixture, 'pre-change', 'oldprechg1');
    const oldDailyDirectory = packDirectory(scenario.fixture, 'daily-bots', 'oldpack001');
    const trace = tracePrunePackFs();
    try {
      const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => pruneRetention(pruneOptions(scenario, lease)));
      assert.equal(result.ok, true, result.reason ?? '');
      assert.equal(result.code, 'ok');
      assert.deepEqual(result.deleted, [
        { category: 'pre-change', backupId: 'oldprechg1', botId: 'bot_a' },
        { category: 'daily-bots', backupId: 'oldpack001', botId: 'bot_a' },
      ]);
      assert.equal(fs.existsSync(oldPreChangeDirectory), false);
      assert.equal(fs.existsSync(oldDailyDirectory), false);
      assertDeletedAtOriginalPackPaths(trace, scenario.fixture.backupRoot, [oldPreChangeDirectory, oldDailyDirectory]);
      assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'pre-change', 'newprechg7')), true);
      assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'newer0004')), true);
    } finally {
      trace.restore();
    }
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune never deletes a pack while kept files exist under its backup id', async () => {
  const scenario = await createPruneScenario();
  try {
    const keptDirectory = path.join(scenario.home, '.oabc-kept', 'oldpack001', 'f0');
    fs.mkdirSync(keptDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(keptDirectory, '1700000000000-00000000-0000-0000-0000-000000000001.part'),
      Buffer.from('hello\n'),
    );
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => pruneRetention(pruneOptions(scenario, lease)));
    assert.equal(result.ok, true);
    assert.deepEqual(result.deleted, []);
    assert.ok(result.skipped.some((entry) => entry.backupId === 'oldpack001' && entry.reason === 'kept-files'));
    const oldCheck = await backup.verifyBackupSnapshot({
      capability: scenario.fixture.capability, category: 'daily-bots', backupId: 'oldpack001',
    });
    assert.equal(oldCheck.ok, true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune never deletes a pack when its owner is absent from the bot inventory', async () => {
  const scenario = await createPruneScenario();
  try {
    const keptDirectory = path.join(scenario.home, '.oabc-kept', 'oldpack001', 'f0');
    fs.mkdirSync(keptDirectory, { recursive: true });
    const keptFile = path.join(keptDirectory, '1700000000000-00000000-0000-0000-0000-000000000001.part');
    fs.writeFileSync(keptFile, Buffer.from('hello\n'));
    const otherHome = createBotHome(scenario.fixture, 'bot_b', 'other\n');
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      pruneRetention(pruneOptions(scenario, lease, { bots: [{ botId: 'bot_b', homeRoot: otherHome }] }))
    ));
    assert.equal(result.ok, true);
    assert.deepEqual(result.deleted, []);
    assert.ok(result.skipped.some((entry) => entry.backupId === 'oldpack001' && entry.reason === 'owner-unknown'));
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack001')), true);
    assert.equal(fs.existsSync(keptFile), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune carries explicit referenced and in-use protection into the runtime plan', async () => {
  const scenario = await createPruneScenario();
  try {
    await createB3Pack(scenario.fixture, {
      home: scenario.home, botId: 'bot_a', category: 'daily-bots',
      createdAt: '2026-10-02T03:00:00.000Z', backupId: 'oldpack002',
    });
    const protection = [
      { category: 'daily-bots' as const, backupId: 'oldpack001', protection: ['referenced' as const] },
      { category: 'daily-bots' as const, backupId: 'oldpack002', protection: ['in-use' as const] },
    ];
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      pruneRetention(pruneOptions(scenario, lease, { protection }))
    ));
    assert.equal(result.ok, true, result.reason ?? '');
    assert.deepEqual(result.deleted, []);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack001')), true);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack002')), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune unions duplicate explicit protection entries for the same pack', async () => {
  const scenario = await createPruneScenario();
  try {
    await createB3Pack(scenario.fixture, {
      home: scenario.home, botId: 'bot_a', category: 'daily-bots',
      createdAt: '2026-10-02T03:00:00.000Z', backupId: 'oldpack002',
    });
    const protection = [
      { category: 'daily-bots' as const, backupId: 'oldpack001', protection: ['referenced' as const] },
      { category: 'daily-bots' as const, backupId: 'oldpack001', protection: [] },
      { category: 'daily-bots' as const, backupId: 'oldpack002', protection: [] },
      { category: 'daily-bots' as const, backupId: 'oldpack002', protection: ['in-use' as const] },
    ];
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      pruneRetention(pruneOptions(scenario, lease, { protection }))
    ));
    assert.equal(result.ok, true, result.reason ?? '');
    assert.deepEqual(result.deleted, []);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack001')), true);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack002')), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune skips a bot with any marker and preserves marker-referenced packs', async () => {
  const botMarker = await createPruneScenario();
  try {
    const written = await writeOabcMarker(botMarker.fixture.dataDir, 'bot_a', {
      backupId: 'newer0004', manifestSha256: botMarker.newerPacks[3]!.manifestSha256,
    });
    assert.equal(written.ok, true);
    const result = await withFixtureLock(botMarker.fixture.dataDir, (lease) => pruneRetention(pruneOptions(botMarker, lease)));
    assert.equal(result.ok, true);
    assert.deepEqual(result.deleted, []);
    assert.ok(result.skipped.some((entry) => entry.backupId === 'oldpack001' && entry.reason === 'marker'));
    assert.equal(fs.existsSync(packDirectory(botMarker.fixture, 'daily-bots', 'oldpack001')), true);
  } finally {
    await cleanupSuiteTempDir(botMarker.fixture.root);
  }

  const refMarker = await createPruneScenario();
  try {
    const written = await writeOabcMarker(refMarker.fixture.dataDir, 'bot_b', {
      backupId: 'oldpack001', manifestSha256: refMarker.oldPack.manifestSha256,
    });
    assert.equal(written.ok, true);
    const result = await withFixtureLock(refMarker.fixture.dataDir, (lease) => pruneRetention(pruneOptions(refMarker, lease)));
    assert.equal(result.ok, true);
    assert.deepEqual(result.deleted, []);
    assert.equal(fs.existsSync(packDirectory(refMarker.fixture, 'daily-bots', 'oldpack001')), true);
  } finally {
    await cleanupSuiteTempDir(refMarker.fixture.root);
  }
});

test('prune and cleaner stop without deleting when a marker reference is unknown', async () => {
  const scenario = await createPruneScenario();
  try {
    const interrupted = path.join(scenario.fixture.dataDir, 'oabc-write', 'interrupted');
    fs.mkdirSync(interrupted, { recursive: true });
    fs.writeFileSync(path.join(interrupted, 'bot_a.json'), '{broken', 'utf8');
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => pruneRetention(pruneOptions(scenario, lease)));
    assert.equal(result.ok, true);
    assert.deepEqual(result.deleted, []);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack001')), true);
    const cleaned = await withFixtureLock(scenario.fixture.dataDir, (lease) => cleanKeptVersions({
      dataDir: scenario.fixture.dataDir,
      capability: scenario.fixture.capability,
      operationLock: lease,
      bots: [{ botId: 'bot_a', homeRoot: scenario.home }],
      now: B3_NOW,
    }));
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.skippedMarker, true);
    assert.deepEqual(cleaned.entries, []);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune deletes nothing when oabc-write is linked or disk space is unavailable', async () => {
  const linked = await createPruneScenario();
  try {
    const target = path.join(linked.fixture.root, 'linked-write');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(linked.fixture.dataDir, 'oabc-write'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await withFixtureLock(linked.fixture.dataDir, (lease) => pruneRetention(pruneOptions(linked, lease)));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'write-dir-unavailable');
    assert.deepEqual(result.deleted, []);
    assert.equal(fs.existsSync(packDirectory(linked.fixture, 'daily-bots', 'oldpack001')), true);
  } finally {
    await cleanupSuiteTempDir(linked.fixture.root);
  }

  const full = await createPruneScenario();
  try {
    const fsp = fs.promises as unknown as { statfs: typeof fs.promises.statfs };
    const originalStatfs = fsp.statfs;
    fsp.statfs = (async () => ({ bavail: 0, bfree: 0, bsize: 4096 })) as unknown as typeof fs.promises.statfs;
    try {
      const result = await withFixtureLock(full.fixture.dataDir, (lease) => pruneRetention(pruneOptions(full, lease)));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'full-disk');
      assert.deepEqual(result.deleted, []);
      assert.equal(fs.existsSync(packDirectory(full.fixture, 'daily-bots', 'oldpack001')), true);
    } finally {
      fsp.statfs = originalStatfs;
    }
  } finally {
    await cleanupSuiteTempDir(full.fixture.root);
  }
});

test('prune stops with no delete on discovery or pre-delete reverify failure', async () => {
  const corrupt = await createPruneScenario();
  try {
    fs.writeFileSync(path.join(packDirectory(corrupt.fixture, 'daily-bots', 'oldpack001'), 'manifest.json'), '{broken', 'utf8');
    const result = await withFixtureLock(corrupt.fixture.dataDir, (lease) => pruneRetention(pruneOptions(corrupt, lease)));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'verification-failed');
    assert.deepEqual(result.deleted, []);
    assert.equal(fs.existsSync(packDirectory(corrupt.fixture, 'daily-bots', 'newer0004')), true);
  } finally {
    await cleanupSuiteTempDir(corrupt.fixture.root);
  }

  const reverify = await createPruneScenario();
  try {
    const backupRecord = backup as unknown as {
      reverifyLocalCopyUnderLock: typeof backup.reverifyLocalCopyUnderLock;
    };
    const original = backupRecord.reverifyLocalCopyUnderLock;
    let calls = 0;
    backupRecord.reverifyLocalCopyUnderLock = async (...args) => {
      calls += 1;
      if (calls === 2) {
        return { ok: false, code: 'VERIFY_FAILED', reason: 'injected', message: 'injected' };
      }
      return original(...args);
    };
    try {
      const result = await withFixtureLock(reverify.fixture.dataDir, (lease) => pruneRetention(pruneOptions(reverify, lease)));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'verification-failed');
      assert.deepEqual(result.deleted, []);
      assert.equal(fs.existsSync(packDirectory(reverify.fixture, 'daily-bots', 'oldpack001')), true);
      assert.ok(calls >= 2);
    } finally {
      backupRecord.reverifyLocalCopyUnderLock = original;
    }
  } finally {
    await cleanupSuiteTempDir(reverify.fixture.root);
  }
});

test('prune deletes nothing when a later candidate fails final reverification', async () => {
  const scenario = await createPruneScenario();
  try {
    await createB3Pack(scenario.fixture, {
      home: scenario.home, botId: 'bot_a', category: 'daily-bots',
      createdAt: '2026-10-02T03:00:00.000Z', backupId: 'oldpack002',
    });
    const backupRecord = backup as unknown as {
      reverifyLocalCopyUnderLock: typeof backup.reverifyLocalCopyUnderLock;
    };
    const original = backupRecord.reverifyLocalCopyUnderLock;
    let laterCalls = 0;
    backupRecord.reverifyLocalCopyUnderLock = async (...args) => {
      if (args[0].localCopy.manifest.backupId === 'oldpack002') {
        laterCalls += 1;
        if (laterCalls === 2) {
          return { ok: false, code: 'VERIFY_FAILED', reason: 'injected', message: 'injected' };
        }
      }
      return original(...args);
    };
    try {
      const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => pruneRetention(pruneOptions(scenario, lease)));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'verification-failed');
      assert.deepEqual(result.deleted, []);
      assert.equal(result.failed?.backupId, 'oldpack002');
      assert.equal(laterCalls, 2);
      assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack001')), true);
      assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'daily-bots', 'oldpack002')), true);
    } finally {
      backupRecord.reverifyLocalCopyUnderLock = original;
    }
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('prune reverifies each pack against its sealed manifest immediately before its own delete', async () => {
  const scenario = await createPruneScenario();
  try {
    await createB3Pack(scenario.fixture, {
      home: scenario.home, botId: 'bot_a', category: 'daily-bots',
      createdAt: '2026-10-02T03:00:00.000Z', backupId: 'oldpack002',
    });
    await createB3Pack(scenario.fixture, {
      home: scenario.home, botId: 'bot_a', category: 'daily-bots',
      createdAt: '2026-10-03T03:00:00.000Z', backupId: 'oldpack003',
    });
    const categoryDirectory = path.join(scenario.fixture.backupRoot, 'daily-bots');
    const oldPack001Directory = packDirectory(scenario.fixture, 'daily-bots', 'oldpack001');
    const oldPack002Directory = packDirectory(scenario.fixture, 'daily-bots', 'oldpack002');
    const oldPack003Directory = packDirectory(scenario.fixture, 'daily-bots', 'oldpack003');
    const initialDirectoryNames = fs.readdirSync(categoryDirectory).sort();
    const initialRootNames = fs.readdirSync(scenario.fixture.backupRoot).sort();
    const trace = tracePrunePackFs();
    const backupRecord = backup as unknown as {
      reverifyLocalCopyUnderLock: typeof backup.reverifyLocalCopyUnderLock;
    };
    const original = backupRecord.reverifyLocalCopyUnderLock;
    const callCounts = new Map<string, number>();
    let packOneAbsentAtPackTwoFinal: boolean | null = null;
    let leaseOwnedAtPackTwoFinal: boolean | null = null;
    let packThreeFinalCalls = 0;
    const recordCall = (id: string): number => {
      const count = (callCounts.get(id) ?? 0) + 1;
      callCounts.set(id, count);
      return count;
    };
    backupRecord.reverifyLocalCopyUnderLock = async (...args) => {
      const id = args[0].localCopy.manifest.backupId;
      const count = recordCall(id);
      if (id === 'oldpack002' && count === 3) {
        packOneAbsentAtPackTwoFinal = !fs.existsSync(oldPack001Directory);
        leaseOwnedAtPackTwoFinal = await args[0].operationLock.assertOwned();
      }
      if (id === 'oldpack003' && count === 3) packThreeFinalCalls += 1;
      const checked = await original(...args);
      if (id === 'oldpack001' && count === 3) {
        fs.writeFileSync(path.join(oldPack002Directory, 'manifest.json'), '{broken', 'utf8');
      }
      return checked;
    };
    try {
      const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
        pruneRetention(pruneOptions(scenario, lease))
      ));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'verification-failed');
      assert.equal(result.reason, 'hash-mismatch');
      assert.deepEqual(result.deleted, [{ category: 'daily-bots', backupId: 'oldpack001', botId: 'bot_a' }]);
      assert.deepEqual(result.failed, { category: 'daily-bots', backupId: 'oldpack002', reason: 'hash-mismatch' });
      assert.deepEqual(result.skipped, []);
      assert.equal(callCounts.get('oldpack001'), 3);
      assert.equal(callCounts.get('oldpack002'), 3);
      assert.equal(callCounts.get('oldpack003'), 2);
      assert.equal(packThreeFinalCalls, 0);
      assert.equal(packOneAbsentAtPackTwoFinal, true);
      assert.equal(leaseOwnedAtPackTwoFinal, true);
      assert.equal(fs.existsSync(oldPack001Directory), false);
      assert.equal(fs.existsSync(oldPack002Directory), true);
      assert.equal(fs.existsSync(oldPack003Directory), true);
      assertDeletedAtOriginalPackPaths(trace, scenario.fixture.backupRoot, [oldPack001Directory]);
      assert.deepEqual(fs.readdirSync(scenario.fixture.backupRoot).sort(), initialRootNames);
      assert.deepEqual(
        fs.readdirSync(categoryDirectory).sort(),
        initialDirectoryNames.filter((name) => name !== path.basename(oldPack001Directory)),
      );
      for (const newerPack of scenario.newerPacks) {
        const verified = await backup.verifyBackupSnapshot({
          capability: scenario.fixture.capability, category: 'daily-bots', backupId: newerPack.manifest.backupId,
        });
        assert.equal(verified.ok, true, newerPack.manifest.backupId);
      }
      const verifiedThird = await backup.verifyBackupSnapshot({
        capability: scenario.fixture.capability, category: 'daily-bots', backupId: 'oldpack003',
      });
      assert.equal(verifiedThird.ok, true);
    } finally {
      backupRecord.reverifyLocalCopyUnderLock = original;
      trace.restore();
    }
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

// ---------------------------------------------------------------------------
// B2 (b3): seven-day kept-version cleaner
// ---------------------------------------------------------------------------

const B3_DAY_MS = 24 * 60 * 60 * 1000;
const B3_NOW_MS = Date.parse(B3_NOW);
const B3_AGED_TIME = B3_NOW_MS - 11 * B3_DAY_MS;

interface B3CleanerScenario {
  readonly fixture: B3Fixture;
  readonly home: string;
  readonly pack: B3Pack;
  readonly fileIndex: number;
}

async function createCleanerScenario(options: { backupId?: string; touched?: boolean } = {}): Promise<B3CleanerScenario> {
  const fixture = await createB3Fixture();
  const home = createBotHome(fixture, 'bot_a', 'hello\n');
  const backupId = options.backupId ?? 'checkpt001';
  let pack: B3Pack;
  if (options.touched === true) {
    const created = await backup.createBotTouchedPack({
      capability: fixture.capability,
      homeRoot: home,
      botId: 'bot_a',
      category: 'pre-change',
      reason: 'pre-change',
      createdAt: '2026-12-01T03:00:00.000Z',
      backupId,
      sourceKind: 'local',
      files: ['notes.md'],
      missingOptional: ['ghost.md'],
    });
    if (!created.ok) assert.fail(JSON.stringify(created));
    pack = created;
  } else {
    pack = await createB3Pack(fixture, {
      home, botId: 'bot_a', category: 'pre-change', createdAt: '2026-12-01T03:00:00.000Z', backupId,
    });
  }
  const fileIndex = pack.manifest.files.findIndex((entry) => entry.path === 'notes.md');
  return { fixture, home, pack, fileIndex };
}

function cleanerOptions(
  scenario: B3CleanerScenario,
  lease: LockLease,
  overrides: Partial<Parameters<typeof cleanKeptVersions>[0]> = {},
): Parameters<typeof cleanKeptVersions>[0] {
  return {
    dataDir: scenario.fixture.dataDir,
    capability: scenario.fixture.capability,
    operationLock: lease,
    bots: [{ botId: 'bot_a', homeRoot: scenario.home }],
    now: B3_NOW,
    ...overrides,
  };
}

function addKeptVersion(
  home: string,
  checkpoint: string,
  key: string,
  content: string,
  nameTimeMs = B3_AGED_TIME,
  mtimeMs = nameTimeMs,
): { readonly relativePath: string; readonly absolutePath: string } {
  const timeString = String(nameTimeMs).padStart(13, '0');
  const relativePath = `.oabc-kept/${checkpoint}/${key}/${timeString}-00000000-0000-0000-0000-000000000001.part`;
  const absolutePath = path.join(home, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
  fs.writeFileSync(absolutePath, content, 'utf8');
  fs.utimesSync(absolutePath, new Date(mtimeMs), new Date(mtimeMs));
  return { relativePath, absolutePath };
}

test('cleaner deletes an aged kept version with identical verified pack bytes', async () => {
  const scenario = await createCleanerScenario();
  try {
    const kept = addKeptVersion(scenario.home, 'checkpt001', `f${scenario.fileIndex}`, 'hello\n');
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(scenario, lease))
    ));
    assert.equal(result.ok, true, result.reason ?? '');
    assert.equal(result.code, 'ok');
    assert.equal(result.deletedCount, 1);
    assert.equal(result.keptCount, 0);
    assert.equal(result.skippedMarker, false);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0]?.botId, 'bot_a');
    assert.equal(result.entries[0]?.keptPath, kept.relativePath);
    assert.equal(result.entries[0]?.originalPath, 'notes.md');
    assert.equal(result.entries[0]?.reason, 'cleaner-deleted');
    assert.equal(fs.existsSync(kept.absolutePath), false);
    assert.equal(fs.existsSync(packDirectory(scenario.fixture, 'pre-change', 'checkpt001')), true);
    assert.ok(OABC_CLEANER_KEEP_TEXT.length > 0);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('cleaner requires both the name timestamp and mtime to be at least seven days old', async () => {
  const scenario = await createCleanerScenario();
  try {
    const youngName = addKeptVersion(scenario.home, 'checkpt001', `f${scenario.fileIndex}`, 'hello\n',
      B3_NOW_MS - 6 * B3_DAY_MS, B3_AGED_TIME);
    const youngMtime = addKeptVersion(scenario.home, 'checkpt001', `f${scenario.fileIndex}`, 'hello\n',
      B3_AGED_TIME, B3_NOW_MS - 6 * B3_DAY_MS);
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(scenario, lease))
    ));
    assert.equal(result.ok, true);
    assert.deepEqual(result.entries, []);
    assert.equal(result.deletedCount, 0);
    assert.equal(fs.existsSync(youngName.absolutePath), true);
    assert.equal(fs.existsSync(youngMtime.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('cleaner keeps aged files on any byte difference with the verified pack', async () => {
  const scenario = await createCleanerScenario();
  try {
    const kept = addKeptVersion(scenario.home, 'checkpt001', `f${scenario.fileIndex}`, 'HELLO\n');
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(scenario, lease))
    ));
    assert.equal(result.ok, true);
    assert.equal(result.deletedCount, 0);
    assert.equal(result.keptCount, 1);
    assert.equal(result.entries[0]?.keptPath, kept.relativePath);
    assert.equal(result.entries[0]?.originalPath, 'notes.md');
    assert.equal(result.entries[0]?.reason, 'cleaner-keep');
    assert.equal(OABC_CLEANER_KEEP_TEXT, 'อาจเป็นฉบับเดียวที่มีการแก้ล่าสุด');
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('cleaner skips marker-referenced bots/checkpoints and reports text and unknown names', async () => {
  const botMarker = await createCleanerScenario();
  try {
    const kept = addKeptVersion(botMarker.home, 'checkpt001', `f${botMarker.fileIndex}`, 'hello\n');
    const written = await writeOabcMarker(botMarker.fixture.dataDir, 'bot_a', {
      backupId: 'checkpt001', manifestSha256: botMarker.pack.manifestSha256,
    });
    assert.equal(written.ok, true);
    const result = await withFixtureLock(botMarker.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(botMarker, lease))
    ));
    assert.equal(result.ok, true);
    assert.deepEqual(result.entries, []);
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(botMarker.fixture.root);
  }

  const checkpointMarker = await createCleanerScenario();
  try {
    const kept = addKeptVersion(checkpointMarker.home, 'checkpt001', `f${checkpointMarker.fileIndex}`, 'hello\n');
    const written = await writeOabcMarker(checkpointMarker.fixture.dataDir, 'bot_b', {
      backupId: 'checkpt001', manifestSha256: checkpointMarker.pack.manifestSha256,
    });
    assert.equal(written.ok, true);
    const result = await withFixtureLock(checkpointMarker.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(checkpointMarker, lease))
    ));
    assert.equal(result.ok, true);
    assert.deepEqual(result.entries, []);
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(checkpointMarker.fixture.root);
  }

  const missingPack = await createCleanerScenario();
  try {
    const kept = addKeptVersion(missingPack.home, 'missingpk1', 'f0', 'hello\n');
    const result = await withFixtureLock(missingPack.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(missingPack, lease))
    ));
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0]?.keptPath, kept.relativePath);
    assert.equal(result.entries[0]?.originalPath, null);
    assert.equal(result.entries[0]?.reason, 'cleaner-keep');
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(missingPack.fixture.root);
  }

  const unreadablePack = await createCleanerScenario();
  try {
    const kept = addKeptVersion(unreadablePack.home, 'checkpt001', `f${unreadablePack.fileIndex}`, 'hello\n');
    fs.writeFileSync(path.join(packDirectory(unreadablePack.fixture, 'pre-change', 'checkpt001'), 'manifest.json'), '{broken', 'utf8');
    const result = await withFixtureLock(unreadablePack.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(unreadablePack, lease))
    ));
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0]?.originalPath, null);
    assert.equal(result.entries[0]?.reason, 'cleaner-keep');
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(unreadablePack.fixture.root);
  }
});

test('cleaner decodes manifest indexes and keeps out-of-range and absent-only slots', async () => {
  const scenario = await createCleanerScenario({ touched: true });
  try {
    const absent = addKeptVersion(scenario.home, 'checkpt001', 'm0', 'new bytes\n');
    const outOfRange = addKeptVersion(scenario.home, 'checkpt001', 'f99', 'hello\n');
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(scenario, lease))
    ));
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 2);
    const absentEntry = result.entries.find((entry) => entry.keptPath === absent.relativePath);
    assert.equal(absentEntry?.originalPath, 'ghost.md');
    assert.equal(absentEntry?.reason, 'cleaner-keep');
    const outOfRangeEntry = result.entries.find((entry) => entry.keptPath === outOfRange.relativePath);
    assert.equal(outOfRangeEntry?.originalPath, null);
    assert.equal(outOfRangeEntry?.reason, 'cleaner-keep');
    assert.equal(fs.existsSync(absent.absolutePath), true);
    assert.equal(fs.existsSync(outOfRange.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('cleaner keeps wrong-bot or unowned packs and never guesses the original name', async () => {
  const scenario = await createCleanerScenario();
  try {
    const wrongBotHome = createBotHome(scenario.fixture, 'bot_b', 'other\n');
    const kept = addKeptVersion(wrongBotHome, 'checkpt001', `f${scenario.fileIndex}`, 'hello\n');
    const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(scenario, lease, { bots: [{ botId: 'bot_b', homeRoot: wrongBotHome }] }))
    ));
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0]?.botId, 'bot_b');
    assert.equal(result.entries[0]?.keptPath, kept.relativePath);
    assert.equal(result.entries[0]?.originalPath, null);
    assert.equal(result.entries[0]?.reason, 'cleaner-keep');
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('cleaner keeps hard-linked files and untrusted kept-directory links', async () => {
  const hardlink = await createCleanerScenario();
  try {
    const kept = addKeptVersion(hardlink.home, 'checkpt001', `f${hardlink.fileIndex}`, 'hello\n');
    fs.linkSync(kept.absolutePath, path.join(hardlink.home, 'linked-copy.bin'));
    const result = await withFixtureLock(hardlink.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(hardlink, lease))
    ));
    assert.equal(result.ok, true);
    assert.equal(result.entries.length, 1);
    assert.equal(result.entries[0]?.originalPath, 'notes.md');
    assert.equal(result.entries[0]?.reason, 'cleaner-keep');
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(hardlink.fixture.root);
  }

  const junction = await createCleanerScenario();
  try {
    const outside = path.join(junction.fixture.root, 'outside-kept');
    const kept = addKeptVersion(outside, 'checkpt001', `f${junction.fileIndex}`, 'hello\n');
    fs.symlinkSync(outside, path.join(junction.home, '.oabc-kept'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await withFixtureLock(junction.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(junction, lease))
    ));
    assert.equal(result.ok, true);
    assert.deepEqual(result.entries, []);
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(junction.fixture.root);
  }
});

test('cleaner keeps a file when identity/mtime changes during read or unlink fails', async () => {
  const changed = await createCleanerScenario();
  try {
    const kept = addKeptVersion(changed.home, 'checkpt001', `f${changed.fileIndex}`, 'hello\n');
    const fsp = fs.promises as unknown as { readFile: typeof fs.promises.readFile };
    const originalReadFile = fsp.readFile;
    fsp.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
      const buffer = await originalReadFile(...args);
      if (String(args[0]) === kept.absolutePath) {
        const changedTime = new Date(B3_AGED_TIME + 60_000);
        fs.utimesSync(kept.absolutePath, changedTime, changedTime);
      }
      return buffer;
    }) as typeof fs.promises.readFile;
    try {
      const result = await withFixtureLock(changed.fixture.dataDir, (lease) => (
        cleanKeptVersions(cleanerOptions(changed, lease))
      ));
      assert.equal(result.ok, true);
      assert.equal(result.entries.length, 1);
      assert.equal(result.entries[0]?.originalPath, 'notes.md');
      assert.equal(result.entries[0]?.reason, 'cleaner-keep');
      assert.equal(fs.existsSync(kept.absolutePath), true);
    } finally {
      fsp.readFile = originalReadFile;
    }
  } finally {
    await cleanupSuiteTempDir(changed.fixture.root);
  }

  const unlinkFailed = await createCleanerScenario();
  try {
    const kept = addKeptVersion(unlinkFailed.home, 'checkpt001', `f${unlinkFailed.fileIndex}`, 'hello\n');
    const fsp = fs.promises as unknown as { unlink: typeof fs.promises.unlink };
    const originalUnlink = fsp.unlink;
    fsp.unlink = (async () => {
      const error = new Error('injected unlink failure') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }) as typeof fs.promises.unlink;
    try {
      const result = await withFixtureLock(unlinkFailed.fixture.dataDir, (lease) => (
        cleanKeptVersions(cleanerOptions(unlinkFailed, lease))
      ));
      assert.equal(result.ok, true);
      assert.equal(result.entries.length, 1);
      assert.equal(result.entries[0]?.originalPath, 'notes.md');
      assert.equal(result.entries[0]?.reason, 'cleaner-keep');
      assert.equal(fs.existsSync(kept.absolutePath), true);
    } finally {
      fsp.unlink = originalUnlink;
    }
  } finally {
    await cleanupSuiteTempDir(unlinkFailed.fixture.root);
  }
});

test('cleaner keeps a file changed after the final recheck and before the guarded comparison', async () => {
  const scenario = await createCleanerScenario();
  try {
    const kept = addKeptVersion(scenario.home, 'checkpt001', `f${scenario.fileIndex}`, 'hello\n');
    const fsp = fs.promises as unknown as {
      lstat: typeof fs.promises.lstat;
      unlink: typeof fs.promises.unlink;
    };
    const originalLstat = fsp.lstat;
    const originalUnlink = fsp.unlink;
    let keptStats = 0;
    let unlinkCalls = 0;
    fsp.lstat = (async (...args: Parameters<typeof fs.promises.lstat>) => {
      if (String(args[0]) === kept.absolutePath) {
        keptStats += 1;
        if (keptStats === 4) {
          const changedTime = new Date(B3_AGED_TIME + 120_000);
          fs.utimesSync(kept.absolutePath, changedTime, changedTime);
        }
      }
      return originalLstat(...args);
    }) as typeof fs.promises.lstat;
    fsp.unlink = (async (...args: Parameters<typeof fs.promises.unlink>) => {
      if (String(args[0]) === kept.absolutePath) unlinkCalls += 1;
      return originalUnlink(...args);
    }) as typeof fs.promises.unlink;
    try {
      const result = await withFixtureLock(scenario.fixture.dataDir, (lease) => (
        cleanKeptVersions(cleanerOptions(scenario, lease))
      ));
      assert.equal(result.ok, true);
      assert.equal(result.deletedCount, 0);
      assert.equal(unlinkCalls, 0);
      assert.equal(result.entries.length, 1);
      assert.equal(result.entries[0]?.keptPath, kept.relativePath);
      assert.equal(result.entries[0]?.originalPath, 'notes.md');
      assert.equal(result.entries[0]?.reason, 'cleaner-keep');
      assert.equal(keptStats, 4);
      assert.equal(fs.existsSync(kept.absolutePath), true);
    } finally {
      fsp.lstat = originalLstat;
      fsp.unlink = originalUnlink;
    }
  } finally {
    await cleanupSuiteTempDir(scenario.fixture.root);
  }
});

test('cleaner deletes nothing on full disk, linked oabc-write, busy lock or invalid clock', async () => {
  const full = await createCleanerScenario();
  try {
    const kept = addKeptVersion(full.home, 'checkpt001', `f${full.fileIndex}`, 'hello\n');
    const fsp = fs.promises as unknown as { statfs: typeof fs.promises.statfs };
    const originalStatfs = fsp.statfs;
    fsp.statfs = (async () => ({ bavail: 0, bfree: 0, bsize: 4096 })) as unknown as typeof fs.promises.statfs;
    try {
      const result = await withFixtureLock(full.fixture.dataDir, (lease) => (
        cleanKeptVersions(cleanerOptions(full, lease))
      ));
      assert.equal(result.ok, false);
      assert.equal(result.code, 'full-disk');
      assert.deepEqual(result.entries, []);
      assert.equal(fs.existsSync(kept.absolutePath), true);
    } finally {
      fsp.statfs = originalStatfs;
    }
  } finally {
    await cleanupSuiteTempDir(full.fixture.root);
  }

  const linked = await createCleanerScenario();
  try {
    const kept = addKeptVersion(linked.home, 'checkpt001', `f${linked.fileIndex}`, 'hello\n');
    const target = path.join(linked.fixture.root, 'linked-write');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(linked.fixture.dataDir, 'oabc-write'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await withFixtureLock(linked.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(linked, lease))
    ));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'write-dir-unavailable');
    assert.deepEqual(result.entries, []);
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(linked.fixture.root);
  }

  const busy = await createCleanerScenario();
  try {
    const kept = addKeptVersion(busy.home, 'checkpt001', `f${busy.fileIndex}`, 'hello\n');
    const result = await withFixtureLock(busy.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(busy, { ...lease, assertOwned: async () => false }))
    ));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'busy');
    assert.deepEqual(result.entries, []);
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(busy.fixture.root);
  }

  const invalidNow = await createCleanerScenario();
  try {
    const kept = addKeptVersion(invalidNow.home, 'checkpt001', `f${invalidNow.fileIndex}`, 'hello\n');
    const result = await withFixtureLock(invalidNow.fixture.dataDir, (lease) => (
      cleanKeptVersions(cleanerOptions(invalidNow, lease, { now: 'not-a-date' }))
    ));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid-input');
    assert.equal(fs.existsSync(kept.absolutePath), true);
  } finally {
    await cleanupSuiteTempDir(invalidNow.fixture.root);
  }
});

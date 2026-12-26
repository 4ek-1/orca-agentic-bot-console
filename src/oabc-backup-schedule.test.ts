import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CliRunner } from './adapters/orca-cli';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';
import { Store } from './store';
import type { Settings } from './types';
import { validateBackupFolder, type BackupProtectedRoots } from './oabc-backup-folder';
import { BACKUP_OMISSION_REASONS, createBotBackupPack, type BackupRootCapability } from './oabc-backup';
import {
  getBackupStatus, registerBackupDeliveryAdapter, type BackupNotification,
} from './oabc-backup-notify';
import {
  OABC_BACKUP_UI_REASONS, OabcBackupScheduler, computeLatestBackupDueSlot,
  getOabcBackupScheduleStatus, runOabcBackupJob, type OabcBackupRunResult,
} from './oabc-backup-schedule';
import { createServerV2, startServerV2WithOwnership } from './server-v2';
import { writeOabcMarker } from './oabc-bot-write';
import { acquireProcessLock, type LockLease } from './oabc-locks';
import {
  OABC_B2_JOB_LOCK_NAME, OABC_BUSY_TEXT, resolveOabcJobLockRoot, withOabcJobLock,
} from './oabc-write';
import { createFeatureFlags, setOabcFeatureFlags } from './oabc-feature-flags';
import {
  handleOabcBackupRetry, handleOabcBackupStatus, sendJson, readJsonBody, isJsonContentType,
  UnsupportedMediaTypeError,
} from './routes';
import type { ApiRouteContext } from './routes';
import type { OabcWriteRuntime } from './oabc-write-routes';
import { mintOabcOwnerReauthGrant } from './oabc-write-routes';

const PASSWORD = 'Schedule-Test-Password-9931';
const BOT_ID = 'bot_fixture';
const BOT_NAME = 'FixtureBot';
const APP_ROOT = path.resolve(__dirname, '..');
const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial', 'Dropbox', 'GoogleDrive',
] as const;

function localMs(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

function localKey(year: number, month: number, day: number): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

function baseBackup(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [],
    ...overrides,
  };
}

beforeEach(() => {
  setOabcFeatureFlags({ schedulerBackup: true });
});

afterEach(() => {
  setOabcFeatureFlags({});
});

test('latest due slot: daily custom time and weekly Monday slots in local time', () => {
  const daily = { time: '03:00', cadence: 'daily' as const };
  const before = computeLatestBackupDueSlot(daily, localMs(2026, 12, 21, 2, 59));
  assert.equal(before?.dueKey, localKey(2026, 12, 20));
  assert.equal(before?.slotMs, localMs(2026, 12, 20, 3, 0));
  const at = computeLatestBackupDueSlot(daily, localMs(2026, 12, 21, 3, 0));
  assert.equal(at?.dueKey, localKey(2026, 12, 21));
  const late = computeLatestBackupDueSlot({ time: '23:59', cadence: 'daily' }, localMs(2026, 12, 22, 0, 1));
  assert.equal(late?.dueKey, localKey(2026, 12, 21));

  const weekly = { time: '04:30', cadence: 'weekly' as const };
  // 2026-12-21 is a Monday.
  assert.equal(computeLatestBackupDueSlot(weekly, localMs(2026, 12, 21, 4, 29))?.dueKey, localKey(2026, 12, 14));
  assert.equal(computeLatestBackupDueSlot(weekly, localMs(2026, 12, 21, 4, 30))?.dueKey, localKey(2026, 12, 21));
  assert.equal(computeLatestBackupDueSlot(weekly, localMs(2026, 12, 23, 12, 0))?.dueKey, localKey(2026, 12, 21));
  assert.equal(computeLatestBackupDueSlot(weekly, localMs(2026, 12, 28, 4, 29))?.dueKey, localKey(2026, 12, 21));
  assert.equal(computeLatestBackupDueSlot(weekly, localMs(2026, 12, 28, 4, 30))?.dueKey, localKey(2026, 12, 28));
  assert.equal(computeLatestBackupDueSlot({ time: '24:00', cadence: 'daily' }, localMs(2026, 12, 21, 3, 0)), null);
});

interface FakeSchedulerEnv {
  readonly base: string;
  readonly store: Pick<Store, 'root' | 'getSettings'>;
  dispose(): Promise<void>;
}

async function fakeSchedulerEnv(backup: Record<string, unknown>): Promise<FakeSchedulerEnv> {
  const base = await createSuiteTempDir('oabc-schedule-fake-');
  const full = { ...backup, folder: path.join(base, 'storage', 'backup') };
  const store = {
    root: base,
    getSettings: async () => ({ backup: full } as unknown as Settings),
  } as unknown as Pick<Store, 'root' | 'getSettings'>;
  return { base, store, dispose: () => cleanupSuiteTempDir(base) };
}

function fakeResult(dueKey: string, code: 'ok' | 'failed' | 'incomplete', botOutcome: 'ok' | 'failed' | 'incomplete'): OabcBackupRunResult {
  return {
    ok: code === 'ok',
    code,
    dueKey,
    at: new Date().toISOString(),
    reason: null,
    bots: [{
      botId: 'bot_a', dueKey, outcome: botOutcome,
      code: botOutcome === 'ok' ? 'backup-ok' : botOutcome === 'failed' ? 'pack-failed' : 'pack-partial',
      reason: null, omissions: [], omissionsTruncated: false, at: new Date().toISOString(),
    }],
    retention: null,
  };
}

test('scheduler catches up only the latest slot and marks the slot done', async () => {
  const env = await fakeSchedulerEnv(baseBackup());
  try {
    let nowMs = localMs(2026, 12, 21, 3, 0);
    const runs: string[] = [];
    const scheduler = new OabcBackupScheduler({
      store: env.store, now: () => nowMs, intervalMs: 60_000, checkFolder: async () => true,
      runJob: async ({ dueKey }) => {
        runs.push(dueKey);
        return fakeResult(dueKey, 'ok', 'ok');
      },
    });
    const first = await scheduler.tick();
    assert.equal(first.ran, true);
    assert.equal(first.dueKey, localKey(2026, 12, 21));
    assert.deepEqual(runs, [localKey(2026, 12, 21)]);
    assert.equal((await scheduler.tick()).ran, false);
    nowMs = localMs(2026, 12, 21, 23, 0);
    assert.equal((await scheduler.tick()).ran, false);
    nowMs = localMs(2026, 12, 24, 2, 0);
    const jump = await scheduler.tick();
    assert.equal(jump.ran, true);
    assert.equal(jump.dueKey, localKey(2026, 12, 23));
    assert.deepEqual(runs, [localKey(2026, 12, 21), localKey(2026, 12, 23)]);
    nowMs = localMs(2026, 12, 24, 3, 0);
    assert.equal((await scheduler.tick()).dueKey, localKey(2026, 12, 24));
    assert.deepEqual(runs, [localKey(2026, 12, 21), localKey(2026, 12, 23), localKey(2026, 12, 24)]);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.state, 'idle');
    assert.equal(status.lastOutcome?.dueKey, localKey(2026, 12, 24));
    assert.equal(status.bots[0]?.lastCompleteDay, localKey(2026, 12, 24));
  } finally {
    await env.dispose();
  }
});

test('scheduler weekly Monday slot, disabled state, folder-required and restart catch-up', async () => {
  const env = await fakeSchedulerEnv(baseBackup({ cadence: 'weekly', time: '04:30' }));
  try {
    let nowMs = localMs(2026, 12, 21, 4, 30);
    const runs: string[] = [];
    const make = (folderOk = true): OabcBackupScheduler => new OabcBackupScheduler({
      store: env.store, now: () => nowMs, intervalMs: 60_000,
      checkFolder: async () => folderOk,
      runJob: async ({ dueKey }) => {
        runs.push(dueKey);
        return fakeResult(dueKey, 'ok', 'ok');
      },
    });
    const scheduler = make();
    assert.equal((await scheduler.tick()).dueKey, localKey(2026, 12, 21));
    assert.equal((await scheduler.tick()).ran, false);
    nowMs = localMs(2026, 12, 28, 4, 29);
    assert.equal((await scheduler.tick()).ran, false);
    nowMs = localMs(2026, 12, 28, 4, 30);
    assert.equal((await scheduler.tick()).dueKey, localKey(2026, 12, 28));
    assert.deepEqual(runs, [localKey(2026, 12, 21), localKey(2026, 12, 28)]);

    // A restarted scheduler loads the persisted slot completion and does not repeat it.
    const restarted = make();
    nowMs = localMs(2026, 12, 28, 9, 0);
    const catchUp = await restarted.tick();
    assert.equal(catchUp.ran, false);
    assert.equal(catchUp.reason, 'slot-done');
    assert.equal(catchUp.dueKey, localKey(2026, 12, 28));
    assert.equal(getOabcBackupScheduleStatus().lastOutcome?.dueKey, localKey(2026, 12, 28));
    assert.equal(getOabcBackupScheduleStatus().bots[0]?.lastCompleteDay, localKey(2026, 12, 28));
    assert.equal((await restarted.tick()).ran, false);
    assert.deepEqual(runs, [localKey(2026, 12, 21), localKey(2026, 12, 28)]);

    const folderBlocked = make(false);
    nowMs = localMs(2027, 1, 4, 9, 0);
    const blocked = await folderBlocked.tick();
    assert.equal(blocked.ran, false);
    assert.equal(blocked.reason, 'folder-required');
    assert.equal(getOabcBackupScheduleStatus().state, 'folder-required');

    const disabledStore = await fakeSchedulerEnv(baseBackup({ enabled: false }));
    try {
      let calls = 0;
      const disabled = new OabcBackupScheduler({
        store: disabledStore.store, now: () => nowMs, checkFolder: async () => true,
        runJob: async () => {
          calls += 1;
          return fakeResult(localKey(2026, 12, 29), 'ok', 'ok');
        },
      });
      const result = await disabled.tick();
      assert.equal(result.ran, false);
      assert.equal(result.reason, 'disabled');
      assert.equal(calls, 0);
      assert.equal(getOabcBackupScheduleStatus().state, 'disabled');
    } finally {
      await disabledStore.dispose();
    }
  } finally {
    await env.dispose();
  }
});

test('scheduler retries an interrupted slot with no outcome and keeps last complete on failure', async () => {
  const env = await fakeSchedulerEnv(baseBackup());
  try {
    let nowMs = localMs(2026, 12, 21, 3, 0);
    let attempts = 0;
    const scheduler = new OabcBackupScheduler({
      store: env.store, now: () => nowMs, checkFolder: async () => true,
      runJob: async ({ dueKey }) => {
        attempts += 1;
        if (attempts === 1) throw new Error('simulated interruption');
        if (dueKey === localKey(2026, 12, 22)) return fakeResult(dueKey, 'failed', 'failed');
        return fakeResult(dueKey, 'ok', 'ok');
      },
    });
    const interrupted = await scheduler.tick();
    assert.equal(interrupted.ran, false);
    assert.equal(interrupted.reason, 'interrupted');
    assert.equal(getOabcBackupScheduleStatus().state, 'interrupted');
    assert.equal(getOabcBackupScheduleStatus().lastOutcome, null);
    const retried = await scheduler.tick();
    assert.equal(retried.ran, true);
    assert.equal(attempts, 2);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome?.dueKey, localKey(2026, 12, 21));

    // The next day fails; the last complete day must stay at the earlier successful slot.
    nowMs = localMs(2026, 12, 22, 3, 0);
    const failed = await scheduler.tick();
    assert.equal(failed.ran, true);
    assert.equal(failed.code, 'failed');
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.lastOutcome?.code, 'failed');
    assert.equal(status.bots[0]?.outcome, 'failed');
    assert.equal(status.bots[0]?.lastCompleteDay, localKey(2026, 12, 21));
    assert.equal((await scheduler.tick()).ran, false);
  } finally {
    await env.dispose();
  }
});

test('scheduler start ticks immediately and stop prevents further ticks', async () => {
  const env = await fakeSchedulerEnv(baseBackup({ enabled: false }));
  try {
    const scheduler = new OabcBackupScheduler({
      store: env.store, now: () => localMs(2026, 12, 21, 3, 0), intervalMs: 5,
      checkFolder: async () => true,
    });
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(getOabcBackupScheduleStatus().state, 'disabled');
    scheduler.stop();
    const afterStop = await scheduler.tick();
    assert.equal(afterStop.ran, false);
    assert.equal(afterStop.reason, 'stopped');
  } finally {
    await env.dispose();
  }
});

interface Fixture {
  readonly base: string;
  readonly dataDir: string;
  readonly botsRoot: string;
  readonly botHome: string;
  readonly backupDir: string;
  readonly oneDrive: string;
  readonly store: Store;
  readonly cliRunner: CliRunner;
  listed: Array<{ id?: string; name?: string }>;
  restoreEnv(): void;
}

async function createFixture(options: {
  enabled?: boolean; time?: string; cadence?: 'daily' | 'weekly'; retentionDays?: number;
} = {}): Promise<Fixture> {
  const base = await createSuiteTempDir('oabc-schedule-');
  const botsRoot = path.join(base, '.orca', 'bots');
  const botHome = path.join(botsRoot, BOT_NAME);
  const backupDir = path.join(base, 'storage', 'backup');
  const dataDir = path.join(base, 'data');
  const oneDrive = path.join(base, 'OneDriveFixture');
  for (const dir of [botsRoot, botHome, backupDir, dataDir, oneDrive]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(botHome, 'notes.md'), 'hello\n', 'utf8');
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OneDrive = oneDrive;
  delete process.env.OneDriveConsumer;
  delete process.env.OneDriveCommercial;
  delete process.env.Dropbox;
  delete process.env.GoogleDrive;
  const store = new Store(dataDir);
  await store.init();
  await store.setupPasswordAtomic(PASSWORD, { requirePasswordOnPc: false });
  const settingsPath = path.join(dataDir, 'settings.json');
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
  raw.backup = baseBackup({
    enabled: options.enabled ?? true,
    time: options.time ?? '03:00',
    cadence: options.cadence ?? 'daily',
    retentionDays: options.retentionDays ?? 14,
    folder: backupDir,
  });
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), 'utf8');
  const listedBox: { listed: Array<{ id?: string; name?: string }> } = {
    listed: [{ id: BOT_ID, name: BOT_NAME }],
  };
  const cliRunner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args.includes('local')) {
      return { stdout: JSON.stringify({ ok: true, result: { bots: listedBox.listed } }), stderr: '' };
    }
    return { stdout: JSON.stringify({ ok: true, result: { bots: listedBox.listed } }), stderr: '' };
  };
  return {
    base, dataDir, botsRoot, botHome, backupDir, oneDrive, store, cliRunner,
    get listed() { return listedBox.listed; },
    set listed(value) { listedBox.listed = value; },
    restoreEnv() {
      for (const key of ENV_KEYS) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

async function disposeFixture(fixture: Fixture): Promise<void> {
  fixture.restoreEnv();
  await cleanupSuiteTempDir(fixture.base);
}

function fixtureProtectedRoots(fixture: Fixture): BackupProtectedRoots {
  return {
    botHomes: [fixture.botsRoot],
    install: [APP_ROOT],
    sharedOrSynced: [fixture.oneDrive],
    checkout: [APP_ROOT],
  };
}

async function fixtureCapability(fixture: Fixture): Promise<BackupRootCapability> {
  const validated = await validateBackupFolder({
    folder: fixture.backupDir, protectedRoots: fixtureProtectedRoots(fixture), sameDiskProbe: () => false,
  });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  if (!validated.ok) throw new Error('fixture backup folder invalid');
  return validated.capability;
}

function packDirectories(backupDir: string, category: string): string[] {
  const dir = path.join(backupDir, category);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}

function packDirectory(backupDir: string, category: string, backupId: string): string {
  const name = packDirectories(backupDir, category).find((entry) => entry.endsWith(`--${backupId}`));
  assert.ok(name, `pack directory for ${backupId}`);
  return path.join(backupDir, category, name!);
}

function lastSeq(): number {
  const events = getBackupStatus().events;
  return events.length === 0 ? 0 : events[events.length - 1]!.seq;
}

function eventsAfter(seq: number): Array<{ seq: number; kind: string; dueKey: string; botId: string | null; code: string }> {
  return getBackupStatus().events.filter((event) => event.seq > seq);
}

function setBackupSettings(fixture: Fixture, overrides: Record<string, unknown>): void {
  const settingsPath = path.join(fixture.dataDir, 'settings.json');
  const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, any>;
  raw.backup = { ...raw.backup, ...overrides };
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2), 'utf8');
}

function addFixtureBot(fixture: Fixture, id: string, name: string): string {
  const home = path.join(fixture.botsRoot, name);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'notes.md'), `${name}\n`, 'utf8');
  fixture.listed = [...fixture.listed, { id, name }];
  return home;
}

async function createFixturePack(
  fixture: Fixture,
  options: {
    category: 'daily-bots' | 'pre-change'; backupId: string; createdAt: string; reason?: string;
  },
): Promise<{
  manifest: { backupId: string; files: readonly { path: string }[] };
  manifestSha256: string;
}> {
  const capability = await fixtureCapability(fixture);
  const created = await createBotBackupPack({
    capability, homeRoot: fixture.botHome, botId: BOT_ID, botName: BOT_NAME,
    category: options.category, reason: options.reason ?? options.category,
    backupId: options.backupId, createdAt: options.createdAt,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) throw new Error('fixture pack failed');
  return created;
}

function addAgedKeptVersion(
  home: string, checkpoint: string, fileIndex: number, agedTimeMs: number, content = 'hello\n',
): { readonly relative: string; readonly absolute: string } {
  const suffix = String(agedTimeMs).padStart(13, '0');
  const relative = `.oabc-kept/${checkpoint}/f${fileIndex}/${suffix}-00000000-0000-0000-0000-000000000001.part`;
  const absolute = path.join(home, ...relative.split('/'));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
  fs.utimesSync(absolute, new Date(agedTimeMs), new Date(agedTimeMs));
  return { relative, absolute };
}

function makeControlledLease(initialOwned = true): { lease: LockLease; setOwned(value: boolean): void } {
  let owned = initialOwned;
  const lease: LockLease = {
    lockPath: 'unused-lock-path',
    name: 'test-lease',
    kind: 'process',
    label: 'test',
    pid: process.pid,
    token: '00000000000000000000000000000000',
    assertOwned: async () => owned,
    release: async () => ({ ok: true }),
  };
  return { lease, setOwned(value: boolean) { owned = value; } };
}

function markerPathFor(fixture: Fixture): string {
  return path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
}

test('scheduled job writes a daily pack, updates per-bot status and does not rerun the same slot', async () => {
  const fixture = await createFixture();
  try {
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const seq = lastSeq();
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, intervalMs: 60_000,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(result.code, 'ok');
    assert.equal(result.dueKey, localKey(2026, 12, 21));
    const packs = packDirectories(fixture.backupDir, 'daily-bots');
    assert.equal(packs.length, 1);
    assert.match(packs[0]!, /--/);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.state, 'idle');
    assert.equal(status.lastOutcome?.code, 'ok');
    assert.equal(status.bots.length, 1);
    assert.equal(status.bots[0]?.botId, BOT_ID);
    assert.equal(status.bots[0]?.outcome, 'ok');
    assert.equal(status.bots[0]?.lastCompleteDay, localKey(2026, 12, 21));
    const sink = getBackupStatus();
    assert.equal(sink.latestByBot[BOT_ID]?.kind, 'ok');
    assert.equal(sink.latestByBot[BOT_ID]?.code, 'backup-ok');
    assert.equal(eventsAfter(seq).filter((event) => event.kind === 'failed' || event.kind === 'incomplete').length, 0);

    const again = await scheduler.tick();
    assert.equal(again.ran, false);
    assert.equal(again.reason, 'slot-done');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
  } finally {
    await disposeFixture(fixture);
  }
});

test('partial pack omissions are reported safely and delivered while other bots continue', async () => {
  const fixture = await createFixture();
  try {
    const secretLine = `api_key = "sk-${'a'.repeat(30)}"`;
    fs.writeFileSync(path.join(fixture.botHome, 'memo.txt'), `${secretLine}\n`, 'utf8');
    fixture.listed = [
      { id: BOT_ID, name: BOT_NAME },
      { id: 'bot_missing', name: 'MissingBot' },
      { name: 'NoIdBot' },
    ];
    const delivered: BackupNotification[] = [];
    const removeAdapter = registerBackupDeliveryAdapter({ deliver: (notification) => { delivered.push(notification); } });
    const nowMs = localMs(2026, 12, 22, 3, 0);
    const seq = lastSeq();
    try {
      const scheduler = new OabcBackupScheduler({
        store: fixture.store, now: () => nowMs, intervalMs: 60_000,
        cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
      });
      const result = await scheduler.tick();
      assert.equal(result.ran, true, JSON.stringify(result));
      assert.equal(result.code, 'incomplete');
      const status = getOabcBackupScheduleStatus();
      const fixtureRecord = status.bots.find((entry) => entry.botId === BOT_ID);
      assert.ok(fixtureRecord);
      assert.equal(fixtureRecord?.outcome, 'incomplete');
      assert.equal(fixtureRecord?.code, 'pack-partial');
      assert.ok(fixtureRecord?.omissions.some((entry) => entry.reason === 'unapproved-secret'));
      const missingRecord = status.bots.find((entry) => entry.botId === 'bot_missing');
      assert.ok(missingRecord);
      assert.equal(missingRecord?.outcome, 'skipped');
      assert.equal(missingRecord?.code, 'backup-skipped');
      assert.equal(missingRecord?.lastCompleteDay, null);
      assert.ok(status.bots.some((entry) => entry.botId === null && entry.outcome === 'skipped'));

      const dueKey = localKey(2026, 12, 22);
      const newEvents = eventsAfter(seq);
      assert.ok(newEvents.some((event) => event.kind === 'incomplete' && event.botId === BOT_ID
        && event.code === 'pack-partial' && event.dueKey === dueKey));
      assert.ok(newEvents.some((event) => event.kind === 'incomplete' && event.botId === 'bot_missing'
        && event.code === 'backup-skipped' && event.dueKey === dueKey));
      assert.ok(delivered.some((item) => item.botId === BOT_ID && item.kind === 'incomplete'));
      assert.ok(delivered.some((item) => item.botId === 'bot_missing' && item.code === 'backup-skipped'));
      const serialized = JSON.stringify({ status: getBackupStatus(), schedule: status, delivered });
      assert.equal(serialized.includes('sk-aaaa'), false);
      assert.equal(serialized.includes(fixture.base), false);
      assert.equal(serialized.includes(fixture.backupDir), false);
      assert.equal(delivered.find((item) => item.botId === BOT_ID)?.type, 'backupFailure');
    } finally {
      removeAdapter();
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test('bot list failure and failed packs are recorded as failed events and delivered', async () => {
  const fixture = await createFixture();
  try {
    const delivered: BackupNotification[] = [];
    const removeAdapter = registerBackupDeliveryAdapter({ deliver: (notification) => { delivered.push(notification); } });
    try {
      const failingRunner: CliRunner = async () => {
        throw new Error('cli unavailable');
      };
      new OabcBackupScheduler({
        store: fixture.store, now: () => localMs(2026, 12, 23, 3, 0),
        cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
      });
      const nowMs = localMs(2026, 12, 23, 3, 0);
      const seq = lastSeq();
      const result = await runOabcBackupJob({
        store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 23), now: () => nowMs,
        cliRunner: failingRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
      });
      assert.equal(result.code, 'failed');
      assert.equal(result.reason, 'bot-list-failed');
      const events = eventsAfter(seq);
      assert.ok(events.some((event) => event.kind === 'failed' && event.code === 'backup-failed'));
      assert.ok(delivered.some((item) => item.kind === 'failed' && item.code === 'backup-failed'));
      assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
      assert.equal(getOabcBackupScheduleStatus().state, 'idle');
    } finally {
      removeAdapter();
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test('folder diagnostic wins over bot discovery failure when folder is unset or invalid', async () => {
  const fixture = await createFixture();
  try {
    const failingRunner: CliRunner = async () => {
      throw new Error('cli unavailable');
    };
    const nowMs = localMs(2026, 12, 27, 3, 0);
    setBackupSettings(fixture, { enabled: false, folder: null });
    const unset = await runOabcBackupJob({
      store: fixture.store, trigger: 'manual', now: () => nowMs,
      cliRunner: failingRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    assert.equal(unset.code, 'folder-required', JSON.stringify(unset));
    assert.equal(unset.reason, 'folder-unset');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);

    setBackupSettings(fixture, { enabled: false, folder: fixture.botsRoot });
    const invalid = await runOabcBackupJob({
      store: fixture.store, trigger: 'manual', now: () => nowMs,
      cliRunner: failingRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    assert.equal(invalid.code, 'folder-required', JSON.stringify(invalid));
    assert.equal(invalid.reason, 'folder-invalid');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
  } finally {
    await disposeFixture(fixture);
  }
});

test('one B2 job lock then the B1b snapshot lock: both contention paths return busy with no pack change', async () => {
  const fixture = await createFixture();
  try {
    const nowMs = localMs(2026, 12, 24, 3, 0);
    const dueKey = localKey(2026, 12, 24);
    new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const seq = lastSeq();
    const heldB2 = await withOabcJobLock(fixture.dataDir, async () => runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey, now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    }));
    assert.equal(heldB2.ok, true);
    if (heldB2.ok) {
      assert.equal(heldB2.value.code, 'busy');
      assert.equal(heldB2.value.ok, false);
    }
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
    assert.deepEqual(eventsAfter(seq), []);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome, null);

    const lockRoot = path.join(fixture.backupDir, '.staging', 'locks');
    fs.mkdirSync(lockRoot, { recursive: true });
    const heldB1b = await acquireProcessLock({
      root: lockRoot, name: 'backup-snapshot', kind: 'process', label: 'snapshot', timeoutMs: 0,
    });
    assert.equal(heldB1b.ok, true, JSON.stringify(heldB1b));
    if (!heldB1b.ok) throw new Error('snapshot lock held');
    try {
      const result = await runOabcBackupJob({
        store: fixture.store, trigger: 'scheduled', dueKey, now: () => nowMs,
        cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
      });
      assert.equal(result.code, 'busy');
      assert.equal(result.reason, 'snapshot-lock-busy');
      assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
      assert.deepEqual(eventsAfter(seq), []);
      assert.equal(getOabcBackupScheduleStatus().lastOutcome, null);
    } finally {
      await heldB1b.lease.release();
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test('server-v2 starts the scheduler with the injected clock and stops it on close', async () => {
  const fixture = await createFixture();
  try {
    let clock = localMs(2026, 12, 28, 3, 0);
    const server = createServerV2(fixture.store, {
      publicDir: path.resolve('public'),
      now: () => clock,
      cliRunner: fixture.cliRunner,
      oabcBackupIntervalMs: 10,
      oabcBackupApprovedBotsRoot: fixture.botsRoot,
      oabcBackupSameDiskProbe: () => false,
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const done = packDirectories(fixture.backupDir, 'daily-bots').length === 1
          && getOabcBackupScheduleStatus().lastOutcome?.dueKey === localKey(2026, 12, 28);
        if (done) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
      assert.equal(getOabcBackupScheduleStatus().lastOutcome?.dueKey, localKey(2026, 12, 28));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      clock = localMs(2026, 12, 29, 3, 0);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test('schedule off never runs a scheduled job and keeps existing kept versions', async () => {
  const fixture = await createFixture({ enabled: false });
  try {
    const nowMs = localMs(2026, 12, 25, 3, 0);
    const seq = lastSeq();
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, false);
    assert.equal(result.reason, 'disabled');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
    assert.deepEqual(eventsAfter(seq), []);
  } finally {
    await disposeFixture(fixture);
  }
});

interface RouteInvokeOptions {
  readonly flags?: ReturnType<typeof createFeatureFlags>;
  readonly loopbackDirect?: boolean;
  readonly method?: 'GET' | 'POST';
  readonly rawBody?: string;
  readonly contentType?: string | null;
  readonly nowMs?: number;
  readonly staleProof?: boolean;
}

function makeRuntime(fixture: Fixture, options: RouteInvokeOptions = {}): OabcWriteRuntime {
  return {
    flags: options.flags ?? createFeatureFlags({ backupRun: true, schedulerBackup: true }),
    approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    verifyOwnerReauth: async (ctx, body) => {
      if (!body || typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
        sendJson(ctx.res, 403, { ok: false, code: 'OWNER_PASSWORD_REQUIRED', error: 'owner password required' });
        return null;
      }
      if (body.currentPassword !== PASSWORD) {
        sendJson(ctx.res, 403, { ok: false, code: 'OWNER_REAUTH_INVALID', error: 'wrong owner password' });
        return null;
      }
      if (options.staleProof === true) return { passwordHash: 'a'.repeat(128), passwordSalt: 'b'.repeat(32) };
      const settings = await fixture.store.getSettings();
      return { passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt! };
    },
    sendJson, readJsonBody, isJsonContentType, unsupportedMediaType: () => new UnsupportedMediaTypeError(),
  };
}

async function invokeRoute(
  handler: (ctx: ApiRouteContext, rt: OabcWriteRuntime) => Promise<void>,
  fixture: Fixture,
  payload: unknown,
  options: RouteInvokeOptions = {},
): Promise<{ status: number; body: any }> {
  const method = options.method ?? 'POST';
  const text = options.rawBody ?? (payload === undefined ? '' : JSON.stringify(payload));
  const req = Readable.from(text ? [Buffer.from(text)] : []) as unknown as IncomingMessage;
  (req as any).headers = {};
  if (options.contentType !== null && (options.contentType !== undefined || text.length > 0)) {
    (req as any).headers['content-type'] = options.contentType ?? 'application/json';
  }
  (req as any).method = method;
  (req as any).headers['content-length'] = String(Buffer.byteLength(text));
  let status = 0;
  let body: any = null;
  let headersSent = false;
  const res = {
    get headersSent(): boolean { return headersSent; },
    set headersSent(value: boolean) { headersSent = value; },
    writeHead(code: number): unknown { status = code; headersSent = true; return res; },
    end(chunk?: string | Buffer): unknown {
      if (chunk !== undefined && String(chunk).length > 0) body = JSON.parse(String(chunk));
      headersSent = true;
      return res;
    },
  } as unknown as ServerResponse;
  const ctx = {
    req, res, store: fixture.store, loopbackDirect: options.loopbackDirect ?? true,
    isRemote: false,
    auth: { authenticated: true, token: 'schedule-test-session', method: 'password' as const, deviceId: null },
    now: () => options.nowMs ?? localMs(2026, 12, 26, 3, 0),
    cliRunner: fixture.cliRunner,
  } as unknown as ApiRouteContext;
  if (handler === handleOabcBackupStatus && options.method === 'GET' && (options.loopbackDirect ?? true)) {
    const settings = await fixture.store.getOwnerCredentialProof();
    const minted = mintOabcOwnerReauthGrant(ctx, 'oabc-backup-status', {
      passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
    });
    assert.ok(minted, 'test owner reauth grant must be issued');
    (req as any).headers['x-oabc-reauth'] = minted.grant;
  }
  await handler(ctx, makeRuntime(fixture, options));
  return { status, body };
}

test('backup retry and status routes enforce flags, PC-only, owner password and report safely', async () => {
  const fixture = await createFixture();
  try {
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 26, 3, 0),
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const allOff = createFeatureFlags({});
    const retryOff = await invokeRoute(handleOabcBackupRetry, fixture, {}, { flags: allOff });
    assert.equal(retryOff.status, 403);
    assert.equal(retryOff.body.code, 'FEATURE_DISABLED');
    const statusOff = await invokeRoute(handleOabcBackupStatus, fixture, undefined, {
      flags: allOff, method: 'GET',
    });
    assert.equal(statusOff.status, 403);
    assert.equal(statusOff.body.code, 'FEATURE_DISABLED');
    const statusRemote = await invokeRoute(handleOabcBackupStatus, fixture, undefined, {
      method: 'GET', loopbackDirect: false,
    });
    assert.equal(statusRemote.status, 403);
    assert.equal(statusRemote.body.code, 'PC_ONLY_ACTION');
    const retryRemote = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, {
      loopbackDirect: false,
    });
    assert.equal(retryRemote.status, 403);
    assert.equal(retryRemote.body.code, 'PC_ONLY_ACTION');

    const noPassword = await invokeRoute(handleOabcBackupRetry, fixture, {});
    assert.equal(noPassword.status, 403);
    assert.equal(noPassword.body.code, 'OWNER_PASSWORD_REQUIRED');
    const wrongPassword = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: 'wrong-password-1' });
    assert.equal(wrongPassword.status, 403);
    assert.equal(wrongPassword.body.code, 'OWNER_REAUTH_INVALID');
    const unknownField = await invokeRoute(handleOabcBackupRetry, fixture, {
      currentPassword: PASSWORD, extra: true,
    });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.body.code, 'INVALID_INPUT');
    const stale = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, {
      staleProof: true,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'OWNER_REAUTH_STALE');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);

    const nowMs = localMs(2026, 12, 26, 3, 0);
    const ok = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, { nowMs });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.code, 'backup-ok');
    assert.equal(ok.body.dueKey, localKey(2026, 12, 26));
    assert.equal(ok.body.bots.length, 1);
    assert.equal(ok.body.bots[0].outcome, 'ok');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);

    const status = await invokeRoute(handleOabcBackupStatus, fixture, undefined, { method: 'GET', nowMs });
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, true);
    assert.ok(status.body.status && typeof status.body.status === 'object');
    assert.ok(status.body.schedule && typeof status.body.schedule === 'object');
    assert.equal(status.body.status.windowsNotificationsEnabled, false);
    assert.equal(status.body.schedule.lastOutcome.dueKey, localKey(2026, 12, 26));
    const serialized = JSON.stringify(status.body);
    assert.equal(serialized.includes(fixture.base), false);
    assert.equal(serialized.includes(fixture.backupDir), false);

    const held = await withOabcJobLock(fixture.dataDir, async () => invokeRoute(
      handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, { nowMs },
    ));
    assert.equal(held.ok, true);
    if (held.ok) {
      assert.equal(held.value.status, 409);
      assert.equal(held.value.body.code, 'busy');
      assert.equal(held.value.body.text, OABC_BUSY_TEXT);
    }
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
  } finally {
    setOabcFeatureFlags({});
    await disposeFixture(fixture);
  }
});

test('scheduler requires schedulerBackup flag and saved enabled setting; flag off skips packs, cleanup and prune', async () => {
  const fixture = await createFixture({ retentionDays: 1 });
  try {
    const oldPack = await createFixturePack(fixture, {
      category: 'pre-change', backupId: 'oldpre0001', createdAt: '2026-11-01T00:00:00.000Z',
    });
    const fileIndex = oldPack.manifest.files.findIndex((entry) => entry.path === 'notes.md');
    assert.ok(fileIndex >= 0);
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const agedTime = nowMs - 11 * 24 * 60 * 60 * 1000;
    const kept = addAgedKeptVersion(fixture.botHome, 'oldpre0001', fileIndex, agedTime);
    assert.equal(fs.existsSync(kept.absolute), true);
    setOabcFeatureFlags({});
    const seq = lastSeq();
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, false);
    assert.equal(result.reason, 'disabled');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
    assert.equal(fs.existsSync(kept.absolute), true, 'flag off must not run the cleaner');
    assert.equal(fs.existsSync(packDirectory(fixture.backupDir, 'pre-change', 'oldpre0001')), true,
      'flag off must not run prune');
    assert.equal(getOabcBackupScheduleStatus().retention, null);
    assert.deepEqual(eventsAfter(seq), []);
  } finally {
    await disposeFixture(fixture);
  }
});

test('scheduled dispatch re-reads disabled setting and changed due slot under the guard', async () => {
  const disableFixture = await createFixture();
  try {
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: disableFixture.store, now: () => nowMs, cliRunner: disableFixture.cliRunner,
      approvedBotsRoot: disableFixture.botsRoot, sameDiskProbe: () => false,
      checkFolder: async () => {
        setBackupSettings(disableFixture, { enabled: false });
        return true;
      },
    });
    const disabled = await scheduler.tick();
    assert.equal(disabled.ran, false);
    assert.equal(disabled.reason, 'disabled');
    assert.equal(packDirectories(disableFixture.backupDir, 'daily-bots').length, 0);
    assert.equal(getOabcBackupScheduleStatus().state, 'disabled');
  } finally {
    await disposeFixture(disableFixture);
  }

  const slotFixture = await createFixture();
  try {
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: slotFixture.store, now: () => nowMs, cliRunner: slotFixture.cliRunner,
      approvedBotsRoot: slotFixture.botsRoot, sameDiskProbe: () => false,
      checkFolder: async () => {
        setBackupSettings(slotFixture, { time: '05:00' });
        return true;
      },
    });
    const changed = await scheduler.tick();
    assert.equal(changed.ran, false);
    assert.equal(changed.reason, 'schedule-changed');
    assert.equal(packDirectories(slotFixture.backupDir, 'daily-bots').length, 0);
  } finally {
    await disposeFixture(slotFixture);
  }
});

test('scheduled path re-reads retention settings under the guard before prune', async () => {
  const fixture = await createFixture({ retentionDays: 14 });
  const backupModule = require('./oabc-backup') as { createBotBackupPack: typeof createBotBackupPack };
  const retentionModule = require('./oabc-backup-retention-run') as {
    pruneRetention: typeof import('./oabc-backup-retention-run').pruneRetention;
  };
  const originalCreate = backupModule.createBotBackupPack;
  const originalPrune = retentionModule.pruneRetention;
  let created = 0;
  let capturedRetentionDays: number | null = null;
  try {
    backupModule.createBotBackupPack = async (options) => {
      const result = await originalCreate(options);
      if (result.ok) {
        created += 1;
        if (created === 1) setBackupSettings(fixture, { retentionDays: 3 });
      }
      return result;
    };
    retentionModule.pruneRetention = async (options) => {
      capturedRetentionDays = options.retentionDays;
      return { ok: true, code: 'ok', reason: null, deleted: [], skipped: [], failed: null };
    };
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(result.code, 'ok');
    assert.equal(capturedRetentionDays, 3);
  } finally {
    backupModule.createBotBackupPack = originalCreate;
    retentionModule.pruneRetention = originalPrune;
    await disposeFixture(fixture);
  }
});

test('linked staging ancestor is rejected before any lock directory is created outside the backup root', async () => {
  const fixture = await createFixture();
  try {
    const outside = path.join(fixture.base, 'outside-staging');
    fs.mkdirSync(outside, { recursive: true });
    const staging = path.join(fixture.backupDir, '.staging');
    fs.symlinkSync(outside, staging, process.platform === 'win32' ? 'junction' : 'dir');
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(result.code, 'failed');
    assert.equal(fs.existsSync(path.join(outside, 'locks')), false);
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.bots[0]?.reason, 'staging-unavailable');
  } finally {
    await disposeFixture(fixture);
  }
});

test('lease loss after publication is fenced before status and event updates while preserving completed work', async () => {
  const fixture = await createFixture();
  const backupModule = require('./oabc-backup') as { createBotBackupPack: typeof createBotBackupPack };
  const originalCreate = backupModule.createBotBackupPack;
  try {
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 21, 3, 0),
    });
    const controlled = makeControlledLease(true);
    backupModule.createBotBackupPack = async (options) => {
      const result = await originalCreate(options);
      controlled.setOwned(false);
      return result;
    };
    const seq = lastSeq();
    const latestSeqBefore = getBackupStatus().latestByBot[BOT_ID]?.seq ?? 0;
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const result = await runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 21), now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false, operationLock: controlled.lease,
    });
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'lock-lost');
    assert.equal(result.bots.length, 1);
    assert.equal(result.bots[0]?.outcome, 'ok');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    assert.deepEqual(eventsAfter(seq), []);
    assert.equal(getBackupStatus().latestByBot[BOT_ID]?.seq ?? 0, latestSeqBefore);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome, null);
  } finally {
    backupModule.createBotBackupPack = originalCreate;
    await disposeFixture(fixture);
  }
});

test('busy B1b lock after an earlier pack returns busy with the completed pack in the outcome', async () => {
  const fixture = await createFixture();
  const backupModule = require('./oabc-backup') as { createBotBackupPack: typeof createBotBackupPack };
  const originalCreate = backupModule.createBotBackupPack;
  try {
    addFixtureBot(fixture, 'bot_second', 'SecondBot');
    fixture.listed = [...fixture.listed, { name: 'NoIdBot' }];
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 22, 3, 0),
    });
    let calls = 0;
    backupModule.createBotBackupPack = async (options) => {
      calls += 1;
      if (calls === 2) {
        return {
          ok: false, code: 'LOCKED', reason: 'locked', message: 'locked',
        } as unknown as Awaited<ReturnType<typeof createBotBackupPack>>;
      }
      return originalCreate(options);
    };
    const seq = lastSeq();
    const nowMs = localMs(2026, 12, 22, 3, 0);
    const result = await runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 22), now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'snapshot-lock-busy');
    assert.equal(result.bots.length, 1);
    assert.equal(result.bots[0]?.botId, BOT_ID);
    assert.equal(result.bots[0]?.outcome, 'ok');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    assert.deepEqual(eventsAfter(seq), []);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome, null);
  } finally {
    backupModule.createBotBackupPack = originalCreate;
    await disposeFixture(fixture);
  }
});

test('retention busy after deletes preserves the deleted pack identifiers and failed check', async () => {
  const fixture = await createFixture();
  const retentionModule = require('./oabc-backup-retention-run') as {
    pruneRetention: typeof import('./oabc-backup-retention-run').pruneRetention;
  };
  const originalPrune = retentionModule.pruneRetention;
  try {
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 23, 3, 0),
    });
    retentionModule.pruneRetention = async () => ({
      ok: false, code: 'busy', reason: 'lock-not-owned', deleted: [
        { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
      ], skipped: [], failed: null,
    });
    const nowMs = localMs(2026, 12, 23, 3, 0);
    const result = await runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 23), now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'lock-lost');
    assert.equal(result.retention?.pruneCode, 'busy');
    assert.equal(result.retention?.pruneDeletedCount, 1);
    assert.deepEqual(result.retention?.pruneDeleted, [
      { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
    ]);
    assert.deepEqual(result.retention?.pruneFailed, {
      category: null, backupId: null, reason: 'lock-not-owned',
    });
    assert.equal(JSON.stringify(result).includes(fixture.base), false);
    assert.equal(JSON.stringify(result).includes(fixture.backupDir), false);
  } finally {
    retentionModule.pruneRetention = originalPrune;
    await disposeFixture(fixture);
  }
});

test('scheduled completion state is written once while the settings guard is owned', async () => {
  const fixture = await createFixture();
  const fsp = fs.promises;
  const originalWrite = fsp.writeFile;
  const stateWrites: boolean[] = [];
  let guardDepth = 0;
  let guardedReads = 0;
  try {
    fsp.writeFile = (async (file: any, ...rest: any[]) => {
      if (typeof file === 'string' && file.endsWith(`${path.sep}backup-schedule-state.json`)) {
        stateWrites.push(guardDepth > 0);
      }
      return (originalWrite as any).call(fsp, file, ...rest);
    }) as typeof fsp.writeFile;
    const guardedStore = {
      root: fixture.store.root,
      getSettings: () => fixture.store.getSettings(),
      withSettingsMutationGuard: (task: any) => fixture.store.withSettingsMutationGuard(async (guard) => {
        guardDepth += 1;
        try {
          return await task({
            read: async () => {
              guardedReads += 1;
              return guard.read();
            },
            commit: guard.commit,
          });
        } finally {
          guardDepth -= 1;
        }
      }),
    } as unknown as typeof fixture.store;
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: guardedStore, now: () => nowMs, intervalMs: 60_000,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(result.code, 'ok');
    assert.ok(guardedReads >= 1, 'scheduled job must read settings through the guard');
    assert.deepEqual(stateWrites, [true], 'completion state must be written once under the settings guard');
  } finally {
    fsp.writeFile = originalWrite;
    await disposeFixture(fixture);
  }
});

test('scheduled final settings recheck stops slot completion when settings change after earlier work', async () => {
  const fixture = await createFixture();
  const retentionModule = require('./oabc-backup-retention-run') as {
    pruneRetention: typeof import('./oabc-backup-retention-run').pruneRetention;
  };
  const originalPrune = retentionModule.pruneRetention;
  try {
    retentionModule.pruneRetention = async (options) => {
      const result = await originalPrune(options);
      setBackupSettings(fixture, { enabled: false });
      return result;
    };
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, false, JSON.stringify(result));
    assert.equal(result.code, 'disabled');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.lastOutcome, null);
    assert.equal(status.state, 'disabled');
  } finally {
    retentionModule.pruneRetention = originalPrune;
    await disposeFixture(fixture);
  }
});

test('lease lost during B1b before the real publication rename is fenced and publishes no pack', async () => {
  const fixture = await createFixture();
  const fsp = fs.promises;
  const originalLstat = fsp.lstat;
  const originalRename = fsp.rename;
  const controlled = makeControlledLease(true);
  let targetChecks = 0;
  let forwardRenames = 0;
  try {
    fsp.lstat = (async (file: any, ...rest: any[]) => {
      if (typeof file === 'string' && path.basename(path.dirname(file)) === 'daily-bots') {
        targetChecks += 1;
        if (targetChecks === 2) controlled.setOwned(false);
      }
      return (originalLstat as any).call(fsp, file, ...rest);
    }) as typeof fsp.lstat;
    fsp.rename = (async (from: any, to: any) => {
      if (typeof from === 'string' && from.endsWith('.partial') && typeof to === 'string'
        && path.basename(path.dirname(to)) === 'daily-bots') {
        forwardRenames += 1;
      }
      return (originalRename as any).call(fsp, from, to);
    }) as typeof fsp.rename;
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const result = await runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 21), now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false, operationLock: controlled.lease,
    });
    assert.ok(targetChecks >= 2);
    assert.equal(forwardRenames, 0, 'pre-rename fence must prevent the forward publication rename');
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'lock-lost');
    assert.equal(result.bots.length, 0);
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
    const staging = path.join(fixture.backupDir, '.staging');
    const leftovers = fs.existsSync(staging)
      ? fs.readdirSync(staging).filter((name) => name.endsWith('.partial')) : [];
    assert.deepEqual(leftovers, []);
  } finally {
    fsp.lstat = originalLstat;
    fsp.rename = originalRename;
    await disposeFixture(fixture);
  }
});

test('lease lost at the publication rename is rolled back and publishes no pack', async () => {
  const fixture = await createFixture();
  const fsp = fs.promises;
  const originalRename = fsp.rename;
  const controlled = makeControlledLease(true);
  let renameFlips = 0;
  try {
    fsp.rename = (async (from: any, to: any) => {
      if (typeof from === 'string' && from.endsWith('.partial') && typeof to === 'string'
        && path.basename(path.dirname(to)) === 'daily-bots') {
        controlled.setOwned(false);
        renameFlips += 1;
      }
      return (originalRename as any).call(fsp, from, to);
    }) as typeof fsp.rename;
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const result = await runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 21), now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false, operationLock: controlled.lease,
    });
    assert.ok(renameFlips >= 1);
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'lock-lost');
    assert.equal(result.bots.length, 0);
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
    const staging = path.join(fixture.backupDir, '.staging');
    const leftovers = fs.existsSync(staging)
      ? fs.readdirSync(staging).filter((name) => name.endsWith('.partial')) : [];
    assert.deepEqual(leftovers, []);
  } finally {
    fsp.rename = originalRename;
    await disposeFixture(fixture);
  }
});

test('failed publish rollback reports unresolved publication with safe identifiers', async () => {
  const fixture = await createFixture();
  const fsp = fs.promises;
  const originalRename = fsp.rename;
  const controlled = makeControlledLease(true);
  let forwardRenames = 0;
  try {
    fsp.rename = (async (from: any, to: any) => {
      if (typeof from === 'string' && from.endsWith('.partial') && typeof to === 'string'
        && path.basename(path.dirname(to)) === 'daily-bots') {
        controlled.setOwned(false);
        forwardRenames += 1;
        return (originalRename as any).call(fsp, from, to);
      }
      if (typeof from === 'string' && typeof to === 'string' && to.endsWith('.partial')
        && path.basename(path.dirname(from)) === 'daily-bots') {
        throw Object.assign(new Error('rollback denied'), { code: 'EPERM' });
      }
      return (originalRename as any).call(fsp, from, to);
    }) as typeof fsp.rename;
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const result = await runOabcBackupJob({
      store: fixture.store, trigger: 'scheduled', dueKey: localKey(2026, 12, 21), now: () => nowMs,
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false, operationLock: controlled.lease,
    });
    assert.equal(forwardRenames, 1);
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'publish-unresolved');
    assert.ok(result.unresolvedPublication);
    assert.equal(result.unresolvedPublication?.category, 'daily-bots');
    assert.equal(result.unresolvedPublication?.botId, BOT_ID);
    assert.match(result.unresolvedPublication?.backupId ?? '', /^[a-f0-9]{32}$/);
    const packs = packDirectories(fixture.backupDir, 'daily-bots');
    assert.equal(packs.length, 1);
    assert.ok(packs[0]?.endsWith(`--${result.unresolvedPublication!.backupId}`));
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(fixture.base), false);
    assert.equal(serialized.includes(fixture.backupDir), false);
  } finally {
    fsp.rename = originalRename;
    await disposeFixture(fixture);
  }
});

test('manual retry route preserves unresolved publication through real lock release failure', async () => {
  const fixture = await createFixture();
  const fsp = fs.promises;
  const originalRename = fsp.rename;
  let forwardRenames = 0;
  try {
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 26, 3, 0),
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const lockPath = path.join(resolveOabcJobLockRoot(fixture.dataDir), `${OABC_B2_JOB_LOCK_NAME}.lock`);
    fsp.rename = (async (from: any, to: any) => {
      if (typeof from === 'string' && from.endsWith('.partial') && typeof to === 'string'
        && path.basename(path.dirname(to)) === 'daily-bots') {
        forwardRenames += 1;
        fs.unlinkSync(lockPath);
        return (originalRename as any).call(fsp, from, to);
      }
      if (typeof from === 'string' && typeof to === 'string' && to.endsWith('.partial')
        && path.basename(path.dirname(from)) === 'daily-bots') {
        throw Object.assign(new Error('rollback denied'), { code: 'EPERM' });
      }
      return (originalRename as any).call(fsp, from, to);
    }) as typeof fsp.rename;
    const nowMs = localMs(2026, 12, 26, 3, 0);
    const response = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, { nowMs });
    assert.equal(forwardRenames, 1);
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.ok, false);
    assert.equal(response.body.code, 'busy');
    assert.equal(response.body.reason, 'publish-unresolved');
    assert.ok(response.body.unresolvedPublication);
    assert.equal(response.body.unresolvedPublication.category, 'daily-bots');
    assert.equal(response.body.unresolvedPublication.botId, BOT_ID);
    assert.match(response.body.unresolvedPublication.backupId, /^[a-f0-9]{32}$/);
    const packs = packDirectories(fixture.backupDir, 'daily-bots');
    assert.equal(packs.length, 1);
    assert.ok(packs[0]?.endsWith(`--${response.body.unresolvedPublication.backupId}`));
    const serialized = JSON.stringify(response.body);
    assert.equal(serialized.includes(fixture.base), false);
    assert.equal(serialized.includes(fixture.backupDir), false);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.lastOutcome, null);
    assert.deepEqual(status.unresolvedPublication, response.body.unresolvedPublication);
    const statePath = path.join(fixture.dataDir, 'oabc-write', 'backup-schedule-state.json');
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    fsp.rename = originalRename;
    await disposeFixture(fixture);
  }
});

test('actual B2 lease release during retention keeps completed work and reports release failure', async () => {
  const fixture = await createFixture();
  const retentionModule = require('./oabc-backup-retention-run') as {
    pruneRetention: typeof import('./oabc-backup-retention-run').pruneRetention;
  };
  const originalPrune = retentionModule.pruneRetention;
  try {
    const lockPath = path.join(resolveOabcJobLockRoot(fixture.dataDir), `${OABC_B2_JOB_LOCK_NAME}.lock`);
    retentionModule.pruneRetention = async () => {
      fs.unlinkSync(lockPath);
      return {
        ok: false, code: 'busy', reason: 'lock-not-owned', deleted: [
          { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
        ], skipped: [], failed: null,
      };
    };
    const nowMs = localMs(2026, 12, 24, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, false);
    assert.equal(result.code, 'busy');
    assert.equal(result.reason, 'lock-release-failed');
    assert.equal(result.bots?.length, 1);
    assert.equal(result.bots?.[0]?.botId, BOT_ID);
    assert.equal(result.bots?.[0]?.outcome, 'ok');
    assert.equal(result.retention?.pruneCode, 'busy');
    assert.equal(result.retention?.pruneDeletedCount, 1);
    assert.deepEqual(result.retention?.pruneDeleted, [
      { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
    ]);
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.lastOutcome, null);
    assert.equal(status.bots.find((entry) => entry.botId === BOT_ID)?.outcome, 'ok');
    assert.equal(status.retention?.pruneDeletedCount, 1);
    const statePath = path.join(fixture.dataDir, 'oabc-write', 'backup-schedule-state.json');
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    retentionModule.pruneRetention = originalPrune;
    await disposeFixture(fixture);
  }
});

test('scheduled busy exposes completed packs and retention details without marking the slot complete', async () => {
  const backupModule = require('./oabc-backup') as { createBotBackupPack: typeof createBotBackupPack };
  const originalCreate = backupModule.createBotBackupPack;
  const retentionModule = require('./oabc-backup-retention-run') as {
    pruneRetention: typeof import('./oabc-backup-retention-run').pruneRetention;
  };
  const originalPrune = retentionModule.pruneRetention;
  const snapshotFixture = await createFixture();
  const retentionFixture = await createFixture();
  try {
    addFixtureBot(snapshotFixture, 'bot_second', 'SecondBot');
    let calls = 0;
    backupModule.createBotBackupPack = async (options) => {
      calls += 1;
      if (calls === 2) {
        return {
          ok: false, code: 'LOCKED', reason: 'locked', message: 'locked',
        } as unknown as Awaited<ReturnType<typeof createBotBackupPack>>;
      }
      return originalCreate(options);
    };
    const nowMs = localMs(2026, 12, 22, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: snapshotFixture.store, now: () => nowMs, cliRunner: snapshotFixture.cliRunner,
      approvedBotsRoot: snapshotFixture.botsRoot, sameDiskProbe: () => false,
    });
    const busy = await scheduler.tick();
    assert.equal(busy.ran, false);
    assert.equal(busy.code, 'busy');
    assert.equal(busy.reason, 'snapshot-lock-busy');
    assert.equal(busy.bots?.length, 1);
    assert.equal(busy.bots?.[0]?.botId, BOT_ID);
    assert.equal(busy.bots?.[0]?.outcome, 'ok');
    const busyStatus = getOabcBackupScheduleStatus();
    assert.equal(busyStatus.lastOutcome, null);
    const completedRecord = busyStatus.bots.find((entry) => entry.botId === BOT_ID);
    assert.equal(completedRecord?.outcome, 'ok');
    assert.equal(completedRecord?.lastCompleteDay, localKey(2026, 12, 22));
    assert.equal(packDirectories(snapshotFixture.backupDir, 'daily-bots').length, 1);
    const retried = await scheduler.tick();
    assert.equal(retried.ran, true, JSON.stringify(retried));
    assert.equal(retried.code, 'ok');
    assert.equal(packDirectories(snapshotFixture.backupDir, 'daily-bots').length, 2);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome?.dueKey, localKey(2026, 12, 22));
    assert.equal(getOabcBackupScheduleStatus().bots.length, 2);

    backupModule.createBotBackupPack = originalCreate;
    retentionModule.pruneRetention = async () => ({
      ok: false, code: 'busy', reason: 'lock-not-owned', deleted: [
        { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
      ], skipped: [], failed: null,
    });
    const retentionScheduler = new OabcBackupScheduler({
      store: retentionFixture.store, now: () => localMs(2026, 12, 23, 3, 0),
      cliRunner: retentionFixture.cliRunner, approvedBotsRoot: retentionFixture.botsRoot, sameDiskProbe: () => false,
    });
    const retentionBusy = await retentionScheduler.tick();
    assert.equal(retentionBusy.ran, false);
    assert.equal(retentionBusy.code, 'busy');
    assert.equal(retentionBusy.reason, 'lock-lost');
    assert.equal(retentionBusy.retention?.pruneCode, 'busy');
    assert.equal(retentionBusy.retention?.pruneDeletedCount, 1);
    assert.deepEqual(retentionBusy.retention?.pruneDeleted, [
      { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
    ]);
    const retentionStatus = getOabcBackupScheduleStatus();
    assert.equal(retentionStatus.lastOutcome, null);
    assert.equal(retentionStatus.retention?.pruneDeletedCount, 1);
    assert.equal(JSON.stringify(retentionStatus).includes(retentionFixture.base), false);
  } finally {
    backupModule.createBotBackupPack = originalCreate;
    retentionModule.pruneRetention = originalPrune;
    await disposeFixture(snapshotFixture);
    await disposeFixture(retentionFixture);
  }
});

test('manual retry records and delivers a failed backup event when the job throws', async () => {
  const fixture = await createFixture();
  const scheduleModule = require('./oabc-backup-schedule') as {
    runOabcBackupJob: typeof runOabcBackupJob;
  };
  const originalRun = scheduleModule.runOabcBackupJob;
  const delivered: BackupNotification[] = [];
  const removeAdapter = registerBackupDeliveryAdapter({ deliver: (notification) => { delivered.push(notification); } });
  try {
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 26, 3, 0),
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    scheduleModule.runOabcBackupJob = async () => { throw new Error('simulated retry failure'); };
    const seq = lastSeq();
    const nowMs = localMs(2026, 12, 26, 3, 0);
    const response = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, { nowMs });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.ok, false);
    assert.equal(response.body.code, 'backup-failed');
    assert.equal(response.body.reason, 'backup-failed');
    assert.equal(response.body.dueKey, localKey(2026, 12, 26));
    const events = eventsAfter(seq);
    assert.ok(events.some((event) => event.kind === 'failed' && event.code === 'backup-failed'
      && event.dueKey === localKey(2026, 12, 26)));
    assert.ok(delivered.some((item) => item.kind === 'failed' && item.code === 'backup-failed'
      && item.dueKey === localKey(2026, 12, 26)));
  } finally {
    scheduleModule.runOabcBackupJob = originalRun;
    removeAdapter();
    await disposeFixture(fixture);
  }
});

test('retry folder-required response stays truthful when earlier work completed', async () => {
  const fixture = await createFixture();
  const retentionModule = require('./oabc-backup-retention-run') as {
    pruneRetention: typeof import('./oabc-backup-retention-run').pruneRetention;
  };
  const originalPrune = retentionModule.pruneRetention;
  try {
    new OabcBackupScheduler({
      store: fixture.store, now: () => localMs(2026, 12, 26, 3, 0),
      cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    retentionModule.pruneRetention = async (options) => {
      const result = await originalPrune(options);
      setBackupSettings(fixture, { folder: fixture.botsRoot });
      return result;
    };
    const nowMs = localMs(2026, 12, 26, 3, 0);
    const response = await invokeRoute(handleOabcBackupRetry, fixture, { currentPassword: PASSWORD }, { nowMs });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, 'folder-required');
    assert.equal(response.body.bots.length, 1);
    assert.equal(response.body.bots[0].outcome, 'ok');
    assert.ok(response.body.retention);
    assert.equal(response.body.retention.pruneCode, 'ok');
    assert.doesNotMatch(response.body.error, /nothing was changed/i);
    assert.match(response.body.error, /stopped/i);
  } finally {
    retentionModule.pruneRetention = originalPrune;
    await disposeFixture(fixture);
  }
});

test('slot completion and last-complete history survive a clean restart at the same clock', async () => {
  const fixture = await createFixture();
  try {
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const first = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const firstRun = await first.tick();
    assert.equal(firstRun.ran, true, JSON.stringify(firstRun));
    assert.equal(firstRun.code, 'ok');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome?.dueKey, localKey(2026, 12, 21));
    assert.equal(getOabcBackupScheduleStatus().bots[0]?.lastCompleteDay, localKey(2026, 12, 21));
    const statePath = path.join(fixture.dataDir, 'oabc-write', 'backup-schedule-state.json');
    const stateText = fs.readFileSync(statePath, 'utf8');
    assert.equal(stateText.includes(fixture.base), false);
    assert.equal(stateText.includes(fixture.backupDir), false);

    const second = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const secondRun = await second.tick();
    assert.equal(secondRun.ran, false);
    assert.equal(secondRun.reason, 'slot-done');
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    const status = getOabcBackupScheduleStatus();
    assert.equal(status.lastOutcome?.dueKey, localKey(2026, 12, 21));
    assert.equal(status.bots[0]?.lastCompleteDay, localKey(2026, 12, 21));
  } finally {
    await disposeFixture(fixture);
  }
});

test('failed listen releases ownership without starting or running the scheduler', async () => {
  const fixture = await createFixture();
  const blocker = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const address = blocker.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    const releases: string[] = [];
    let failed = false;
    try {
      await startServerV2WithOwnership(fixture.store, async () => { releases.push('released'); }, {
        port,
        publicDir: path.resolve('public'),
        now: () => localMs(2026, 12, 28, 3, 0),
        cliRunner: fixture.cliRunner,
        oabcBackupIntervalMs: 10,
        oabcBackupApprovedBotsRoot: fixture.botsRoot,
        oabcBackupSameDiskProbe: () => false,
      });
    } catch {
      failed = true;
    }
    assert.equal(failed, true);
    assert.deepEqual(releases, ['released']);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 0);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await disposeFixture(fixture);
  }
});

test('close drains an active backup job before server ownership is released', async () => {
  const fixture = await createFixture();
  let releaseList: () => void = () => undefined;
  let listStartedResolve: () => void = () => undefined;
  const listStarted = new Promise<void>((resolve) => { listStartedResolve = resolve; });
  const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
  const blockingRunner: CliRunner = async (file, args) => {
    listStartedResolve();
    await listGate;
    return fixture.cliRunner(file, args);
  };
  try {
    const releases: string[] = [];
    const clock = localMs(2026, 12, 28, 3, 0);
    const started = await startServerV2WithOwnership(fixture.store, async () => { releases.push('released'); }, {
      port: 0,
      publicDir: path.resolve('public'),
      now: () => clock,
      cliRunner: blockingRunner,
      oabcBackupIntervalMs: 60_000,
      oabcBackupApprovedBotsRoot: fixture.botsRoot,
      oabcBackupSameDiskProbe: () => false,
    });
    await listStarted;
    let closed = false;
    const closePromise = new Promise<void>((resolve) => {
      started.server.close(() => {
        closed = true;
        resolve();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closed, false, 'close must wait for the active job');
    assert.deepEqual(releases, [], 'ownership must not be released during the active job');
    releaseList();
    await closePromise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closed, true);
    assert.deepEqual(releases, ['released']);
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots').length, 1);
    assert.equal(getOabcBackupScheduleStatus().lastOutcome?.dueKey, localKey(2026, 12, 28));
  } finally {
    releaseList();
    await disposeFixture(fixture);
  }
});

test('folder precheck failure and thrown job both record a failed event and call the sink', async () => {
  const folderFixture = await createFixture();
  const thrownFixture = await createFixture();
  const delivered: BackupNotification[] = [];
  const removeAdapter = registerBackupDeliveryAdapter({ deliver: (notification) => { delivered.push(notification); } });
  try {
    const nowMs = localMs(2026, 12, 24, 3, 0);
    const seq = lastSeq();
    const folderScheduler = new OabcBackupScheduler({
      store: folderFixture.store, now: () => nowMs, checkFolder: async () => false,
    });
    const folderResult = await folderScheduler.tick();
    assert.equal(folderResult.ran, false);
    assert.equal(folderResult.reason, 'folder-required');
    const folderEvents = eventsAfter(seq);
    assert.ok(folderEvents.some((event) => event.kind === 'failed' && event.code === 'backup-failed'
      && event.dueKey === localKey(2026, 12, 24)));
    assert.ok(delivered.some((item) => item.kind === 'failed' && item.code === 'backup-failed'
      && item.dueKey === localKey(2026, 12, 24)));

    const thrownSeq = lastSeq();
    const thrownScheduler = new OabcBackupScheduler({
      store: thrownFixture.store, now: () => localMs(2026, 12, 25, 3, 0),
      checkFolder: async () => true,
      runJob: async () => { throw new Error('simulated job failure'); },
    });
    const thrownResult = await thrownScheduler.tick();
    assert.equal(thrownResult.ran, false);
    assert.equal(thrownResult.reason, 'interrupted');
    assert.equal(getOabcBackupScheduleStatus().lastOutcome, null);
    const thrownEvents = eventsAfter(thrownSeq);
    assert.ok(thrownEvents.some((event) => event.kind === 'failed' && event.code === 'backup-failed'
      && event.dueKey === localKey(2026, 12, 25)));
    assert.ok(delivered.some((item) => item.kind === 'failed' && item.code === 'backup-failed'
      && item.dueKey === localKey(2026, 12, 25)));
  } finally {
    removeAdapter();
    await disposeFixture(folderFixture);
    await disposeFixture(thrownFixture);
  }
});

test('scheduler retention result keeps deleted pack identifiers and the exact failed check', async () => {
  const fixture = await createFixture({ retentionDays: 1 });
  const backupModule = require('./oabc-backup') as {
    reverifyLocalCopyUnderLock: typeof import('./oabc-backup').reverifyLocalCopyUnderLock;
  };
  const originalReverify = backupModule.reverifyLocalCopyUnderLock;
  try {
    await createFixturePack(fixture, {
      category: 'daily-bots', backupId: 'oldpack001', createdAt: '2026-10-01T03:00:00.000Z',
    });
    await createFixturePack(fixture, {
      category: 'daily-bots', backupId: 'oldpack002', createdAt: '2026-10-02T03:00:00.000Z',
    });
    const newer = [
      ['newer0001', '2026-11-17T03:00:00.000Z'],
      ['newer0002', '2026-11-24T03:00:00.000Z'],
      ['newer0003', '2026-12-01T03:00:00.000Z'],
      ['newer0004', '2026-12-08T03:00:00.000Z'],
    ] as const;
    for (const [backupId, createdAt] of newer) {
      await createFixturePack(fixture, { category: 'daily-bots', backupId, createdAt });
    }
    const callCounts = new Map<string, number>();
    backupModule.reverifyLocalCopyUnderLock = async (...args) => {
      const id = args[0].localCopy.manifest.backupId;
      const count = (callCounts.get(id) ?? 0) + 1;
      callCounts.set(id, count);
      const checked = await originalReverify(...args);
      if (id === 'oldpack001' && count === 3) {
        const target = packDirectory(fixture.backupDir, 'daily-bots', 'oldpack002');
        fs.writeFileSync(path.join(target, 'manifest.json'), '{broken', 'utf8');
      }
      return checked;
    };
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(result.code, 'incomplete');
    const retention = getOabcBackupScheduleStatus().retention;
    assert.equal(retention?.pruneCode, 'verification-failed');
    assert.equal(retention?.pruneDeletedCount, 1);
    assert.deepEqual(retention?.pruneDeleted, [
      { category: 'daily-bots', backupId: 'oldpack001', botId: BOT_ID },
    ]);
    assert.deepEqual(retention?.pruneFailed, {
      category: 'daily-bots', backupId: 'oldpack002', reason: 'hash-mismatch',
    });
    const serialized = JSON.stringify(retention);
    assert.equal(serialized.includes(fixture.base), false);
    assert.equal(serialized.includes(fixture.backupDir), false);
    assert.equal(packDirectories(fixture.backupDir, 'daily-bots')
      .some((name) => name.endsWith('--oldpack001')), false);
    assert.equal(fs.existsSync(packDirectory(fixture.backupDir, 'daily-bots', 'oldpack002')), true);
  } finally {
    backupModule.reverifyLocalCopyUnderLock = originalReverify;
    await disposeFixture(fixture);
  }
});

test('every forwarded backup reason has English and Thai UI copy and plan-failed makes no false empty claim', () => {
  const appSource = fs.readFileSync(path.join(APP_ROOT, 'public', 'app.js'), 'utf8');
  const thai = /[\u0E00-\u0E7F]/;
  const emitted = new Set<string>([...OABC_BACKUP_UI_REASONS, ...BACKUP_OMISSION_REASONS]);
  const safeToken = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
  const backupSource = fs.readFileSync(path.join(APP_ROOT, 'src', 'oabc-backup.ts'), 'utf8');
  const backupPatterns = [
    /SnapshotEngineError\('[^']*',\s*'([^']+)'/g,
    /manifestFailure\('([^']+)'/g,
    /portablePathFailure\('([^']+)'/g,
  ];
  for (const pattern of backupPatterns) {
    for (const match of backupSource.matchAll(pattern)) emitted.add(match[1]!);
  }
  for (const file of ['oabc-backup-retention.ts', 'oabc-backup-retention-run.ts']) {
    const source = fs.readFileSync(path.join(APP_ROOT, 'src', file), 'utf8');
    const patterns = [/reason:\s*'([^']+)'/g, /(?:pruneResult|cleanerResult)\('[^']*',\s*'([^']+)'/g];
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        if (safeToken.test(match[1]!)) emitted.add(match[1]!);
      }
    }
  }
  const uiReasons = new Set(OABC_BACKUP_UI_REASONS);
  for (const reason of emitted) {
    assert.ok(uiReasons.has(reason), `forwarded reason ${reason} is missing from OABC_BACKUP_UI_REASONS`);
    const escaped = reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(
      `(?:^|\\n)\\s*(?:'${escaped}'|${escaped}):\\s*\\{\\s*en:\\s*'([^']*)',\\s*th:\\s*'([^']*)'\\s*\\}`,
    );
    const match = pattern.exec(appSource);
    assert.ok(match, `missing EN/TH UI copy for forwarded reason ${reason}`);
    assert.equal(thai.test(match![1]!), false, `${reason} EN copy must not contain Thai`);
    assert.equal(thai.test(match![2]!), true, `${reason} TH copy must contain Thai`);
  }
  const planLine = appSource.split(/\r?\n/).find((line) => line.includes("'plan-failed':")) ?? '';
  assert.ok(planLine.length > 0);
  assert.doesNotMatch(planLine, /Nothing was deleted|ไม่มีข้อมูลถูกลบ/);
  const scheduleLine = appSource.split(/\r?\n/).find((line) => line.includes("'schedule-changed':")) ?? '';
  assert.ok(scheduleLine.length > 0);
  assert.doesNotMatch(scheduleLine, /before this run started|ก่อนเริ่มรอบนี้/);
  const overLimitLine = appSource.split(/\r?\n/).find((line) => line.includes("'over-limit':")) ?? '';
  assert.ok(overLimitLine.length > 0);
  assert.match(overLimitLine, /too many files/i);
  assert.match(overLimitLine, /total size/i);
  assert.match(overLimitLine, /ไฟล์มากเกินไป/);
  assert.match(overLimitLine, /ขนาดรวมเกินกำหนด/);
});

test('cross-chunk: scheduler retention preserves marker-protected packs and kept files', async () => {
  const fixture = await createFixture({ retentionDays: 1 });
  try {
    const capability = await fixtureCapability(fixture);
    const oldCreated = await createBotBackupPack({
      capability, homeRoot: fixture.botHome, botId: BOT_ID, botName: BOT_NAME,
      category: 'pre-change', reason: 'pre-change', backupId: 'oldpre0001',
      createdAt: '2026-11-01T00:00:00.000Z',
    });
    assert.equal(oldCreated.ok, true, JSON.stringify(oldCreated));
    let newCreated: Awaited<ReturnType<typeof createBotBackupPack>> | null = null;
    for (let index = 0; index < 7; index += 1) {
      const created = await createBotBackupPack({
        capability, homeRoot: fixture.botHome, botId: BOT_ID, botName: BOT_NAME,
        category: 'pre-change', reason: 'pre-change', backupId: `newpre000${index + 1}`,
        createdAt: `2026-12-${String(14 + index).padStart(2, '0')}T00:00:00.000Z`,
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      if (index === 0) newCreated = created;
    }
    assert.ok(newCreated && newCreated.ok);
    if (!oldCreated.ok || !newCreated || !newCreated.ok) return;
    const fileIndex = newCreated.manifest.files.findIndex((entry) => entry.path === 'notes.md');
    assert.ok(fileIndex >= 0);
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const agedTime = nowMs - 11 * 24 * 60 * 60 * 1000;
    const kept = addAgedKeptVersion(fixture.botHome, 'newpre0001', fileIndex, agedTime);
    const markerWrite = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'oldpre0001', manifestSha256: oldCreated.manifestSha256,
    });
    assert.equal(markerWrite.ok, true, JSON.stringify(markerWrite));
    const markerPath = markerPathFor(fixture);
    fs.writeFileSync(markerPath, '{broken', 'utf8');

    const unknownMarker = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const first = await unknownMarker.tick();
    assert.equal(first.ran, true, JSON.stringify(first));
    assert.equal(fs.existsSync(kept.absolute), true, 'unknown marker reference keeps the aged kept file');
    assert.equal(fs.existsSync(packDirectory(fixture.backupDir, 'pre-change', 'oldpre0001')), true);
    const firstRetention = getOabcBackupScheduleStatus().retention;
    assert.equal(firstRetention?.cleanerCode, 'ok');
    assert.equal(firstRetention?.pruneCode, 'ok');
    assert.equal(firstRetention?.cleanerDeletedCount, 0);
    assert.equal(firstRetention?.pruneDeletedCount, 0);

    fs.unlinkSync(markerPath);
    const validMarker = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'oldpre0001', manifestSha256: oldCreated.manifestSha256,
    });
    assert.equal(validMarker.ok, true, JSON.stringify(validMarker));
    const nextNowMs = localMs(2026, 12, 22, 3, 0);
    const marked = new OabcBackupScheduler({
      store: fixture.store, now: () => nextNowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const second = await marked.tick();
    assert.equal(second.ran, true, JSON.stringify(second));
    assert.equal(fs.existsSync(kept.absolute), true, 'marker-protected bot keeps its aged kept file');
    assert.equal(fs.existsSync(packDirectory(fixture.backupDir, 'pre-change', 'oldpre0001')), true);
    const secondRetention = getOabcBackupScheduleStatus().retention;
    assert.equal(secondRetention?.pruneDeletedCount, 0);
    assert.equal(secondRetention?.cleanerDeletedCount, 0);
  } finally {
    await disposeFixture(fixture);
  }
});

test('cross-chunk positive control: cleaner removes an aged kept version in its own setup', async () => {
  const fixture = await createFixture({ retentionDays: 1 });
  try {
    const pack = await createFixturePack(fixture, {
      category: 'pre-change', backupId: 'checkpt001', createdAt: '2026-12-01T03:00:00.000Z',
    });
    const fileIndex = pack.manifest.files.findIndex((entry) => entry.path === 'notes.md');
    assert.ok(fileIndex >= 0);
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const kept = addAgedKeptVersion(fixture.botHome, 'checkpt001', fileIndex, nowMs - 11 * 24 * 60 * 60 * 1000);
    const markerWrite = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpt001', manifestSha256: pack.manifestSha256,
    });
    assert.equal(markerWrite.ok, true, JSON.stringify(markerWrite));
    fs.unlinkSync(markerPathFor(fixture));
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(fs.existsSync(kept.absolute), false, 'cleaner removes the aged kept version');
    assert.equal(getOabcBackupScheduleStatus().retention?.cleanerDeletedCount, 1);
  } finally {
    await disposeFixture(fixture);
  }
});

test('cross-chunk positive control: prune removes a marker-cleared pack with no kept files in its own setup', async () => {
  const fixture = await createFixture({ retentionDays: 1 });
  try {
    const oldPack = await createFixturePack(fixture, {
      category: 'pre-change', backupId: 'oldpre0001', createdAt: '2026-11-01T00:00:00.000Z',
    });
    for (let index = 0; index < 7; index += 1) {
      await createFixturePack(fixture, {
        category: 'pre-change', backupId: `newpre000${index + 1}`,
        createdAt: `2026-12-${String(14 + index).padStart(2, '0')}T00:00:00.000Z`,
      });
    }
    const markerWrite = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'oldpre0001', manifestSha256: oldPack.manifestSha256,
    });
    assert.equal(markerWrite.ok, true, JSON.stringify(markerWrite));
    fs.unlinkSync(markerPathFor(fixture));
    const nowMs = localMs(2026, 12, 21, 3, 0);
    const scheduler = new OabcBackupScheduler({
      store: fixture.store, now: () => nowMs, cliRunner: fixture.cliRunner, approvedBotsRoot: fixture.botsRoot, sameDiskProbe: () => false,
    });
    const result = await scheduler.tick();
    assert.equal(result.ran, true, JSON.stringify(result));
    assert.equal(packDirectories(fixture.backupDir, 'pre-change').some((name) => name.endsWith('--oldpre0001')), false,
      'prune removes the unreferenced old pre-change pack');
    const retention = getOabcBackupScheduleStatus().retention;
    assert.equal(retention?.cleanerDeletedCount, 0);
    assert.ok(retention?.pruneDeleted.some((entry) => entry.backupId === 'oldpre0001'));
  } finally {
    await disposeFixture(fixture);
  }
});

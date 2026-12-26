import { afterEach, test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_TOOLS_FILE,
  SETTINGS_TOOLS_LOCK_FILE,
  TOOL_EXECUTION_SAFETY,
  createFileSettingsRepository,
  createNodeSettingsFileSystem,
  createSettingsBackup,
  createSettingsToolsService,
  defaultLocalSettings,
  exportPortableSettings,
  type CanonicalSettingsRepository,
  type GeneralSettings,
  type LocalSettingsV2,
  type MachineSettings,
  type NotificationSettings,
  type OrcaCapabilityCheckInput,
  type OrcaCapabilityIssueInput,
  type OrcaLocalReadCapabilityPort,
  type OrcaLocalReadSource,
  type OrcaReadCapability,
  type OrcaReadTopic,
  type SettingsAuthorizationContext,
  type SettingsAuthorizationPort,
  type SettingsFileSystem,
  type SettingsToolsEventEnvelope,
  type ToolPreferenceSettings,
} from './oabc-settings-tools';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const CONTEXT: SettingsAuthorizationContext = Object.freeze({
  ownerPc: true,
  sessionId: 'session-1',
  host: '127.0.0.1:3000',
  machineId: 'machine-1',
});

interface FakeClock {
  nowMs(): number;
  advance(ms: number): void;
}

function fakeClock(startMs = Date.UTC(2026, 11, 7, 9, 0, 0)): FakeClock {
  let now = startMs;
  return {
    nowMs: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function createAuth(expected: SettingsAuthorizationContext = CONTEXT): SettingsAuthorizationPort {
  return {
    authorize(input) {
      if (input.context.ownerPc !== true) return { ok: false, reason: 'not-owner-pc' };
      if (input.context.sessionId !== expected.sessionId) return { ok: false, reason: 'wrong-session' };
      if (input.context.host !== expected.host) return { ok: false, reason: 'wrong-host' };
      if (input.context.machineId !== expected.machineId) return { ok: false, reason: 'wrong-machine' };
      return { ok: true, actorId: 'owner-test' };
    },
  };
}

interface CapabilityOverrides {
  issue?: (input: OrcaCapabilityIssueInput) => OrcaReadCapability | null;
  check?: (input: OrcaCapabilityCheckInput) => boolean;
}

function defaultCapabilityCheck(input: OrcaCapabilityCheckInput): boolean {
  const value = input.capability;
  if (!value || typeof value !== 'object') return false;
  const capability = value as OrcaReadCapability;
  return capability.machineId === input.context.machineId
    && capability.sessionId === input.context.sessionId
    && capability.host === input.context.host
    && Array.isArray(capability.topics)
    && capability.topics.includes(input.topic)
    && input.nowMs <= capability.expiresAtMs;
}

function createCapability(overrides: CapabilityOverrides = {}): OrcaLocalReadCapabilityPort {
  return {
    issue(input) {
      if (overrides.issue) return overrides.issue(input);
      return {
        schemaVersion: 1,
        kind: 'orca-local-read',
        machineId: input.context.machineId ?? '',
        sessionId: input.context.sessionId ?? '',
        host: input.context.host ?? '',
        topics: [input.topic],
        issuedAtMs: input.nowMs,
        expiresAtMs: input.nowMs + 60_000,
      };
    },
    check(input) {
      return overrides.check ? overrides.check(input) : defaultCapabilityCheck(input);
    },
  };
}

type SourceHandler = (input: {
  topic: OrcaReadTopic;
  capability: OrcaReadCapability;
  nowMs: number;
}) => unknown | Promise<unknown>;

interface FakeSource {
  readonly port: OrcaLocalReadSource;
  readonly calls: Array<{ readonly topic: OrcaReadTopic; readonly nowMs: number }>;
  readonly writeCalls: number;
}

function createSource(handler: SourceHandler): FakeSource {
  const calls: Array<{ topic: OrcaReadTopic; nowMs: number }> = [];
  let writeCalls = 0;
  const port: OrcaLocalReadSource & { write(): void } = {
    async read(input) {
      calls.push({ topic: input.topic, nowMs: input.nowMs });
      return handler(input);
    },
    write() {
      writeCalls += 1;
    },
  };
  return {
    port,
    calls,
    get writeCalls() {
      return writeCalls;
    },
  };
}

interface FixtureOptions {
  readonly clock?: FakeClock;
  readonly authorization?: SettingsAuthorizationPort;
  readonly capability?: OrcaLocalReadCapabilityPort;
  readonly source?: FakeSource;
  readonly repository?: CanonicalSettingsRepository;
}

interface Fixture {
  readonly dir: string;
  readonly service: ReturnType<typeof createSettingsToolsService>;
  readonly source: FakeSource;
  readonly events: SettingsToolsEventEnvelope[];
  readonly clock: FakeClock;
  readonly repository: CanonicalSettingsRepository;
}

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const dir = await createSuiteTempDir('orca-settings-tools-');
  dirs.push(dir);
  const clock = options.clock ?? fakeClock();
  const source = options.source ?? createSource(() => ({}));
  const events: SettingsToolsEventEnvelope[] = [];
  const repository = options.repository ?? createFileSettingsRepository(dir);
  const service = createSettingsToolsService({
    authorization: options.authorization ?? createAuth(),
    orcaCapability: options.capability ?? createCapability(),
    orcaSource: source.port,
    repository,
    clock,
    events: {
      publish(event) {
        events.push(event);
      },
    },
  });
  return { dir, service, source, events, clock, repository };
}

function settings(overrides: {
  general?: Partial<GeneralSettings>;
  notifications?: Partial<NotificationSettings>;
  tools?: Partial<ToolPreferenceSettings>;
  machine?: MachineSettings;
} = {}): LocalSettingsV2 {
  const base = defaultLocalSettings();
  return {
    general: { ...base.general, ...overrides.general },
    notifications: { ...base.notifications, ...overrides.notifications },
    tools: { ...base.tools, ...overrides.tools },
    ...(overrides.machine ? { machine: overrides.machine } : {}),
  };
}

const DESTINATION_MACHINE: MachineSettings = {
  machineId: 'machine-destination',
  backupDir: 'C:\\OABC\\backups',
  installFolder: 'C:\\OABC\\app',
};

async function readSettingsFile(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, SETTINGS_TOOLS_FILE), 'utf8')) as Record<string, unknown>;
}

async function listTemporaryFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((entry) => entry.endsWith('.tmp'));
}

function canonicalFile(revision: number, theme: 'dark' | 'light') {
  return {
    schemaVersion: 2 as const,
    revision,
    updatedAt: '2026-12-07T09:00:00.000Z',
    settings: settings({ general: { theme } }),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Gated Orca reads
// ---------------------------------------------------------------------------

test('Orca reads deny a missing owner-PC capability and never touch the source', async () => {
  const fixture = await createFixture({ capability: createCapability({ issue: () => null }) });

  const denied = await fixture.service.readOrca('quota', CONTEXT);
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.code, 'DENIED');
    assert.equal(denied.reason, 'capability-denied');
    assert.equal(denied.status, 'denied');
    assert.equal(denied.data, null);
  }
  assert.equal(fixture.source.calls.length, 0);
  assert.deepEqual(await readdir(fixture.dir), []);
  assert.deepEqual(fixture.events.map((event) => event.status), ['denied']);
});

test('Orca reads reject a wrong session, wrong host, wrong machine and expired capability', async () => {
  const fixture = await createFixture();
  const wrongSession = await fixture.service.readOrca('accounts', { ...CONTEXT, sessionId: 'session-2' });
  const wrongHost = await fixture.service.readOrca('accounts', { ...CONTEXT, host: '10.0.0.1:3000' });
  const wrongMachine = await fixture.service.readOrca('accounts', { ...CONTEXT, machineId: 'machine-2' });
  const noOwner = await fixture.service.readOrca('accounts', { ...CONTEXT, ownerPc: false });

  for (const result of [wrongSession, wrongHost, wrongMachine, noOwner]) {
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'DENIED');
  }
  assert.equal(fixture.source.calls.length, 0);

  const expiredFixture = await createFixture({
    capability: createCapability({
      issue: (input) => ({
        schemaVersion: 1,
        kind: 'orca-local-read',
        machineId: input.context.machineId ?? '',
        sessionId: input.context.sessionId ?? '',
        host: input.context.host ?? '',
        topics: [input.topic],
        issuedAtMs: input.nowMs - 120_000,
        expiresAtMs: input.nowMs - 1,
      }),
    }),
  });
  const expired = await expiredFixture.service.readOrca('accounts', CONTEXT);
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, 'capability-denied');
  assert.equal(expiredFixture.source.calls.length, 0);
});

test('a failed capability check is denied even when the source would answer', async () => {
  const fixture = await createFixture({ capability: createCapability({ check: () => false }) });
  const result = await fixture.service.readOrca('tools', CONTEXT);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'capability-denied');
  assert.equal(fixture.source.calls.length, 0);
});

test('a successful Orca read keeps source/time and later failures return an explicit stale snapshot', async () => {
  const clock = fakeClock();
  let fail = false;
  const fixture = await createFixture({
    clock,
    source: createSource(() => {
      if (fail) throw new Error('upstream unavailable');
      return { accounts: [{ id: 'acct-1', state: 'available' }] };
    }),
  });

  const fresh = await fixture.service.readOrca('accounts', CONTEXT);
  assert.equal(fresh.ok, true);
  if (!fresh.ok) return;
  assert.equal(fresh.snapshot.status, 'fresh');
  assert.equal(fresh.snapshot.source, 'orca-local-read');
  assert.equal(fresh.snapshot.observedAt, '2026-12-07T09:00:00.000Z');
  assert.equal(fresh.snapshot.staleReason, null);
  assert.deepEqual(fresh.snapshot.data, { accounts: [{ id: 'acct-1', state: 'available' }] });

  clock.advance(1_500);
  fail = true;
  const stale = await fixture.service.readOrca('accounts', CONTEXT);
  assert.equal(stale.ok, true);
  if (!stale.ok) return;
  assert.equal(stale.snapshot.status, 'stale');
  assert.equal(stale.snapshot.staleReason, 'source-unavailable');
  assert.equal(stale.snapshot.observedAt, '2026-12-07T09:00:00.000Z');
  assert.equal(stale.snapshot.attemptedAt, '2026-12-07T09:00:01.500Z');
  assert.deepEqual(stale.snapshot.data, { accounts: [{ id: 'acct-1', state: 'available' }] });

  const noCache = await fixture.service.readOrca('quota', CONTEXT);
  assert.equal(noCache.ok, false);
  if (!noCache.ok) {
    assert.equal(noCache.code, 'SOURCE_UNAVAILABLE');
    assert.equal(noCache.status, 'error');
  }
});

test('Orca snapshots scrub credentials, tokens, answers, free text and raw logs', async () => {
  const fixture = await createFixture({
    source: createSource(() => ({
      accounts: [{
        id: 'acct-1',
        state: 'available',
        safe: 'kept',
        password: 'hunter2',
        token: `ghp_${'a'.repeat(30)}`,
        nested: {
          sessionId: 'session-secret',
          answer: 'yes please',
          freeText: 'private owner words',
          safe: 'inner-kept',
        },
      }],
      note: `Bearer ${'b'.repeat(30)}`,
      logs: ['raw line'],
      message: 'private message',
      catalog: { tools: ['safe-tool'] },
      quota: { fiveHour: 10, weekly: 20 },
    })),
  });

  const result = await fixture.service.readOrca('accounts', CONTEXT);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const serialized = JSON.stringify(result.snapshot.data);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('ghp_'), false);
  assert.equal(serialized.includes('session-secret'), false);
  assert.equal(serialized.includes('yes please'), false);
  assert.equal(serialized.includes('private owner words'), false);
  assert.equal(serialized.includes('raw line'), false);
  assert.equal(serialized.includes('private message'), false);
  assert.equal(serialized.includes('acct-1'), true);
  assert.equal(serialized.includes('inner-kept'), true);
  assert.equal(serialized.includes('safe-tool'), true);
  assert.equal(serialized.includes('[redacted]'), true);
});

test('the module imports no shell or network boundary', async () => {
  const source = await readFile('src/oabc-settings-tools.ts', 'utf8');
  for (const forbidden of [
    'node:child_process',
    'node:http',
    'node:https',
    'node:net',
    'node:tls',
    'node:dgram',
    'fetch(',
  ]) {
    assert.equal(source.includes(forbidden), false, `unexpected boundary: ${forbidden}`);
  }
});

test('tool state stays read-only and read operations create no files or upstream writes', async () => {
  const fixture = await createFixture({ source: createSource(() => ({ scheduled: [] })) });

  const read = await fixture.service.readSettings(CONTEXT);
  assert.equal(read.ok, true);
  const tool = await fixture.service.readToolState(CONTEXT);
  assert.equal(tool.safety, TOOL_EXECUTION_SAFETY);
  assert.equal(tool.safety.mode, 'read-only');
  assert.equal(tool.safety.dispatch, false);
  assert.equal(tool.safety.run, false);
  assert.equal(tool.safety.destructive, false);
  assert.equal(tool.safety.remote, false);
  assert.equal(tool.read.ok, true);
  assert.equal(fixture.source.writeCalls, 0);
  assert.deepEqual(await readdir(fixture.dir), []);
});

// ---------------------------------------------------------------------------
// Settings validation, migration and CAS
// ---------------------------------------------------------------------------

test('settings schema 1 is migrated on read without writing the file', async () => {
  const fixture = await createFixture();
  const legacy = {
    schemaVersion: 1,
    revision: 4,
    updatedAt: '2026-01-01T00:00:00.000Z',
    language: 'th',
    theme: 'dark',
    startWithWindows: false,
    notifications: { backupFailure: false },
    tools: { defaultTimeoutSeconds: 120, confirmDestructive: false },
    machine: {
      machineId: 'machine-legacy',
      backupDir: 'C:\\Legacy\\backups',
      installFolder: 'C:\\Legacy\\app',
    },
  };
  await writeFile(path.join(fixture.dir, SETTINGS_TOOLS_FILE), JSON.stringify(legacy, null, 2), 'utf8');

  const read = await fixture.service.readSettings(CONTEXT);
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.migratedFrom, 1);
  assert.equal(read.needsMigration, true);
  assert.equal(read.revision, 4);
  assert.equal(read.settings.general.language, 'th');
  assert.equal(read.settings.general.theme, 'dark');
  assert.equal(read.settings.general.startWithWindows, false);
  assert.equal(read.settings.notifications.backupFailure, false);
  assert.equal(read.settings.notifications.quotaStop, true);
  assert.equal(read.settings.tools.defaultTimeoutSeconds, 120);
  assert.equal(read.settings.tools.scheduledExecution, 'read-only');
  assert.deepEqual(read.settings.machine, legacy.machine);

  const unchanged = await readSettingsFile(fixture.dir);
  assert.equal(unchanged.schemaVersion, 1);

  const saved = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: read.revision,
    settings: read.settings,
  });
  assert.equal(saved.ok, true);
  if (!saved.ok) return;
  assert.equal(saved.revision, 5);
  const migrated = await readSettingsFile(fixture.dir);
  assert.equal(migrated.schemaVersion, SETTINGS_SCHEMA_VERSION);
});

test('settings writer rejects invalid input, secret fields and execution state without writing', async () => {
  const fixture = await createFixture();
  const base = settings();
  const invalidInputs: unknown[] = [
    { ...base, general: { ...base.general, language: 'fr' } },
    { ...base, extra: true },
    { ...base, password: 'hunter2hunter2' },
    { ...base, tools: { ...base.tools, scheduledExecution: 'dispatch' } },
    {
      ...base,
      machine: {
        machineId: 'machine-1',
        backupDir: '\\\\server\\share',
        installFolder: 'C:\\OABC\\app',
      },
    },
    { ...base, notifications: { ...base.notifications, token: 'abc' } },
  ];

  for (const settingsInput of invalidInputs) {
    const result = await fixture.service.saveSettings({
      context: CONTEXT,
      expectedRevision: 0,
      settings: settingsInput,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'INVALID_INPUT');
  }
  assert.deepEqual(await readdir(fixture.dir), []);
});

test('settings save blocks a stale base revision and never overwrites the newer file', async () => {
  const fixture = await createFixture();
  const first = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'dark' } }),
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.revision, 1);

  const stale = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'light' } }),
  });
  assert.equal(stale.ok, false);
  if (stale.ok) return;
  assert.equal(stale.code, 'REVISION_CONFLICT');
  assert.equal(stale.currentRevision, 1);
  assert.equal(stale.conflict?.baseRevision, 0);
  assert.equal(stale.conflict?.currentRevision, 1);
  assert.equal(stale.conflict?.currentSettings.general.theme, 'dark');
  assert.deepEqual(stale.conflict?.allowedActions, ['reload', 'merge']);
  assert.equal(stale.conflict?.resolution, 'required');

  const file = await readSettingsFile(fixture.dir);
  assert.equal(file.revision, 1);
  assert.equal((file.settings as LocalSettingsV2).general.theme, 'dark');
});

test('explicit reload and explicit field merge represent conflict resolution without silent overwrite', async () => {
  const fixture = await createFixture();
  const first = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'dark' } }),
  });
  assert.equal(first.ok, true);

  const draft = settings({ general: { theme: 'light', language: 'th' } });
  const reload = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: draft,
    conflictAction: 'reload',
  });
  assert.equal(reload.ok, false);
  if (reload.ok) return;
  assert.equal(reload.code, 'REVISION_CONFLICT');
  assert.equal(reload.conflict?.resolution, 'reload');
  assert.equal((await readSettingsFile(fixture.dir)).revision, 1);

  const merged = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: draft,
    conflictAction: 'merge',
    dirtyPaths: ['general.language'],
  });
  assert.equal(merged.ok, true);
  if (!merged.ok) return;
  assert.equal(merged.revision, 2);
  assert.equal(merged.conflictResolved, 'merge');
  assert.equal(merged.settings.general.language, 'th');
  assert.equal(merged.settings.general.theme, 'dark');

  const file = await readSettingsFile(fixture.dir);
  assert.equal(file.revision, 2);
  assert.equal((file.settings as LocalSettingsV2).general.theme, 'dark');
  assert.equal((file.settings as LocalSettingsV2).general.language, 'th');
});

test('portable import and restore preserve destination machine values and reject secrets', async () => {
  const fixture = await createFixture();
  const seeded = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ machine: DESTINATION_MACHINE }),
  });
  assert.equal(seeded.ok, true);
  if (!seeded.ok) return;

  const portable = exportPortableSettings(settings({
    general: { language: 'th', theme: 'light' },
    notifications: { needsYou: true },
  }));
  const imported = await fixture.service.importSettings({
    context: CONTEXT,
    expectedRevision: 1,
    portable,
  });
  assert.equal(imported.ok, true);
  if (!imported.ok) return;
  assert.deepEqual(imported.preserved, ['machine']);
  assert.deepEqual(imported.settings.machine, DESTINATION_MACHINE);
  assert.equal(imported.settings.general.language, 'th');
  assert.equal(imported.settings.notifications.needsYou, true);

  const withMachine = await fixture.service.importSettings({
    context: CONTEXT,
    expectedRevision: 2,
    portable: {
      schemaVersion: 1,
      sections: {
        ...portable.sections,
        machine: { ...DESTINATION_MACHINE, machineId: 'machine-imported' },
      },
    },
  });
  assert.equal(withMachine.ok, false);
  if (!withMachine.ok) assert.equal(withMachine.code, 'INVALID_INPUT');

  const withSecret = await fixture.service.importSettings({
    context: CONTEXT,
    expectedRevision: 2,
    portable: {
      schemaVersion: 1,
      sections: {
        general: { ...settings().general, token: 'secret-token' },
      },
    },
  });
  assert.equal(withSecret.ok, false);
  if (!withSecret.ok) assert.equal(withSecret.code, 'INVALID_INPUT');

  const backup = createSettingsBackup(
    settings({
      general: { theme: 'system' },
      machine: { ...DESTINATION_MACHINE, machineId: 'machine-from-backup' },
    }),
    '2026-12-07T09:00:00.000Z',
  );
  const restored = await fixture.service.restoreSettings({
    context: CONTEXT,
    expectedRevision: 2,
    backup,
  });
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.deepEqual(restored.preserved, ['machine']);
  assert.deepEqual(restored.settings.machine, DESTINATION_MACHINE);
  assert.equal(restored.settings.general.theme, 'system');

  const raw = JSON.stringify(await readSettingsFile(fixture.dir));
  assert.equal(raw.includes('secret-token'), false);
  assert.equal(raw.includes('machine-from-backup'), false);
  assert.equal(raw.includes('password'), false);
});

test('atomic replace failure keeps the original file and a later retry recovers', async () => {
  const fixture = await createFixture();
  const first = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'dark' } }),
  });
  assert.equal(first.ok, true);

  const baseFileSystem = createNodeSettingsFileSystem();
  let failNextRename = true;
  const faultyFileSystem: SettingsFileSystem = {
    ...baseFileSystem,
    async rename(from, to) {
      if (failNextRename) {
        failNextRename = false;
        throw new Error('injected rename failure');
      }
      return baseFileSystem.rename(from, to);
    },
  };
  const faultyRepository = createFileSettingsRepository(fixture.dir, { fileSystem: faultyFileSystem });
  const faultyService = createSettingsToolsService({
    authorization: createAuth(),
    orcaCapability: createCapability(),
    orcaSource: createSource(() => ({})).port,
    repository: faultyRepository,
    clock: fakeClock(),
    events: { publish() {} },
  });

  const failed = await faultyService.saveSettings({
    context: CONTEXT,
    expectedRevision: 1,
    settings: settings({ general: { theme: 'light' } }),
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, 'WRITE_FAILED');

  const afterFailure = await readSettingsFile(fixture.dir);
  assert.equal(afterFailure.revision, 1);
  assert.equal((afterFailure.settings as LocalSettingsV2).general.theme, 'dark');
  assert.deepEqual(await listTemporaryFiles(fixture.dir), []);

  const retried = await faultyService.saveSettings({
    context: CONTEXT,
    expectedRevision: 1,
    settings: settings({ general: { theme: 'light' } }),
  });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  assert.equal(retried.revision, 2);
  const recovered = await readSettingsFile(fixture.dir);
  assert.equal(recovered.revision, 2);
  assert.equal((recovered.settings as LocalSettingsV2).general.theme, 'light');
});

test('a slow live writer holds its lock and a concurrent second writer fails closed without reaping it', async () => {
  const dir = await createSuiteTempDir('orca-settings-tools-');
  dirs.push(dir);
  const settingsPath = path.join(dir, SETTINGS_TOOLS_FILE);
  const lockPath = path.join(dir, SETTINGS_TOOLS_LOCK_FILE);
  const started = deferred();
  const resume = deferred();
  let blocked = false;
  const base = createNodeSettingsFileSystem();
  const slowFileSystem: SettingsFileSystem = {
    ...base,
    async readFile(file) {
      if (!blocked && file === settingsPath) {
        blocked = true;
        started.resolve();
        await resume.promise;
      }
      return base.readFile(file);
    },
  };
  const slowRepository = createFileSettingsRepository(dir, { fileSystem: slowFileSystem });
  const secondRepository = createFileSettingsRepository(dir);

  const slowWrite = slowRepository.write({ expectedRevision: 0, file: canonicalFile(1, 'dark') });
  await started.promise;

  const heldLock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(typeof heldLock.token, 'string');

  const second = await secondRepository.write({ expectedRevision: 0, file: canonicalFile(1, 'light') });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, 'LOCK_HELD');

  const stillHeld = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(stillHeld.token, heldLock.token);
  assert.equal(await fileExists(settingsPath), false);

  resume.resolve();
  const first = await slowWrite;
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.revision, 1);

  const published = await readSettingsFile(dir);
  assert.equal(published.revision, 1);
  assert.equal((published.settings as LocalSettingsV2).general.theme, 'dark');
  assert.equal(await fileExists(lockPath), false);
});

test('a leftover lock older than any former stale threshold fails closed and is preserved', async () => {
  const fixture = await createFixture();
  const lockPath = path.join(fixture.dir, SETTINGS_TOOLS_LOCK_FILE);
  const leftover = JSON.stringify({
    schemaVersion: 1,
    token: 'leftover-token',
    pid: process.pid,
    createdAt: Date.now() - 24 * 60 * 60 * 1000,
  });
  await writeFile(lockPath, leftover, 'utf8');

  const result = await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'dark' } }),
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'LOCK_HELD');
    assert.equal(result.reason, 'lock_held');
    assert.match(result.message, /manual lock recovery/);
  }

  assert.equal(await readFile(lockPath, 'utf8'), leftover);
  assert.deepEqual(await readdir(fixture.dir), [SETTINGS_TOOLS_LOCK_FILE]);
  const lastEvent = fixture.events.at(-1);
  assert.equal(lastEvent?.status, 'error');
  assert.equal(lastEvent?.reason, 'lock_held');
});

test('release preserves a replacement lock that no longer matches this writer token', async () => {
  const dir = await createSuiteTempDir('orca-settings-tools-');
  dirs.push(dir);
  const settingsPath = path.join(dir, SETTINGS_TOOLS_FILE);
  const lockPath = path.join(dir, SETTINGS_TOOLS_LOCK_FILE);
  const base = createNodeSettingsFileSystem();
  let replaced = false;
  const replacingFileSystem: SettingsFileSystem = {
    ...base,
    async rename(from, to) {
      await base.rename(from, to);
      if (!replaced && to === settingsPath) {
        replaced = true;
        await base.unlink(lockPath);
        await base.writeFile(
          lockPath,
          JSON.stringify({
            schemaVersion: 1,
            token: 'replacement-token',
            pid: process.pid,
            createdAt: Date.now(),
          }),
          { encoding: 'utf8', flag: 'wx' },
        );
      }
    },
  };
  const repository = createFileSettingsRepository(dir, { fileSystem: replacingFileSystem });

  const written = await repository.write({ expectedRevision: 0, file: canonicalFile(1, 'dark') });
  assert.equal(written.ok, true);
  if (written.ok) assert.equal(written.lockRelease, 'foreign-lock-preserved');
  assert.equal(replaced, true);

  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(lock.token, 'replacement-token');
  assert.deepEqual((await readdir(dir)).filter((entry) => entry.includes('.release-')), []);
  const published = await readSettingsFile(dir);
  assert.equal(published.revision, 1);
  assert.equal((published.settings as LocalSettingsV2).general.theme, 'dark');
});

test('release claims the lock before deleting it and preserves a replacement installed after the ownership check', async () => {
  const dir = await createSuiteTempDir('orca-settings-tools-');
  dirs.push(dir);
  const lockPath = path.join(dir, SETTINGS_TOOLS_LOCK_FILE);
  const base = createNodeSettingsFileSystem();
  let replaced = false;
  const replacingFileSystem: SettingsFileSystem = {
    ...base,
    async claimForRelease(file, claimPath) {
      if (!replaced) {
        // Deterministic hook: the release ownership read has already passed, so
        // simulate a non-conforming writer replacing the stable lock object
        // immediately before the claim moves it. The old owner must never
        // delete this replacement.
        replaced = true;
        await base.unlink(file);
        await base.writeFile(
          file,
          JSON.stringify({
            schemaVersion: 1,
            token: 'replacement-token',
            pid: process.pid,
            createdAt: Date.now(),
          }),
          { encoding: 'utf8', flag: 'wx' },
        );
      }
      assert.equal(typeof base.claimForRelease, 'function');
      return base.claimForRelease!(file, claimPath);
    },
  };
  const repository = createFileSettingsRepository(dir, { fileSystem: replacingFileSystem });

  const written = await repository.write({ expectedRevision: 0, file: canonicalFile(1, 'dark') });
  assert.equal(written.ok, true);
  if (written.ok) assert.equal(written.lockRelease, 'foreign-lock-preserved');
  assert.equal(replaced, true);

  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(lock.token, 'replacement-token');
  assert.deepEqual((await readdir(dir)).filter((entry) => entry.includes('.release-')), []);
  const published = await readSettingsFile(dir);
  assert.equal(published.revision, 1);
  assert.equal((published.settings as LocalSettingsV2).general.theme, 'dark');

  const blocked = await repository.write({ expectedRevision: 1, file: canonicalFile(2, 'light') });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'LOCK_HELD');
});

test('a provider without an atomic release claim leaves the lock untouched and reports LOCK_HELD', async () => {
  const dir = await createSuiteTempDir('orca-settings-tools-');
  dirs.push(dir);
  const lockPath = path.join(dir, SETTINGS_TOOLS_LOCK_FILE);
  const base = createNodeSettingsFileSystem();
  const { claimForRelease: _omitted, ...withoutClaim } = base;
  const repository = createFileSettingsRepository(dir, { fileSystem: withoutClaim });

  const written = await repository.write({ expectedRevision: 0, file: canonicalFile(1, 'dark') });
  assert.equal(written.ok, false);
  if (!written.ok) {
    assert.equal(written.code, 'LOCK_HELD');
    assert.match(written.message, /settings were published/);
    assert.match(written.message, /manual lock recovery/);
  }

  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(typeof lock.token, 'string');
  assert.deepEqual((await readdir(dir)).filter((entry) => entry.includes('.release-')), []);

  const blocked = await repository.write({ expectedRevision: 1, file: canonicalFile(2, 'light') });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'LOCK_HELD');
});

test('a displaced lock that cannot be restored fails closed and preserves both objects', async () => {
  const dir = await createSuiteTempDir('orca-settings-tools-');
  dirs.push(dir);
  const lockPath = path.join(dir, SETTINGS_TOOLS_LOCK_FILE);
  const base = createNodeSettingsFileSystem();
  const replacement = JSON.stringify({
    schemaVersion: 1,
    token: 'replacement-token',
    pid: process.pid,
    createdAt: Date.now(),
  });
  const obstacle = JSON.stringify({
    schemaVersion: 1,
    token: 'newer-token',
    pid: process.pid,
    createdAt: Date.now(),
  });
  let armed = false;
  const fileSystem: SettingsFileSystem = {
    ...base,
    async claimForRelease(file, claimPath) {
      await base.unlink(file);
      await base.writeFile(file, replacement, { encoding: 'utf8', flag: 'wx' });
      armed = true;
      return base.claimForRelease!(file, claimPath);
    },
    async writeFile(file, data, options) {
      if (armed && file === lockPath && options.flag === 'wx') {
        await base.writeFile(file, obstacle, { encoding: 'utf8', flag: 'wx' });
      }
      return base.writeFile(file, data, options);
    },
  };
  const repository = createFileSettingsRepository(dir, { fileSystem });

  const written = await repository.write({ expectedRevision: 0, file: canonicalFile(1, 'dark') });
  assert.equal(written.ok, false);
  if (!written.ok) {
    assert.equal(written.code, 'LOCK_HELD');
    assert.match(written.message, /lock evidence was preserved/);
    assert.match(written.message, /manual lock recovery/);
  }

  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(lock.token, 'newer-token');
  const claims = (await readdir(dir)).filter((entry) => entry.includes('.release-'));
  assert.equal(claims.length, 1);
  assert.equal(await readFile(path.join(dir, claims[0]), 'utf8'), replacement);
  const published = await readSettingsFile(dir);
  assert.equal(published.revision, 1);
});

// ---------------------------------------------------------------------------
// Event envelope
// ---------------------------------------------------------------------------

test('event envelopes are generic redacted records with no payload, paths or session values', async () => {
  const fixture = await createFixture({
    source: createSource(() => ({
      accounts: [{ id: 'acct-1', state: 'available', password: 'hunter2' }],
    })),
  });
  await fixture.service.readSettings(CONTEXT);
  await fixture.service.readOrca('accounts', CONTEXT);
  await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'dark' } }),
  });
  await fixture.service.saveSettings({
    context: CONTEXT,
    expectedRevision: 0,
    settings: settings({ general: { theme: 'light' } }),
  });

  assert.ok(fixture.events.length >= 4);
  for (const event of fixture.events) {
    assert.deepEqual(Object.keys(event).sort(), [
      'actor',
      'at',
      'eventId',
      'kind',
      'reason',
      'revision',
      'schemaVersion',
      'status',
    ]);
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes(CONTEXT.sessionId as string), false);
    assert.equal(serialized.includes(CONTEXT.host as string), false);
    assert.equal(serialized.includes('hunter2'), false);
    assert.equal(serialized.includes('acct-1'), false);
    assert.equal(serialized.includes('dark'), false);
  }
});

// OABC P3 chunk 1A · live read-only snapshot + SSE change feed.
//
// Every test uses a throwaway DATA_DIR and a fake CLI runner that only answers
// the read-only bot list. Any attempt to spawn Tailscale/Cloudflare fails the
// runner, which proves the snapshot service never touches the host.

import { afterEach, test } from 'node:test';
import { saveProfileForFixture } from './store-test-support';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServerV2 } from './server-v2';
import { OabcLiveReadService, opaqueDisplayId, safeOwnerDisplayNameCandidate, sessionStreamIdentity } from './oabc-live-read';
import { isContainedPath, listContainedDirectory } from './path-containment';
import { handleOabcEvents } from './routes';
import { defaultProfile, Store } from './store';
import type { CliRunner } from './adapters/orca-cli';

const PASSWORD = 'oabc-live-read-pass-1';
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createReadOnlyRunner(): CliRunner {
  return async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              { id: 'bot-a', name: 'Alpha', agent: 'opencode', paused: false, specialty: 'development' },
              { id: 'bot-b', name: 'Beta', agent: 'codex', paused: true },
            ],
          },
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command in snapshot test: ${file}`);
  };
}

async function tempStore(): Promise<Store> {
  const dir = await createSuiteTempDir('orca-console-oabc-live-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  return store;
}

async function start(store: Store): Promise<{ base: string; port: number }> {
  const server = createServerV2(store, {
    publicDir: path.resolve('public'),
    cliRunner: createReadOnlyRunner(),
    oabcPollMs: 25,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { base: `http://127.0.0.1:${address.port}`, port: address.port };
}

async function setupPassword(base: string): Promise<string> {
  const response = await fetch(`${base}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0];
}

async function getSnapshot(base: string, cookie: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  return { status: response.status, body: await response.json() };
}

test('GET /api/oabc/snapshot rejects an unauthenticated request', async () => {
  const store = await tempStore();
  const { base } = await start(store);
  const response = await fetch(`${base}/api/oabc/snapshot`);
  assert.equal(response.status, 401);
  await response.text();
});

test('authenticated snapshot reflects real DATA_DIR changes without a server restart', async () => {
  const store = await tempStore();
  const { base } = await start(store);
  const cookie = await setupPassword(base);

  const first = await getSnapshot(base, cookie);
  assert.equal(first.status, 200);
  assert.equal(first.body.schemaVersion, 1);
  assert.equal(first.body.source, 'live-read-only');
  assert.ok(Number.isInteger(first.body.revision) && first.body.revision >= 1);
  assert.equal(typeof first.body.observedAt, 'string');
  assert.equal(first.body.bots.length, 2, 'the read-only bot list is included');
  assert.equal(first.body.home.bots.length, 2, 'Home bot status is populated from the same safe read-only list');
  assert.deepEqual(
    first.body.home.bots.map((bot: any) => bot.name),
    ['Alpha', 'Beta'],
    'P2: the signed-in owner on the PC sees the real bot display names',
  );
  assert.match(first.body.home.bots[0].id, /^bot_[a-f0-9]{8}$/);
  assert.doesNotMatch(JSON.stringify(first.body.bots), /"bot-a"|"bot-b"/, 'raw bot IDs stay hidden');
  assert.deepEqual(first.body.home.bots.map((bot: any) => bot.status), ['working', 'waiting']);
  assert.equal(first.body.remoteAccessSummary.mode, 'off');
  assert.equal(first.body.remoteAccessSummary.configuredMode, 'off');
  assert.equal(first.body.remoteAccessSummary.active, false);
  assert.equal(first.body.remoteAccessSummary.runtimeStatus, 'inactive');
  assert.equal(first.body.remoteAccessSummary.canManage, false);
  assert.equal(first.body.home.state, 'ready');

  // Simulate a bot/mobile process writing a profile straight into DATA_DIR.
  const profilesBefore = first.body.home.counts.profiles;
  await saveProfileForFixture(store, defaultProfile('Live profile', {}));
  const afterProfile = await getSnapshot(base, cookie);
  assert.equal(afterProfile.body.home.counts.profiles, profilesBefore + 1);
  assert.ok(afterProfile.body.revision > first.body.revision, 'revision advances after a profile change');

  // A mobile or bot process drops a project binding file directly.
  await writeFile(
    path.join(store.root, 'project-bindings.json'),
    JSON.stringify({ schemaVersion: 1, revision: 3, bindings: [{ machineId: 'machine-1', projectId: 'project-1', profileId: null }] }, null, 2),
    'utf8',
  );
  const afterBinding = await getSnapshot(base, cookie);
  assert.ok(afterBinding.body.revision > afterProfile.body.revision);
  assert.equal(afterBinding.body.projects.length, 1);
  assert.equal(afterBinding.body.projects[0].machineId, opaqueDisplayId('machine-1', 'mach'));
  assert.equal(afterBinding.body.projects[0].projectId, opaqueDisplayId('project-1', 'proj'));
  assert.doesNotMatch(JSON.stringify(afterBinding.body.projects), /machine-1|project-1/);
  assert.equal(afterBinding.body.projects[0].hasPrivateRoot, false);

  // Departments config changes are visible and appear in history.
  await writeFile(
    path.join(store.root, 'departments-config.json'),
    JSON.stringify({ version: 1, hidden: [], overrides: {}, custom: [{ key: 'systems', label: 'Systems' }] }, null, 2),
    'utf8',
  );
  const afterDepartments = await getSnapshot(base, cookie);
  assert.ok(afterDepartments.body.revision > afterBinding.body.revision);
  assert.ok(afterDepartments.body.home.counts.departments >= 1);
  assert.ok(afterDepartments.body.history.some((entry: any) => entry.resource === 'departments-config.json'));

  // Simulate a remote-access settings change from the existing console.
  const settings = await store.getSettings();
  await store.saveSettings({
    remoteAccess: {
      ...settings.remoteAccess,
      mode: 'tailscale-serve',
      tailscaleServe: { url: 'https://oabc-live-test.example.ts.net' },
    },
  });
  const afterRemote = await getSnapshot(base, cookie);
  assert.ok(afterRemote.body.revision > afterDepartments.body.revision);
  assert.equal(afterRemote.body.remoteAccessSummary.mode, 'tailscale-serve');
  assert.equal(afterRemote.body.remoteAccessSummary.configuredMode, 'tailscale-serve');
  // A configured mode is not proof the tunnel is running: the read-only
  // service never invokes Tailscale, so runtime status must stay unknown.
  assert.equal(afterRemote.body.remoteAccessSummary.active, null);
  assert.equal(afterRemote.body.remoteAccessSummary.runtimeStatus, 'unknown');
  assert.equal(afterRemote.body.remoteAccessSummary.url, 'https://oabc-live-test.example.ts.net');
});

async function writeSundayQuotaFixture(store: Store, fiveHourUsedPercent: number): Promise<{ readings: string; thresholds: string; options: string }> {
  const sunday = path.join(store.root, 'sunday');
  const readings = path.join(sunday, 'readings', 'latest.json');
  const thresholds = path.join(sunday, 'thresholds.json');
  const options = path.join(sunday, 'departments.json');
  await mkdir(path.join(sunday, 'readings'), { recursive: true });
  await writeFile(options, JSON.stringify({ departments: {} }), 'utf8');
  await writeFile(thresholds, JSON.stringify({
    version: 2,
    reserveProvider: 'claude',
    gates: {
      stop: { fiveHour: 90, weekly: 95, monthly: 98, exhausted: 100 },
      reserve: { fiveHour: 65, weekly: 75 },
      highFiveHour: 50,
    },
    maxCacheAgeMinutes: 15,
    antigravityPools: { flash: 'Gemini Models' },
    zeroPercentWithoutResetIsUnknown: true,
  }), 'utf8');
  await writeFile(readings, JSON.stringify({
    schema: 'quota-check/1',
    runAtUtc: new Date().toISOString(),
    providers: [{
      key: 'claude',
      windows: {
        fiveHour: { usedPercent: fiveHourUsedPercent, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 },
        weekly: { usedPercent: 12, windowMinutes: 10_080, resetsAt: Date.now() + 86_400_000 },
      },
    }],
  }), 'utf8');
  await store.saveSettings({ optionsPath: options, sundayThresholdsPath: thresholds, sundayLatestReadingPath: readings });
  return { readings, thresholds, options };
}

test('P1: a Sunday readings-only change moves the snapshot revision and the projected quota value', async () => {
  const store = await tempStore();
  const fixture = await writeSundayQuotaFixture(store, 39);
  const service = new OabcLiveReadService(store, { cliRunner: createReadOnlyRunner(), pollMs: 0 });
  await service.start();
  const changes: Array<{ revision: number }> = [];
  service.subscribe((change) => changes.push(change));
  try {
    const first = await service.readSnapshot();
    assert.equal(first.home.quota[0].fiveHourUsedPercent, 39);

    // Only the readings file changes (no DATA_DIR write): a bot/mobile writer.
    await writeFile(fixture.readings, JSON.stringify({
      schema: 'quota-check/1',
      runAtUtc: new Date().toISOString(),
      providers: [{
        key: 'claude',
        windows: {
          fiveHour: { usedPercent: 40, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 },
          weekly: { usedPercent: 12, windowMinutes: 10_080, resetsAt: Date.now() + 86_400_000 },
        },
      }],
    }), 'utf8');
    // Make the metadata change unambiguous on filesystems with coarse mtime.
    const future = new Date(Date.now() + 5_000);
    await fsp.utimes(fixture.readings, future, future);

    const moved = await service.refresh();
    assert.equal(moved, true, 'a readings-only write must move the OABC revision');
    assert.ok(changes.length >= 1, 'an SSE subscriber receives the readings-only change');

    const second = await service.readSnapshot();
    assert.ok(second.revision > first.revision, 'the snapshot revision advances');
    assert.equal(second.home.quota[0].fiveHourUsedPercent, 40, 'the new projected (opaque) quota value is in the snapshot');
    assert.equal(JSON.stringify(second).includes('flash'), false, 'the raw pool id never serializes');
  } finally {
    service.stop();
  }
});

test('P2: owner snapshot shows a real name but scrubs an embedded pool id', async () => {
  const store = await tempStore();
  await writeSundayQuotaFixture(store, 10);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { bots: [{ id: 'bot-id-scrub', name: 'Friday flash', agent: 'opencode', paused: false }] },
        }),
        stderr: '',
      };
    }
    throw new Error('unexpected command');
  };
  const server = createServerV2(store, { publicDir: path.resolve('public'), cliRunner: runner, oabcPollMs: 0 });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const cookie = await setupPassword(base);
  const snapshot = await getSnapshot(base, cookie);
  assert.equal(snapshot.status, 200);
  const bot = snapshot.body.bots[0];
  assert.match(bot.name, /^Friday pool_[a-f0-9]{8}$/, 'the embedded raw pool id is scrubbed by the free-text projection');
  assert.equal(JSON.stringify(snapshot.body).includes('flash'), false);
  assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
  assert.equal(JSON.stringify(snapshot.body).includes('bot-id-scrub'), false);
});

test('P2: owner sees real bot/profile names; ids stay hidden and unsafe names fall back', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Mint Lab', {}));
  await store.setActive(profile);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              { id: 'bot-id-friday', name: 'Friday', agent: 'opencode', paused: false },
              { id: 'bot-id-path', name: 'C:\\Users\\owner\\secret', agent: 'claude', paused: false },
              { id: 'bot-id-token', name: 'my_secret_token_123456', agent: 'claude', paused: false },
            ],
          },
        }),
        stderr: '',
      };
    }
    throw new Error('unexpected command');
  };
  const service = new OabcLiveReadService(store, { cliRunner: runner, pollMs: 0 });
  try {
    const hidden = await service.readSnapshot();
    assert.deepEqual(
      hidden.bots.map((bot) => bot.name),
      hidden.bots.map((bot) => `Bot (${bot.id})`),
      'without an owner request every name keeps the opaque label',
    );

    const owner = await service.readSnapshot({
      ownerVisible: true,
      displayName: (raw) => safeOwnerDisplayNameCandidate(raw),
    });
    const friday = owner.bots.find((bot) => bot.id === opaqueDisplayId('bot-id-friday', 'bot'));
    assert.ok(friday);
    assert.equal(friday.name, 'Friday', 'the owner sees the real bot display name');
    assert.equal(owner.home.activeProfile?.name, 'Mint Lab', 'the owner sees the real profile name');
    for (const bot of owner.bots) {
      assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
      if (bot.name !== 'Friday') assert.equal(bot.name, `Bot (${bot.id})`, 'unsafe names keep the opaque label');
    }
    const serialized = JSON.stringify(owner);
    assert.doesNotMatch(serialized, /bot-id-friday|bot-id-path|bot-id-token|Users|owner|my_secret_token/, 'raw ids, paths and tokens stay hidden');
  } finally {
    service.stop();
  }
});

test('GET /api/oabc/events rejects unauthenticated clients and streams snapshot-changed', async () => {
  const store = await tempStore();
  const { base, port } = await start(store);
  const unauth = await fetch(`${base}/api/oabc/events`);
  assert.equal(unauth.status, 401);
  await unauth.text();

  const cookie = await setupPassword(base);
  const events: string[] = [];
  const waiters: Array<{ revision: number; resolve: (event: string) => void }> = [];
  let buffer = '';
  const request = httpRequest({
    host: '127.0.0.1',
    port,
    path: '/api/oabc/events',
    method: 'GET',
    headers: { cookie },
  });
  const responseReady = new Promise<void>((resolve, reject) => {
    request.on('response', (response) => {
      assert.equal(response.statusCode, 200);
      assert.match(String(response.headers['content-type']), /text\/event-stream/);
      response.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          if (!part.includes('event: snapshot-changed')) continue;
          events.push(part);
          for (const waiter of [...waiters]) {
            const revision = Number(/\{.*"revision":(\d+)/.exec(part)?.[1] ?? 0);
            if (revision > waiter.revision) {
              waiters.splice(waiters.indexOf(waiter), 1);
              waiter.resolve(part);
            }
          }
        }
      });
      resolve();
    });
    request.on('error', reject);
  });
  request.end();
  await responseReady;

  const waitForRevisionAbove = (revision: number, timeoutMs: number): Promise<string> => new Promise((resolve, reject) => {
    const existing = events.find((event) => Number(/\{.*"revision":(\d+)/.exec(event)?.[1] ?? 0) > revision);
    if (existing) {
      resolve(existing);
      return;
    }
    const timer = setTimeout(() => reject(new Error('no snapshot-changed event above the current revision')), timeoutMs);
    waiters.push({
      revision,
      resolve: (event) => {
        clearTimeout(timer);
        resolve(event);
      },
    });
  });

  const firstEvent = await waitForRevisionAbove(0, 5_000);
  const initialRevision = Number(/\{.*"revision":(\d+)/.exec(firstEvent)?.[1] ?? 0);
  assert.ok(initialRevision >= 1);

  const nextEvent = waitForRevisionAbove(initialRevision, 5_000);
  await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({ version: 1, hidden: [] }), 'utf8');
  const changed = await nextEvent;
  assert.match(changed, /"observedAt":"/);
  const changedRevision = Number(/\{.*"revision":(\d+)/.exec(changed)?.[1] ?? 0);
  assert.ok(changedRevision > initialRevision, 'SSE revision advances after the write');

  // Shutdown must end the stream so server.close() can complete.
  await new Promise<void>((resolve) => {
    const server = servers[servers.length - 1];
    server.close(() => resolve());
    servers.splice(servers.indexOf(server), 1);
  });
});

test('stop() during initial start() installs no watcher or poll timer', async () => {
  const store = await tempStore();
  const service = new OabcLiveReadService(store, {
    cliRunner: createReadOnlyRunner(),
    pollMs: 25,
  });

  // `start()` sets its state and then awaits the baseline fingerprint, so the
  // `stop()` here deterministically lands inside that initialization window.
  const started = service.start();
  service.stop();
  await started;

  // Give a leaked poll timer a chance to tick before asserting.
  await new Promise((resolve) => setTimeout(resolve, 75));

  const internals = service as unknown as {
    watcher: unknown;
    timer: unknown;
    started: boolean;
    fingerprint: unknown;
    lifecycleEpoch: number;
  };
  assert.equal(internals.watcher, null, 'no fs watcher was installed after shutdown');
  assert.equal(internals.timer, null, 'no poll timer was installed after shutdown');
  assert.equal(internals.started, false);
  assert.equal(internals.fingerprint, null, 'the stale baseline was discarded');
  service.stop();
});

test('a client disconnect during the initial SSE refresh() cleans up with no leaked interval', async () => {
  let refreshStartedResolve: () => void = () => {};
  const refreshStarted = new Promise<void>((resolve) => {
    refreshStartedResolve = resolve;
  });
  let releaseRefresh: (changed: boolean) => void = () => {};
  const refreshGate = new Promise<boolean>((resolve) => {
    releaseRefresh = resolve;
  });

  let attachCalls = 0;
  let detachCalls = 0;
  let unsubscribeCalls = 0;
  let subscribeCalls = 0;
  const service = {
    attachStream() {
      attachCalls += 1;
      return () => {
        detachCalls += 1;
      };
    },
    subscribe() {
      subscribeCalls += 1;
      return () => {
        unsubscribeCalls += 1;
      };
    },
    refresh() {
      refreshStartedResolve();
      return refreshGate;
    },
    currentRevision: () => 1,
    currentObservedAt: () => '2026-12-08T00:00:00.000Z',
  };

  const makeRes = (): EventEmitter & {
    destroyed: boolean;
    writableEnded: boolean;
    headersSent: boolean;
    writeHead: (...args: unknown[]) => unknown;
    write: (...args: unknown[]) => boolean;
    end: () => void;
  } => {
    const res = new EventEmitter() as any;
    res.destroyed = false;
    res.writableEnded = false;
    res.headersSent = false;
    res.writeHead = () => {
      res.headersSent = true;
      return res;
    };
    res.write = () => true;
    res.end = () => {
      res.writableEnded = true;
    };
    return res;
  };

  const originalSetInterval = global.setInterval;
  let intervalCalls = 0;
  global.setInterval = ((...args: Parameters<typeof setInterval>) => {
    intervalCalls += 1;
    return originalSetInterval(...args);
  }) as typeof setInterval;

  try {
    // A response that is already gone before the handler starts must not get
    // headers, a subscription or a heartbeat.
    const closedRes = makeRes();
    closedRes.destroyed = true;
    const closedReq = new EventEmitter();
    await handleOabcEvents({
      req: closedReq,
      res: closedRes,
      oabcLiveRead: service,
      loopbackDirect: true,
      isRemote: false,
    } as unknown as Parameters<typeof handleOabcEvents>[0]);
    assert.equal(intervalCalls, 0, 'an already-closed response opens no heartbeat');
    assert.equal(attachCalls, 0, 'an already-closed response is not tracked');
    assert.equal(subscribeCalls, 0, 'an already-closed response is not subscribed');
    assert.equal(closedReq.listenerCount('close'), 0);
    assert.equal(closedRes.listenerCount('close'), 0);

    const req = new EventEmitter();
    const res = makeRes();
    const running = handleOabcEvents({
      req,
      res,
      oabcLiveRead: service,
      loopbackDirect: true,
      isRemote: false,
    } as unknown as Parameters<typeof handleOabcEvents>[0]);

    await refreshStarted;
    assert.equal(attachCalls, 1);
    assert.equal(subscribeCalls, 1);
    assert.equal(intervalCalls, 0, 'no heartbeat exists while refresh is pending');

    // Client aborts while the handler is still awaiting `refresh()`.
    res.destroyed = true;
    res.emit('close');
    assert.equal(detachCalls, 1, 'the stream is detached immediately on disconnect');
    assert.equal(unsubscribeCalls, 1, 'the subscription is removed immediately on disconnect');

    // The stale refresh is deliberately still gated: awaiting the handler here
    // proves it settles on disconnect while `refresh()` remains pending.
    await running;

    assert.equal(intervalCalls, 0, 'no heartbeat interval leaked after the disconnect');
    assert.equal(detachCalls, 1, 'cleanup stays idempotent');
    assert.equal(unsubscribeCalls, 1);
    assert.equal(req.listenerCount('close'), 0);
    assert.equal(res.listenerCount('close'), 0);
    assert.equal(res.listenerCount('error'), 0);

    // Release the stale refresh after completion so no pending promise lingers.
    releaseRefresh(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(intervalCalls, 0, 'the late refresh installs no heartbeat');
  } finally {
    global.setInterval = originalSetInterval;
  }
});

test('a configured non-off remote mode reports unknown runtime status', async () => {
  const store = await tempStore();
  const settings = await store.getSettings();
  await store.saveSettings({
    remoteAccess: {
      ...settings.remoteAccess,
      mode: 'tailscale-funnel',
      tailscaleFunnel: { url: 'https://oabc-runtime-unknown.example.ts.net' },
    },
  });

  const service = new OabcLiveReadService(store, {
    cliRunner: createReadOnlyRunner(),
    pollMs: 0,
  });
  const snapshot = await service.readSnapshot();
  const summary = snapshot.remoteAccessSummary;

  assert.equal(summary.mode, 'tailscale-funnel');
  assert.equal(summary.configuredMode, 'tailscale-funnel');
  assert.equal(summary.active, null, 'configured mode alone is not an active tunnel');
  assert.equal(summary.runtimeStatus, 'unknown');
  assert.equal(summary.url, 'https://oabc-runtime-unknown.example.ts.net');
  assert.equal(summary.canManage, false);
});

function sha256HexForTest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function authCookie(token: string): string {
  return `orca_session=${token}`;
}

test('read-only OABC GETs perform zero writes to sessions.json, devices.json or DATA_DIR', async () => {
  const store = await tempStore();
  const { base, port } = await start(store);
  const cookie = await setupPassword(base);

  // An expired session would normally be pruned by `verifySession`.
  const sessionsPath = path.join(store.root, 'sessions.json');
  const sessions = JSON.parse(await readFile(sessionsPath, 'utf8'));
  sessions.sessions.push({
    tokenHash: sha256HexForTest('an-expired-token'),
    createdAt: Date.now() - 7_200_000,
    expiresAt: Date.now() - 3_600_000,
    rememberMe: false,
    clientType: 'web',
    label: 'expired fixture',
  });
  await writeFile(sessionsPath, JSON.stringify(sessions, null, 2), 'utf8');

  // A paired device whose `lastUsedAt` is old would normally be rewritten.
  const pairing = store.createPairingCode(Date.now());
  const redeemed = store.redeemPairingCodeAtomic(pairing.code, 'Phone', 'test-agent', Date.now());
  assert.equal(redeemed.ok, true);
  const deviceToken = redeemed.ok ? redeemed.token : '';
  const devicesPath = path.join(store.root, 'devices.json');
  const devices = JSON.parse(await readFile(devicesPath, 'utf8'));
  devices.devices[0].lastUsedAt = '2020-01-01T00:00:00.000Z';
  await writeFile(devicesPath, JSON.stringify(devices, null, 2), 'utf8');

  const sessionsBefore = await readFile(sessionsPath, 'utf8');
  const devicesBefore = await readFile(devicesPath, 'utf8');
  const entriesBefore = (await readdir(store.root)).sort();

  const sessionSnapshot = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  assert.equal(sessionSnapshot.status, 200);
  await sessionSnapshot.json();

  const deviceSnapshot = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie: authCookie(deviceToken) } });
  assert.equal(deviceSnapshot.status, 200);
  await deviceSnapshot.json();

  // The event stream is also a read-only GET and must not authenticate-write.
  await new Promise<void>((resolve) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/oabc/events',
      method: 'GET',
      headers: { cookie: authCookie(deviceToken) },
    });
    request.on('response', (response) => {
      assert.equal(response.statusCode, 200);
      response.resume();
      request.destroy();
      resolve();
    });
    request.on('error', () => resolve());
    request.end();
  });
  // Let the server-side close cleanup settle.
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(await readFile(sessionsPath, 'utf8'), sessionsBefore, 'expired session pruning must not run on a read-only GET');
  assert.equal(await readFile(devicesPath, 'utf8'), devicesBefore, 'device lastUsedAt must not be rewritten on a read-only GET');
  assert.deepEqual((await readdir(store.root)).sort(), entriesBefore, 'no temp/backup file may appear in DATA_DIR');
});

test('logout ends the SSE stream owned by the revoked session', async () => {
  const store = await tempStore();
  const { base, port } = await start(store);
  const cookie = await setupPassword(base);

  const closed = new Promise<void>((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/oabc/events',
      method: 'GET',
      headers: { cookie },
    });
    const timer = setTimeout(() => reject(new Error('SSE stream was not closed after logout')), 5_000);
    request.on('response', (response) => {
      assert.equal(response.statusCode, 200);
      response.on('data', () => {});
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      response.once('end', finish);
      response.once('close', finish);
    });
    request.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    request.end();
  });

  // Give the events handler time to register the stream before logging out.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const logout = await fetch(`${base}/api/logout`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  await closed;
});

test('SSE stream caps, backpressure and shutdown race are enforced', async () => {
  const store = await tempStore();
  const service = new OabcLiveReadService(store, {
    cliRunner: createReadOnlyRunner(),
    pollMs: 0,
    pruneMs: 0,
    maxStreams: 2,
    maxStreamsPerIdentity: 1,
  });
  await service.start();

  const makeRes = (): any => {
    const res: any = new EventEmitter();
    res.writableEnded = false;
    res.destroyed = false;
    res.write = () => true;
    res.end = () => { res.writableEnded = true; };
    res.destroy = () => { res.destroyed = true; };
    return res;
  };

  const first = makeRes();
  const secondSameIdentity = makeRes();
  const secondIdentity = makeRes();
  const overGlobalCap = makeRes();

  assert.equal(typeof service.attachStream(first, 'session:one'), 'function');
  assert.equal(service.attachStream(secondSameIdentity, 'session:one'), null, 'per-identity cap');
  assert.equal(typeof service.attachStream(secondIdentity, 'session:two'), 'function');
  assert.equal(service.attachStream(overGlobalCap, 'session:three'), null, 'per-server cap');

  // Backpressure: a `write() === false` consumer is paused and closed if it
  // never drains, instead of buffering events without bound.
  let allowWrite = false;
  first.write = () => allowWrite;
  assert.equal(service.writeStream(first, ': frame\n\n'), true);
  assert.equal(service.writeStream(first, ': skipped while blocked\n\n'), false);
  let writes = 0;
  first.write = () => { writes += 1; return true; };
  first.emit('drain');
  assert.equal(service.writeStream(first, ': resumed\n\n'), true);
  assert.equal(writes, 1);

  service.stop();
  assert.equal(service.attachStream(makeRes(), 'session:late'), null, 'a stream racing stop() is rejected');
  service.stop();
});

test('snapshot sanitizes Tailscale URLs and summary labels and rejects nested active-profile ids', async () => {
  const store = await tempStore();
  const settings = await store.getSettings();
  await store.saveSettings({
    remoteAccess: {
      ...settings.remoteAccess,
      mode: 'tailscale-serve',
      tailscaleServe: { url: 'https://user:secret@node.example.ts.net/serve?token=abc#frag' },
    },
  });
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { bots: [{ id: 'bot-secret', name: 'C:\\Users\\owner\\bot sk-abcdefgh12345678', agent: 'opencode' }] },
        }),
        stderr: '',
      };
    }
    throw new Error('unexpected command in sanitize test');
  };
  const service = new OabcLiveReadService(store, { cliRunner: runner, pollMs: 0 });
  const snapshot = await service.readSnapshot();
  assert.equal(snapshot.remoteAccessSummary.url, 'https://node.example.ts.net', 'userinfo/query/fragment are stripped');
  const serializedBots = JSON.stringify(snapshot.bots);
  assert.doesNotMatch(serializedBots, /Users|sk-abcdefgh/);

  await writeFile(path.join(store.root, 'active-profile.json'), JSON.stringify({
    schemaVersion: 2,
    id: { nested: true },
    name: 'Owner profile',
    coordinatorProvider: 'openai',
    globalBlocked: [],
    departments: {},
  }), 'utf8');
  assert.equal(await store.activeProfile(), null, 'nested object ids are rejected');
});

test('DATA_DIR readers reject a junction that escapes the data directory', async () => {
  const store = await tempStore();
  const outside = await createSuiteTempDir('orca-console-outside-');
  dirs.push(outside);
  await writeFile(path.join(outside, 'evil.json'), JSON.stringify({ schemaVersion: 2, id: 'evil' }), 'utf8');
  const profilesDir = path.join(store.root, 'profiles');
  await rm(profilesDir, { recursive: true, force: true });
  try {
    await symlink(outside, profilesDir, 'junction');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without symlink privilege
    throw error;
  }
  try {
    assert.deepEqual(await store.listProfiles(), [], 'a junction escaping DATA_DIR is not followed');
    const service = new OabcLiveReadService(store, { cliRunner: createReadOnlyRunner(), pollMs: 0 });
    const snapshot = await service.readSnapshot();
    assert.equal(snapshot.home.counts.profiles, 0);
  } finally {
    await rm(profilesDir, { recursive: true, force: true });
  }
});

test('an expired session receives zero SSE frames even before the prune timer runs', async () => {
  const store = await tempStore();
  const session = await store.createSession(false, 'web', 'expiry-test', Date.now());
  const identity = sessionStreamIdentity(session.token);
  const hash = identity.slice('session:'.length);
  let clock = Date.now();
  const service = new OabcLiveReadService(store, {
    cliRunner: createReadOnlyRunner(),
    pollMs: 0,
    pruneMs: 0,
    now: () => clock,
    identityValidatorSync: (candidate, nowMs) => (candidate === identity
      ? store.hasActiveSessionHashSync(hash, nowMs)
      : true),
  });
  await service.start();

  const frames: string[] = [];
  const res: any = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  res.write = (payload: string) => { frames.push(payload); return true; };
  res.end = () => { res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };

  assert.equal(typeof service.attachStream(res, identity), 'function');
  const unsubscribe = service.subscribe((change) => {
    service.writeStream(res, `event: snapshot-changed\ndata: ${JSON.stringify(change)}\n\n`);
  });

  await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({ version: 1, hidden: [] }), 'utf8');
  await service.refresh();
  assert.equal(frames.length, 1, 'a live session receives the change frame');

  clock = session.expiresAtMs + 1;
  await writeFile(
    path.join(store.root, 'departments-config.json'),
    JSON.stringify({ version: 1, hidden: [], custom: [{ key: 'expired', label: 'Expired' }] }),
    'utf8',
  );
  await service.refresh();
  assert.equal(frames.length, 1, 'an expired session receives no new frame');
  assert.equal(res.writableEnded, true, 'the expired stream is ended immediately');
  assert.equal(res.destroyed, true, 'the expired stream is destroyed immediately');
  unsubscribe();
  service.stop();
});

test('an intra-root profiles junction is rejected before readdir/readSnapshot', async () => {
  const store = await tempStore();
  const realProfiles = path.join(store.root, 'profiles-real');
  await mkdir(realProfiles, { recursive: true });
  await writeFile(
    path.join(realProfiles, 'inner.json'),
    JSON.stringify(defaultProfile('Inner profile', {})),
    'utf8',
  );
  const profilesDir = path.join(store.root, 'profiles');
  await rm(profilesDir, { recursive: true, force: true });
  try {
    await symlink(realProfiles, profilesDir, 'junction');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without symlink privilege
    throw error;
  }
  try {
    assert.equal(await isContainedPath(store.root, profilesDir), false, 'an intra-root link is not trusted');
    assert.deepEqual(await store.listProfiles(), [], 'the junction is rejected before readdir');
    const service = new OabcLiveReadService(store, { cliRunner: createReadOnlyRunner(), pollMs: 0 });
    await service.start();
    const internals = service as unknown as { watcher: unknown };
    assert.equal(internals.watcher, null, 'no recursive watcher is installed over a linked profiles directory');
    const snapshot = await service.readSnapshot();
    assert.equal(snapshot.home.counts.profiles, 0);
    service.stop();
  } finally {
    await rm(profilesDir, { recursive: true, force: true });
  }
});

test('an aliased DATA_DIR root is rejected and never watched or enumerated', async () => {
  const realRoot = await createSuiteTempDir('orca-console-alias-real-');
  dirs.push(realRoot);
  const aliasRoot = `${realRoot}-alias`;
  dirs.push(aliasRoot);
  try {
    await symlink(realRoot, aliasRoot, 'junction');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return; // Windows without symlink privilege
    throw error;
  }
  assert.equal(await isContainedPath(aliasRoot, path.join(aliasRoot, 'settings.json')), false);
  const store = new Store(aliasRoot);
  await assert.rejects(store.init(), 'an aliased root cannot initialize the store');

  const service = new OabcLiveReadService(store, { cliRunner: createReadOnlyRunner(), pollMs: 0 });
  await service.start();
  const internals = service as unknown as { watcher: unknown; started: boolean; fingerprint: unknown };
  assert.equal(internals.watcher, null, 'no recursive watcher is installed for an aliased root');
  assert.equal(internals.started, false);
  assert.deepEqual(await store.listProfiles(), []);
});

test('directory enumeration aborts when the opened directory identity changes', async (t) => {
  const root = await createSuiteTempDir('orca-console-dir-identity-');
  dirs.push(root);
  const sub = path.join(root, 'profiles');
  await mkdir(sub, { recursive: true });
  await writeFile(path.join(sub, 'a.json'), '{}', 'utf8');
  assert.deepEqual(await listContainedDirectory(root, sub), ['a.json'], 'a stable directory lists normally');

  const realLstat = fsp.lstat.bind(fsp);
  const realOpendir = fsp.opendir.bind(fsp);
  let opened = false;
  t.mock.method(fsp, 'opendir', async (target: any, options?: any) => {
    const directory = await realOpendir(target, options);
    if (path.resolve(String(target)) === path.resolve(sub)) opened = true;
    return directory;
  });
  // After `opendir` succeeds the same pathname reports a different `dev`
  // identity: the directory that was checked is not the one that was opened.
  t.mock.method(fsp, 'lstat', async (target: any, options?: any) => {
    const stats = await realLstat(target, options);
    if (opened && path.resolve(String(target)) === path.resolve(sub) && stats.isDirectory()) {
      const copy = Object.assign(Object.create(Object.getPrototypeOf(stats)), stats) as typeof stats;
      copy.dev = Number(stats.dev) + 1;
      return copy;
    }
    return stats;
  });
  assert.deepEqual(await listContainedDirectory(root, sub), [], 'an identity mismatch discards every listed entry');
});

test('snapshot exposes only approved labels, opaque IDs and fixed warnings', async () => {
  const store = await tempStore();
  await store.setActive(defaultProfile('my_secret_token_123456', {}));
  await writeFile(
    path.join(store.root, 'project-bindings.json'),
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      bindings: [{
        machineId: 'internal-machine-123',
        projectId: 'customer-project',
        profileId: 'sk-abcdefgh12345678',
      }],
    }),
    'utf8',
  );
  // Two custom departments sharing a key raise the duplicate-key warning whose
  // Thai text interpolates both labels.
  await writeFile(
    path.join(store.root, 'departments-config.json'),
    JSON.stringify({
      version: 1,
      hidden: [],
      overrides: {},
      custom: [
        { key: 'dup', label: 'my_secret_token_123456' },
        { key: 'dup', label: 'internal-bot-123' },
      ],
    }),
    'utf8',
  );
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: 'internal-bot-123',
                name: 'my_secret_token_123456',
                agent: 'private-agent',
                specialty: 'internal-bot-123',
              },
              {
                id: 'bot-safe',
                name: 'Assistant',
                agent: 'claude',
                specialty: 'Coding',
                paused: false,
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    throw new Error('unexpected command');
  };
  const service = new OabcLiveReadService(store, { cliRunner: runner, pollMs: 0 });
  const snapshot = await service.readSnapshot();
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(
    serialized,
    /internal-bot-123|my_secret_token_123456|private-agent|customer-project|internal-machine-123|sk-abcdefgh|ghp_|sk-secret|<script>/,
    'raw internal IDs, names, agents, paths and tokens never serialize',
  );
  assert.doesNotMatch(serialized, /Users|owner|C:\\\\bin/);
  assert.equal(snapshot.projects[0].machineId, opaqueDisplayId('internal-machine-123', 'mach'));
  assert.equal(snapshot.projects[0].projectId, opaqueDisplayId('customer-project', 'proj'));
  assert.equal(snapshot.projects[0].profileId, opaqueDisplayId('sk-abcdefgh12345678', 'prof'));
  assert.match(snapshot.projects[0].machineId, /^mach_[a-f0-9]{8}$/);
  assert.match(snapshot.projects[0].projectId, /^proj_[a-f0-9]{8}$/);
  assert.match(snapshot.projects[0].profileId!, /^prof_[a-f0-9]{8}$/);

  const unsafeBot = snapshot.bots.find((bot) => bot.id === opaqueDisplayId('internal-bot-123', 'bot'));
  assert.ok(unsafeBot, 'the raw bot ID maps to a stable opaque ID');
  assert.match(unsafeBot.id, /^bot_[a-f0-9]{8}$/);
  assert.equal(unsafeBot.name, `Bot (${unsafeBot.id})`, 'an unrecognized name maps to a fixed label plus the opaque ID');
  assert.equal(unsafeBot.specialty, 'Configured specialty', 'an unrecognized specialty maps to a fixed label');
  assert.equal(unsafeBot.agent, 'agent', 'an unknown internal agent is replaced with a bounded label');

  const approvedBot = snapshot.bots.find((bot) => bot.id === opaqueDisplayId('bot-safe', 'bot'));
  assert.ok(approvedBot);
  assert.equal(approvedBot.name, 'Assistant', 'an explicitly approved label is echoed cleanly');
  assert.equal(approvedBot.specialty, 'Coding', 'an explicitly approved specialty is echoed cleanly');
  assert.equal(approvedBot.agent, 'claude');

  const active = snapshot.home.activeProfile;
  assert.ok(active, 'the active profile is present');
  assert.match(active.id, /^prof_[a-f0-9]{8}$/);
  assert.equal(active.name, `Profile (${active.id})`, 'an unrecognized profile name maps to a fixed label plus the opaque ID');
  assert.doesNotMatch(JSON.stringify(active), /my_secret_token_123456/);
  assert.ok(
    snapshot.home.warnings.includes('A custom department was skipped because its key already exists'),
    'the duplicate department warning is mapped to a fixed label',
  );
  const warningLabels = new Set([
    'Orca bot list is unavailable; the cached bot list is used',
    'The cached Orca bot list is in use',
    'A department bot is not in the current Orca bot list',
    'A custom department was skipped because its key already exists',
    'Advisory notice',
  ]);
  for (const warning of snapshot.home.warnings) {
    assert.ok(warningLabels.has(warning), `warning "${warning}" is a fixed label`);
  }
  assert.doesNotMatch(JSON.stringify(snapshot.home.warnings), /internal-bot-123|my_secret_token_123456/);
  const warningItems = snapshot.home.needsYou.filter((item) => item.id.startsWith('departments-warning-'));
  assert.equal(warningItems.length, snapshot.home.warnings.length, 'every warning has a needs-you item');
  for (const item of warningItems) {
    assert.ok(warningLabels.has(item.detail), `needs-you detail "${item.detail}" is a fixed label`);
  }

  assert.equal(snapshot.projects[0].title, `Project ${snapshot.projects[0].projectId}`);
  assert.match(snapshot.projects[0].id, /^mach_[a-f0-9]{8}--proj_[a-f0-9]{8}$/);
});

test('C: an invalid reserve>=stop policy is exposed as corrupt in the live snapshot with fail-closed thresholds', async () => {
  const store = await tempStore();
  await writeFile(path.join(store.root, 'quota-policy.json'), JSON.stringify({
    schemaVersion: 1,
    revision: 7,
    updatedAt: new Date().toISOString(),
    policy: {
      schemaVersion: 1,
      defaults: { reserve: { fiveHour: 96, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
      overrides: {},
      reserveFor: { mode: 'main', bots: [] },
      unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: false },
      maxCacheAgeMinutes: 15,
      zeroPercentWithoutResetIsUnknown: true,
      highFiveHour: 50,
    },
  }));
  const service = new OabcLiveReadService(store, { cliRunner: createReadOnlyRunner(), pollMs: 0 });
  const snapshot = await service.readSnapshot();
  assert.equal(snapshot.quotaPolicy.corrupt, true);
  assert.equal(typeof snapshot.quotaPolicy.error, 'string');
  // The stored invalid reserve (96) must not be shown as if it were live; the
  // fail-closed fallback is used instead.
  assert.equal(snapshot.quotaPolicy.reserve.fiveHour, 65);
  assert.equal(snapshot.quotaPolicy.stop.fiveHour, 90);
  assert.ok(snapshot.home.needsYou.some((item) => item.id === 'quota-policy-corrupt'), 'Home must surface the corrupt policy');
});

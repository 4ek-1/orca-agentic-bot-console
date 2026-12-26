// Chunk C evidence · SSE revocation/cut-off and watched Sunday readings resilience.
//
// Every case is local-only: a throwaway DATA_DIR, synthetic Sunday files and a
// fake read-only CLI runner. No network, no real data, no production code change.
//
// SSE evidence:
//   1. A single-device `DELETE /api/devices/:id` and a bulk
//      `POST /api/devices/revoke-all` end exactly the live `/api/oabc/events`
//      streams the route targets. The per-frame credential validator is forced
//      open for this test, so only the targeted `closeDeviceStreams` call can
//      cut the stream (watcher-driven frames cannot stand in for it).
//   2. A receiver that stops reading a real HTTP response is cut by the 15s
//      backpressure timer; a `drain` before the deadline keeps the connection
//      alive. Only Node timers are mocked; the response/socket is real.
//
// Watcher evidence: the live-read service fingerprints the configured readings
// file by metadata and reads it through the quota adapter. A missing,
// invalid-JSON, truncated or oversized readings file must never crash the
// refresh/snapshot path, must expose a defined fallback state, and a later
// valid file must recover the projected values and the revision. Each case
// waits for the real watcher notification (event deadline) before reading a
// snapshot; no explicit refresh is used to advance the revision. A missed
// deadline is retried by writing the readings file itself again — never a
// probe or any other DATA_DIR entry — so a fingerprint that drops the readings
// source fails every case instead of being rescued by unrelated metadata.

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServerV2 } from './server-v2';
import { OabcLiveReadService } from './oabc-live-read';
import { Store } from './store';
import { getQuotaSnapshot } from './adapters/quota';
import { getAllowedReadRoots, validateAllowedReadPath } from './policy';
import type { CliRunner } from './adapters/orca-cli';
import { createSuiteTempDir } from './test-temp-dirs';

const PASSWORD = 'oabc-sse-evidence-pass-1';
const SSE_DEADLINE_MS = 5_000;
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function readOnlyRunner(): CliRunner {
  return async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { bots: [] } }), stderr: '' };
    }
    throw new Error(`unexpected command in SSE/watcher evidence: ${file}`);
  };
}

async function tempStore(): Promise<Store> {
  const dir = await createSuiteTempDir('orca-console-sse-watcher-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  return store;
}

async function startServer(store: Store): Promise<{ base: string; port: number }> {
  const server = createServerV2(store, {
    publicDir: path.resolve('public'),
    cliRunner: readOnlyRunner(),
    // No polling and no prune loop: the real fs.watch callback remains active,
    // but the only credential check that can still close a stream is the
    // per-frame `identityValidatorSync` (deliberately forced open below).
    oabcPollMs: 0,
    oabcPruneMs: 0,
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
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

function deadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** A real loopback SSE client that tracks frame revisions and closure. */
class SseClient {
  readonly request: ClientRequest;
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  private readonly readyPromise: Promise<void>;
  private readonly closedPromise: Promise<void>;
  private buffer = '';
  private revisions: number[] = [];
  private closedFlag = false;
  private readyFlag = false;
  private readyResolve: () => void = () => {};
  private readyReject: (error: Error) => void = () => {};
  private closedResolve: () => void = () => {};
  private readonly waiters: Array<{ target: number; resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(port: number, cookie: string) {
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.closedPromise = new Promise<void>((resolve) => {
      this.closedResolve = resolve;
    });
    this.ready = this.readyPromise;
    this.closed = this.closedPromise;
    this.request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/oabc/events',
      method: 'GET',
      headers: { cookie },
    });
    this.request.on('response', (res: IncomingMessage) => {
      if (res.statusCode !== 200) {
        this.readyReject(new Error(`SSE opened with status ${res.statusCode}`));
        res.resume();
        this.finish();
        return;
      }
      res.on('data', (chunk: Buffer) => this.onData(chunk));
      res.once('end', () => this.finish());
      res.once('close', () => this.finish());
      res.once('error', () => this.finish());
    });
    this.request.on('error', (error) => {
      this.readyReject(error);
      this.finish();
    });
    this.request.end();
  }

  get isClosed(): boolean {
    return this.closedFlag;
  }

  get latestRevision(): number {
    return this.revisions.length > 0 ? this.revisions[this.revisions.length - 1] : 0;
  }

  waitForRevisionAbove(target: number, ms: number = SSE_DEADLINE_MS): Promise<void> {
    if (this.latestRevision > target) return Promise.resolve();
    if (this.closedFlag) return Promise.reject(new Error('SSE closed before the expected revision'));
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        target,
        resolve: (): void => { clearTimeout(timer); remove(); resolve(); },
        reject: (error: Error): void => { clearTimeout(timer); remove(); reject(error); },
      };
      const remove = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const timer = setTimeout(() => {
        remove();
        reject(new Error(`SSE did not receive a revision above ${target} within ${ms}ms`));
      }, ms);
      this.waiters.push(waiter);
    });
  }

  destroy(): void {
    this.request.destroy();
    this.finish();
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const boundary = this.buffer.indexOf('\n\n');
      if (boundary < 0) return;
      const frame = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      if (!frame.includes('event: snapshot-changed')) continue;
      const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
      if (dataLine) {
        try {
          const parsed = JSON.parse(dataLine.slice('data: '.length));
          if (typeof parsed?.revision === 'number' && Number.isFinite(parsed.revision)) {
            this.revisions.push(parsed.revision);
          }
        } catch {
          // A non-JSON data line is ignored; the ready flag is still set below.
        }
      }
      if (!this.readyFlag) {
        this.readyFlag = true;
        this.readyResolve();
      }
      for (const waiter of [...this.waiters]) {
        if (this.latestRevision > waiter.target) waiter.resolve();
      }
    }
  }

  private finish(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.closedResolve();
    for (const waiter of [...this.waiters]) waiter.reject(new Error('SSE closed before the expected revision'));
  }
}

async function pairDevice(store: Store, name: string): Promise<{ id: string; cookie: string }> {
  const pairing = store.createPairingCode(Date.now());
  const redeemed = store.redeemPairingCodeAtomic(pairing.code, name, 'sse-evidence', Date.now());
  assert.equal(redeemed.ok, true);
  if (!redeemed.ok) throw new Error('pairing redemption failed');
  return { id: redeemed.device.id, cookie: `orca_session=${redeemed.token}` };
}

function forcePerFrameValidatorOpen(store: Store): () => void {
  const original = store.hasPairedDeviceSync;
  store.hasPairedDeviceSync = () => true;
  return () => { store.hasPairedDeviceSync = original; };
}

test('SSE: single-device revoke cuts only that device stream, even with the frame validator open', async () => {
  const store = await tempStore();
  const { base, port } = await startServer(store);
  const pcCookie = await setupPassword(base);
  const deviceA = await pairDevice(store, 'Synthetic Phone A');
  const deviceB = await pairDevice(store, 'Synthetic Phone B');
  const restoreValidator = forcePerFrameValidatorOpen(store);
  const clientA = new SseClient(port, deviceA.cookie);
  const clientB = new SseClient(port, deviceB.cookie);

  try {
    await deadline(Promise.all([clientA.ready, clientB.ready]), SSE_DEADLINE_MS, 'both device SSE streams did not become ready');
    const baselineB = clientB.latestRevision;

    const revoke = await fetch(`${base}/api/devices/${encodeURIComponent(deviceA.id)}`, {
      method: 'DELETE',
      headers: { cookie: pcCookie },
    });
    assert.equal(revoke.status, 200);
    assert.deepEqual(await revoke.json(), { ok: true });

    // The route-targeted cut must close A without waiting for a watcher frame.
    await deadline(clientA.closed, SSE_DEADLINE_MS, 'the revoked device SSE stream was not cut by the DELETE route');
    assert.equal(clientA.isClosed, true);

    // B must stay open. A watcher-driven frame (the devices.json write or the
    // departments change below) reaches B through the same subscriber path,
    // but the forced-open frame validator cannot close it: only the targeted
    // closeDeviceStreams branch removes A.
    const nextB = clientB.waitForRevisionAbove(baselineB);
    await writeFile(
      path.join(store.root, 'departments-config.json'),
      JSON.stringify({ version: 1, hidden: [], custom: [{ key: 'synthetic', label: 'Synthetic' }] }),
      'utf8',
    );
    await deadline(nextB, SSE_DEADLINE_MS, 'the surviving device stream did not receive the watcher-driven frame');
    assert.equal(clientB.isClosed, false, 'revoking device A must not close device B');
    assert.equal(store.listPairedDevices().some((device) => device.id === deviceA.id), false);
    assert.equal(store.listPairedDevices().some((device) => device.id === deviceB.id), true);
  } finally {
    clientA.destroy();
    clientB.destroy();
    restoreValidator();
  }
});

test('SSE: bulk revoke cuts every device stream through the all-device predicate', async () => {
  const store = await tempStore();
  const { base, port } = await startServer(store);
  const pcCookie = await setupPassword(base);
  const deviceA = await pairDevice(store, 'Synthetic Phone A');
  const deviceB = await pairDevice(store, 'Synthetic Phone B');
  const restoreValidator = forcePerFrameValidatorOpen(store);
  const clientA = new SseClient(port, deviceA.cookie);
  const clientB = new SseClient(port, deviceB.cookie);

  try {
    await deadline(Promise.all([clientA.ready, clientB.ready]), SSE_DEADLINE_MS, 'both device SSE streams did not become ready');

    const revoke = await fetch(`${base}/api/devices/revoke-all`, {
      method: 'POST',
      headers: { cookie: pcCookie, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(revoke.status, 200);
    assert.deepEqual(await revoke.json(), { ok: true, revokedCount: 2 });

    await deadline(Promise.all([clientA.closed, clientB.closed]), SSE_DEADLINE_MS, 'bulk revoke did not cut every device stream');
    assert.equal(clientA.isClosed, true);
    assert.equal(clientB.isClosed, true);
    assert.deepEqual(store.listPairedDevices(), []);
  } finally {
    clientA.destroy();
    clientB.destroy();
    restoreValidator();
  }
});

test('SSE: a real HTTP receiver stalled past 15s is cut by backpressure, and a drain saves it', async (t) => {
  const store = await tempStore();
  const service = new OabcLiveReadService(store, { cliRunner: readOnlyRunner(), pollMs: 0, pruneMs: 0 });
  await service.start();
  // The only mock is the timer API; the HTTP server, response and socket are real.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realDeadline = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = realSetTimeout(() => reject(new Error(message)), ms);
      promise.then(
        (value) => { realClearTimeout(timer); resolve(value); },
        (error) => { realClearTimeout(timer); reject(error); },
      );
    });

  const serverResponses: ServerResponse[] = [];
  const responseWaiters: Array<(res: ServerResponse) => void> = [];
  // Every client request is tracked the moment it is created, so the teardown
  // below ends an active connection even when a later setup step throws and the
  // client never gets a response. `server.close()` therefore cannot hang.
  const clientRequests: ClientRequest[] = [];
  const httpServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.flushHeaders();
    const waiter = responseWaiters.shift();
    if (waiter) waiter(res);
    else serverResponses.push(res);
  });
  servers.push(httpServer);
  let timersMocked = false;
  let port = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const address = httpServer.address();
    assert.ok(address && typeof address !== 'string');
    port = address.port;

    const nextResponse = (): Promise<ServerResponse> => {
      const buffered = serverResponses.shift();
      if (buffered) return Promise.resolve(buffered);
      return realDeadline(
        new Promise<ServerResponse>((resolve) => responseWaiters.push(resolve)),
        SSE_DEADLINE_MS,
        'the real backpressure response did not start',
      );
    };

    const openClient = async (pathName: string): Promise<{ request: ClientRequest; response: IncomingMessage; closed: () => boolean }> => {
      let closed = false;
      const request = httpRequest({ host: '127.0.0.1', port, path: pathName, method: 'GET' });
      clientRequests.push(request);
      request.on('error', () => { closed = true; });
      const responsePromise = new Promise<IncomingMessage>((resolve, reject) => {
        request.once('response', resolve);
        request.once('error', reject);
      });
      request.end();
      const response = await realDeadline(
        responsePromise,
        SSE_DEADLINE_MS,
        `the real ${pathName} client did not receive a response`,
      );
      response.pause();
      response.once('close', () => { closed = true; });
      response.once('aborted', () => { closed = true; });
      response.on('error', () => { closed = true; });
      return { request, response, closed: () => closed };
    };

    const stalledClient = await openClient('/stalled');
    const drainingClient = await openClient('/draining');
    let stalledClosed = false;
    let drainingClosed = false;
    const stalled = await nextResponse();
    timersMocked = true;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(typeof service.attachStream(stalled, 'session:real-stalled'), 'function');
    // A 4 MiB frame cannot fit in the socket buffer, so the real ServerResponse
    // reports `write() === false` and the service starts its 15s timer.
    assert.equal(service.writeStream(stalled, 'x'.repeat(4 * 1024 * 1024)), true);
    assert.equal(stalled.writableLength > 0, true, 'the real response is actually buffering backpressure');
    const stalledStream = (service as unknown as { streams: Map<ServerResponse, { blocked: boolean; blockedTimer: unknown }> }).streams.get(stalled);
    assert.ok(stalledStream, 'the real response is registered as a live stream');
    assert.equal(stalledStream.blocked, true, 'the real response reports write() === false');
    assert.ok(stalledStream.blockedTimer, 'the 15s backpressure timer is scheduled');

    // No I/O yield between the write and these ticks: the real socket cannot
    // drain the 4 MiB buffer and clear the timer inside the mocked window.
    t.mock.timers.tick(14_999);
    assert.equal(stalled.destroyed, false, 'the real connection is still open 1ms before the 15s deadline');
    let stalledServerClosed = false;
    stalled.once('close', () => { stalledServerClosed = true; });
    t.mock.timers.tick(1);
    assert.equal(service.writeStream(stalled, ': after cut\n\n'), false, 'the cut stream is no longer registered');
    assert.equal(stalled.destroyed, true, 'the real stalled response is destroyed at the 15s deadline');
    await realDeadline(
      new Promise<void>((resolve) => {
        if (stalledServerClosed) resolve();
        else stalled.once('close', resolve);
      }),
      SSE_DEADLINE_MS,
      'the real stalled HTTP response did not report close at the 15s deadline',
    );
    stalledClosed = stalledClient.closed();
    if (!stalledClosed) {
      // A paused IncomingMessage may not surface `close` until it is resumed;
      // the server response is already destroyed, so resuming just flushes the
      // terminal socket event.
      stalledClient.response.resume();
      await realDeadline(
        new Promise<void>((resolve) => stalledClient.response.once('close', resolve)),
        SSE_DEADLINE_MS,
        'the real stalled client did not observe the connection close',
      );
    }
    stalledClosed = stalledClient.closed();
    assert.equal(stalledClosed, true);

    // A second real connection proves the drain path cancels the timer.
    const draining = await nextResponse();
    assert.equal(typeof service.attachStream(draining, 'session:real-drain'), 'function');
    assert.equal(service.writeStream(draining, 'y'.repeat(4 * 1024 * 1024)), true);
    const drained = new Promise<void>((resolve) => draining.once('drain', () => resolve()));
    // Resume the real client; reading the buffered bytes must fire `drain` on
    // the server response and clear the 15s timer.
    drainingClient.response.resume();
    await realDeadline(drained, SSE_DEADLINE_MS, 'the real response never reported drain');
    t.mock.timers.tick(60_000);
    drainingClosed = drainingClient.closed();
    assert.equal(drainingClosed, false, 'a drain before the deadline cancels the cut');
    assert.equal(service.writeStream(draining, ': resumed\n\n'), true);
  } finally {
    if (timersMocked) t.mock.timers.reset();
    for (const request of clientRequests.splice(0)) request.destroy();
    httpServer.closeAllConnections?.();
    try {
      await realDeadline(
        new Promise<void>((resolve) => httpServer.close(() => resolve())),
        SSE_DEADLINE_MS,
        'the real backpressure HTTP server did not close after every client was destroyed',
      );
    } finally {
      const index = servers.indexOf(httpServer);
      if (index >= 0) servers.splice(index, 1);
      service.stop();
    }
  }
});

interface ReadingsFixture {
  readings: string;
  thresholds: string;
  options: string;
}

async function writeReadingsFixture(store: Store, fiveHourUsedPercent: number): Promise<ReadingsFixture> {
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
    antigravityPools: { syntheticPool: 'Synthetic Group' },
    zeroPercentWithoutResetIsUnknown: true,
  }), 'utf8');
  await writeFile(readings, readingsPayload(fiveHourUsedPercent), 'utf8');
  await store.saveSettings({ optionsPath: options, sundayThresholdsPath: thresholds, sundayLatestReadingPath: readings });
  return { readings, thresholds, options };
}

function readingsPayload(fiveHourUsedPercent: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 'quota-check/1',
    runAtUtc: new Date().toISOString(),
    ...extra,
    providers: [{
      key: 'claude',
      windows: {
        fiveHour: { usedPercent: fiveHourUsedPercent, windowMinutes: 300, resetsAt: Date.now() + 3_600_000 },
        weekly: { usedPercent: 12, windowMinutes: 10_080, resetsAt: Date.now() + 86_400_000 },
      },
    }],
  });
}

async function rewriteReadings(file: string, contents: string): Promise<void> {
  await writeFile(file, contents, 'utf8');
  // Unambiguous metadata change on filesystems with a coarse mtime.
  const future = new Date(Date.now() + 5_000);
  await utimes(file, future, future);
}

/**
 * Subscribes before the file mutation and resolves on the next watcher-driven
 * revision. A missing notification fails the case instead of being masked by a
 * manual refresh.
 */
function waitForRevisionAfter(
  service: OabcLiveReadService,
  previous: number,
  label: string,
  timeoutMs: number = SSE_DEADLINE_MS,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null;
    let unsubscribe: () => void = () => {};
    const finish = (error?: Error): void => {
      if (timer) clearTimeout(timer);
      timer = null;
      unsubscribe();
      if (error) reject(error);
    };
    unsubscribe = service.subscribe((change) => {
      if (change.revision <= previous) return;
      finish();
      resolve(change.revision);
    });
    timer = setTimeout(() => finish(new Error(label)), timeoutMs);
  });
}

/** Deadline for one watcher notification; a retry re-touches the readings file. */
const WATCHER_DEADLINE_MS = 3_000;
const WATCHER_ATTEMPTS = 3;

/**
 * Runs one readings-only mutation and waits for the watcher to publish it.
 *
 * `mutate(attempt)` edits only the configured readings file: every attempt
 * writes a distinct payload with a future mtime, so a retry after a dropped
 * `fs.watch` event is a fresh readings-only metadata delta. No probe file and
 * no other DATA_DIR entry is ever written, so a fingerprint that stops covering
 * the readings source makes every attempt time out and the case fail.
 */
async function mutateReadingsAndWaitForWatcher(
  service: OabcLiveReadService,
  label: string,
  mutate: (attempt: number) => Promise<void>,
): Promise<number> {
  const previous = service.currentRevision();
  let lastError: Error = new Error(label);
  for (let attempt = 0; attempt < WATCHER_ATTEMPTS; attempt += 1) {
    const notified = waitForRevisionAfter(service, previous, label, WATCHER_DEADLINE_MS);
    try {
      await mutate(attempt);
    } catch (error) {
      notified.catch(() => {});
      throw error;
    }
    try {
      return await notified;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw lastError;
}

/**
 * Deletes the configured readings file and proves the watcher published that
 * deletion. If the first `fs.watch` event is dropped, the retry recreates the
 * reading (waiting for its notification) and deletes it again, so every step of
 * the retry is still a readings-only delta and the final state stays "missing".
 * A fingerprint without the readings source fails this case.
 */
async function deleteReadingsAndWaitForWatcher(
  service: OabcLiveReadService,
  file: string,
  label: string,
): Promise<number> {
  const first = waitForRevisionAfter(service, service.currentRevision(), label, WATCHER_DEADLINE_MS);
  await rm(file, { force: true });
  try {
    return await first;
  } catch {
    // Fall through to the readings-only retry below.
  }
  const recreated = waitForRevisionAfter(
    service,
    service.currentRevision(),
    `${label} (recreated readings)`,
    WATCHER_DEADLINE_MS,
  );
  await rewriteReadings(file, readingsPayload(39, { watcherRetry: Date.now() }));
  await recreated;
  const removed = waitForRevisionAfter(service, service.currentRevision(), `${label} (retry)`, WATCHER_DEADLINE_MS);
  await rm(file, { force: true });
  return removed;
}

test('Watcher: missing, corrupt, truncated and oversize readings never crash and a valid file recovers', async () => {
  const store = await tempStore();
  const fixture = await writeReadingsFixture(store, 39);
  const service = new OabcLiveReadService(store, { cliRunner: readOnlyRunner(), pollMs: 0, pruneMs: 0 });
  const changes: Array<{ revision: number }> = [];
  service.subscribe((change) => changes.push(change));
  await service.start();
  try {
    const first = await service.readSnapshot();
    assert.equal(first.home.quota[0].fiveHourUsedPercent, 39, 'the valid baseline reading is projected');

    // 1. Missing readings file.
    const afterMissing = await deleteReadingsAndWaitForWatcher(
      service,
      fixture.readings,
      'the watcher did not notify a missing readings file',
    );
    const missing = await service.readSnapshot();
    assert.ok(missing.revision >= afterMissing, 'the snapshot reflects the watcher revision without an explicit refresh');
    assert.equal(missing.home.state, 'ready', 'the snapshot still renders');
    assert.equal(missing.home.quota[0].status, 'unknown', 'the live quota row falls back to an unknown status');
    assert.equal(missing.home.quota[0].fiveHourUsedPercent, undefined, 'no stale percentage is invented');
    assert.ok(missing.revision > first.revision, 'the missing file is visible as a new revision');

    let settings = await store.getSettings();
    let quota = await getQuotaSnapshot(settings, {
      cliRunner: readOnlyRunner(),
      pathValidator: (candidate) => validateAllowedReadPath(candidate, getAllowedReadRoots(store.root)),
    });
    assert.equal(quota.source, 'unavailable', 'a missing reading falls back to unavailable when the CLI also fails');
    assert.equal(quota.errorCode, 'reading-stale', 'the defined error code is shown');
    assert.equal(quota.units.length, 0);

    // 2. Corrupt (invalid JSON) readings file.
    const afterCorrupt = await mutateReadingsAndWaitForWatcher(
      service,
      'the watcher did not notify a corrupt readings file',
      (attempt) => rewriteReadings(
        fixture.readings,
        `{"schema":"quota-check/1","providers":[this is not json${' '.repeat(attempt)}`,
      ),
    );
    const corrupt = await service.readSnapshot();
    assert.ok(corrupt.revision >= afterCorrupt);
    assert.equal(corrupt.home.state, 'ready');
    assert.equal(corrupt.home.quota[0].fiveHourUsedPercent, undefined, 'an invalid-JSON reading is not projected');
    assert.ok(corrupt.revision > missing.revision);

    // 3. Truncated readings file (a valid JSON prefix cut mid-token).
    const afterTruncated = await mutateReadingsAndWaitForWatcher(
      service,
      'the watcher did not notify a truncated readings file',
      (attempt) => rewriteReadings(
        fixture.readings,
        `{"schema":"quota-check/1","runAtUtc":"2026-01-01T00:00:00.000Z","providers":[{"key":"claude","windows":{"fiveHour":{"usedPercent":${' '.repeat(attempt)}`,
      ),
    );
    const truncated = await service.readSnapshot();
    assert.ok(truncated.revision >= afterTruncated);
    assert.equal(truncated.home.state, 'ready');
    assert.equal(truncated.home.quota[0].fiveHourUsedPercent, undefined, 'a truncated reading is not projected');
    assert.ok(truncated.revision > corrupt.revision);

    // 4. Oversize but valid readings file (2 MiB of synthetic padding).
    //    The quota adapter caps the read at 1 MiB, so the defined behaviour is
    //    now "unreadable": no percentage is projected from an oversize file.
    const oversize = (attempt: number): string =>
      readingsPayload(42, { syntheticPadding: 'x'.repeat(2 * 1024 * 1024 + attempt) });
    const afterOversize = await mutateReadingsAndWaitForWatcher(
      service,
      'the watcher did not notify an oversize readings file',
      (attempt) => rewriteReadings(fixture.readings, oversize(attempt)),
    );
    const oversizeSnap = await service.readSnapshot();
    assert.ok(oversizeSnap.revision >= afterOversize);
    assert.equal(oversizeSnap.home.state, 'ready');
    assert.equal(
      oversizeSnap.home.quota[0].fiveHourUsedPercent,
      undefined,
      'an oversize reading is unreadable and no percentage is projected',
    );
    assert.ok(oversizeSnap.revision > truncated.revision);

    // 5. Oversize and invalid: still a defined fallback, never a crash.
    const afterOversizeBad = await mutateReadingsAndWaitForWatcher(
      service,
      'the watcher did not notify an oversize invalid readings file',
      (attempt) => rewriteReadings(fixture.readings, 'x'.repeat(2 * 1024 * 1024 + 1 + attempt)),
    );
    const oversizeBad = await service.readSnapshot();
    assert.ok(oversizeBad.revision >= afterOversizeBad);
    assert.equal(oversizeBad.home.state, 'ready');
    assert.equal(oversizeBad.home.quota[0].fiveHourUsedPercent, undefined, 'an oversize invalid reading falls back cleanly');
    assert.ok(oversizeBad.revision > oversizeSnap.revision);

    // 6. Recovery: the file returns to a small valid reading.
    const afterRecovered = await mutateReadingsAndWaitForWatcher(
      service,
      'the watcher did not notify the recovered readings file',
      (attempt) => rewriteReadings(fixture.readings, readingsPayload(57, { watcherRetry: attempt })),
    );
    const recovered = await service.readSnapshot();
    assert.ok(recovered.revision >= afterRecovered);
    assert.equal(recovered.home.state, 'ready');
    assert.equal(recovered.home.quota[0].fiveHourUsedPercent, 57, 'the projected value recovers after the file is valid again');
    assert.ok(recovered.revision > oversizeBad.revision, 'the recovery is a later revision');
    assert.ok(changes.length >= 6, 'every watched change notified the subscriber');

    settings = await store.getSettings();
    quota = await getQuotaSnapshot(settings, {
      cliRunner: readOnlyRunner(),
      pathValidator: (candidate) => validateAllowedReadPath(candidate, getAllowedReadRoots(store.root)),
    });
    assert.equal(quota.source, 'sunday-file', 'the recovered reading is the live source again');
    assert.equal(quota.units[0].fiveHour?.usedPercent, 57);
    assert.equal(quota.errorCode, undefined);
  } finally {
    service.stop();
  }
});

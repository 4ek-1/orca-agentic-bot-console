import './test-home-isolation-test-support';
import { afterEach, test, type TestContext } from 'node:test';
import { deleteProfileForFixture, saveProfileForFixture } from './store-test-support';
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
import { ImportRollbackError, ProfileRevisionConflictError, ProfileRollbackError, PROFILE_CREATE_REVISION, Store, defaultProfile, profileRevisionMaterial } from './store';
import * as pathContainment from './path-containment';
import { PathContainmentError } from './path-containment';
import { foldIdentifierText, fullCaseFoldEntries } from './unicode-case-fold';
import {
  PROXY_HEADERS,
  createServerV2,
  expectedRequestOrigin,
  getClientKey,
  hasProxyHeaders,
  isAllowedLoopbackHost,
  isLoopbackDirect,
  isRequestHttps,
  normalizeClientIp,
  startServerV2,
  trustedProxyForRequest,
} from './server-v2';
import { InMemoryAuthRateLimiter } from './rate-limit';
import type { CliRunner } from './adapters/orca-cli';
import { DEFAULT_QUOTA_POLICY } from './quota-policy';
import { DEFAULT_SUNDAY_THRESHOLDS_PATH } from './migration';
import { API_ROUTES } from './routes';
import { setOabcFeatureFlags } from './oabc-feature-flags';
import { opaqueDisplayId, providerDisplayLabel, PUBLIC_PROVIDER_LABELS } from './oabc-live-read';
import { SOURCE_PATH_FIELDS, type Settings } from './types';
import { createSuiteTempDir, diagnosticErrorCode } from './test-temp-dirs';
import { createNativeStagerConfig } from './native-stager-test-support';
import { installStoreWriteBarrier, isBasename, waitForStoreBarrier } from './item319-test-support';
import {
  ITEM319_W2_BOT_NAMES,
  ITEM319_W2_CHOICE_A,
  ITEM319_W2_CHOICE_B,
  ITEM319_W2_MANIFEST,
  ITEM319_W2_REVISION,
  assertW2CliAuditEmpty,
  assertZeroGuardCounters,
  deriveItem319W2ErrorCode,
  createItem319W2Root,
  item319W2Sha256,
  readW2BuilderAuditRecords,
  resolveItem319W2Tooling,
  runItem319W2BoundedProcess,
  withItem319W2Case,
  withItem319W2StandaloneCase,
  type Item319W2CaseContext,
  type Item319W2Fixture,
  type Item319W2InvocationRecord,
} from './item319-store-launcher-test-support';

const PASSWORD = 'correct-horse-battery';
const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  setOabcFeatureFlags({});
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test('B2 includes the full Nayuki MIT notice and provenance in QR source and installer resources', async () => {
  const notice = (await readFile('THIRD_PARTY_NOTICES.txt', 'utf8')).trim();
  const qrNotice = notice.split(/\r?\n\r?\nSpace Grotesk variable font/)[0].trim();
  const mitBody = (await readFile('LICENSE', 'utf8')).split(/\r?\n\r?\n/).slice(2).join('\n\n').trim();
  assert.match(notice, /Copyright \(c\) Project Nayuki\./);
  assert.match(notice, /adapted minimal subset/i);
  assert.match(notice, /89a7a08/);
  assert.match(notice, /without a recorded\s+upstream commit SHA or release version tag/i);
  assert.ok(qrNotice.replaceAll('\r\n', '\n').endsWith(mitBody.replaceAll('\r\n', '\n')));
  assert.match(notice, /Space Grotesk variable font \(SIL Open Font License 1\.1\)/);
  const source = await readFile('public/components/qr-svg.js', 'utf8');
  const header = source.match(/^\/\*\r?\n([\s\S]*?)\r?\n \*\//)?.[1] ?? '';
  assert.equal(header.split(/\r?\n/).map((line) => line.replace(/^ \* ?/, '')).join('\n'), qrNotice.replaceAll('\r\n', '\n'));
  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
  assert.equal(config.bundle.resources['../THIRD_PARTY_NOTICES.txt'], 'THIRD_PARTY_NOTICES.txt');
});

test('CSP ส่ง frame-ancestors none ทั้ง static shell และ API และ tauri.conf ตั้งค่าไว้', async () => {
  const store = await tempStore();
  const base = await start(store);

  const shell = await fetch(`${base}/`);
  assert.equal(shell.status, 200);
  const shellCsp = shell.headers.get('content-security-policy') || '';
  await shell.text();
  assert.match(shellCsp, /default-src 'self'/);
  assert.match(shellCsp, /frame-ancestors 'none'/);

  const api = await fetch(`${base}/api/auth-state`);
  const apiCsp = api.headers.get('content-security-policy') || '';
  await api.text();
  assert.match(apiCsp, /frame-ancestors 'none'/);

  const config = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));
  assert.equal(config.app.security.csp === null, false);
  assert.match(String(config.app.security.csp), /frame-ancestors 'none'/);
});

test('GET /favicon.ico serves the shipped icon instead of 404 (N2)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const response = await fetch(`${base}/favicon.ico`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/x-icon');
  const body = Buffer.from(await response.arrayBuffer());
  assert.ok(body.length > 0, 'the icon is served');
  assert.equal(body.readUInt16LE(2), 1, 'a valid ICO header');
  assert.equal(body.readUInt16LE(4), 1, 'one image in the ICO directory');
});

test('POST /api/backup/import ปิดทุกเส้นทาง: 409 RESTORE_DISABLED และ store ไม่ถูกแตะ', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const settingsFile = path.join(store.root, 'settings.json');
  const beforeSettings = await readFile(settingsFile, 'utf8');
  const beforeProfiles = await store.listProfiles();

  const payload = { profiles: [{ id: 'injected' }], settings: JSON.parse(beforeSettings) };
  for (const headers of [{ cookie }, { ...proxyHeaders, cookie }]) {
    const response = await post(base, '/api/backup/import', payload, headers);
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.code, 'RESTORE_DISABLED');
    assert.equal(body.disabled, true);
    assert.match(body.error, /restore capability OFF/);
  }
  assert.equal(await readFile(settingsFile, 'utf8'), beforeSettings);
  assert.deepEqual(await store.listProfiles(), beforeProfiles);
});

/**
 * Stateful Tailscale mock: both `serve status --json` and `funnel status --json`
 * return the shared ServeConfig shape, exactly like upstream Tailscale.
 */
function createFakeRunner(): CliRunner {
  let door: 'off' | 'funnel' | 'serve' = 'off';
  const config = (): string => {
    if (door === 'off') return '{}';
    return JSON.stringify({
      TCP: { '443': { HTTPS: true } },
      Web: { 'test-node.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
      ...(door === 'funnel' ? { AllowFunnel: { 'test-node.example.ts.net:443': true } } : {}),
    });
  };
  return async (file, args) => {
    if (file === 'tailscale') {
      if (args[0] === 'version') return { stdout: '1.104.7\n', stderr: '' };
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'test-node.example.ts.net.' } }),
          stderr: '',
        };
      }
      if ((args[0] === 'serve' || args[0] === 'funnel') && args.includes('status')) {
        return { stdout: config(), stderr: '' };
      }
      if (args[0] === 'serve' && args[1] === 'reset') {
        door = door === 'serve' ? 'off' : door;
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'funnel' && args[1] === 'reset') {
        door = door === 'funnel' ? 'off' : door;
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'funnel' && args.includes('--bg')) {
        door = 'funnel';
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'serve' && args.includes('--bg')) {
        door = 'serve';
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }
    if (file === 'cloudflared') throw new Error('cloudflared is not installed');
    if (file === 'orca') return { stdout: JSON.stringify({ ok: true, result: { bots: [] } }), stderr: '' };
    throw new Error(`unexpected command in test: ${file}`);
  };
}

async function tempStore(): Promise<Store> {
  const dir = await createSuiteTempDir('orca-console-w3-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  // The home isolation preload put every default source path under the suite
  // temp root. Write a synthetic catalog there; no settings.json is added to
  // the store root because other tests inspect that inventory.
  const optionsPath = path.join(os.homedir(), '.orca', 'bots', 'sunday', 'data', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {},
  }));
  return store;
}

async function start(
  store: Store,
  options: {
    rateLimiter?: InMemoryAuthRateLimiter;
    now?: () => number;
    delay?: (ms: number) => Promise<void>;
    remote?: Settings['remoteAccess']['mode'] | false;
    cliRunner?: CliRunner;
    oabcPollMs?: number;
  } = {},
): Promise<string> {
  if (options.remote !== false) await setRemoteMode(store, options.remote ?? 'tailscale-funnel');
  const server = createServerV2(store, {
    publicDir: path.resolve('public'),
    cliRunner: options.cliRunner ?? createFakeRunner(),
    rateLimiter: options.rateLimiter,
    now: options.now,
    delay: options.delay,
    oabcPollMs: options.oabcPollMs,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

const jsonHeaders = { 'content-type': 'application/json' };
const tailscaleHost = 'test-node.example.ts.net';
const cloudflareHost = 'console.example.test';
const proxyHeaders = {
  'x-forwarded-host': tailscaleHost,
  'x-forwarded-proto': 'https',
  'x-forwarded-for': '198.51.100.10',
};
const cloudflareHeaders = {
  host: cloudflareHost,
  'x-forwarded-proto': 'https',
  'cf-access-jwt-assertion': 'header.payload.signature',
};

function post(base: string, route: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${base}${route}`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...headers },
    body: JSON.stringify(body ?? {}),
  });
}

/**
 * Item 283 G1: every profile mutation proves the revision it read. Tests that
 * are not about CAS take the current revision from the same store (or the
 * profile object returned by `/api/state`, which already carries `revision`).
 */
async function withRevision<T extends { id?: unknown }>(
  store: Store,
  profile: T,
): Promise<T & { expectedRevision: string }> {
  const id = typeof profile.id === 'string' ? profile.id : '';
  const current = id ? await store.profileRevisionFor(id) : null;
  return { ...profile, expectedRevision: current ?? PROFILE_CREATE_REVISION };
}

/**
 * Item 283 G1 M2: Activate/Delete also prove the active selection. Tests that
 * are not about selection CAS take both revisions from the same store.
 */
async function withSelectionRevision<T extends { id?: unknown }>(
  store: Store,
  body: T,
): Promise<T & { expectedRevision: string; expectedActiveRevision: string }> {
  return { ...(await withRevision(store, body)), expectedActiveRevision: await store.activeRevision() };
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Raw HTTP helper so tests can set Host / Origin / Sec-Fetch-Site. */
function rawRequest(
  port: number,
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers,
    }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: data }));
    });
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

async function setupPassword(base: string, password = PASSWORD): Promise<string> {
  const response = await post(base, '/api/setup', { password });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0];
}

async function login(base: string, password: string, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<Response> {
  return post(base, '/api/login', { password, ...extra }, headers);
}

async function setRemoteMode(store: Store, mode: Settings['remoteAccess']['mode']): Promise<void> {
  const settings = await store.getSettings();
  await store.saveSettings({
    remoteAccess: {
      ...settings.remoteAccess,
      mode,
      tailscaleFunnel: { url: `https://${tailscaleHost}` },
      tailscaleServe: { url: `https://${tailscaleHost}` },
      cloudflareTunnel: {
        configured: true, hostname: cloudflareHost, tunnelName: 'console-test', accessConfigured: true,
      },
    },
  });
}

// ---------------------------------------------------------------------------
// H3-1/H3-2 · bind address, health, zero unauthenticated endpoints
// ---------------------------------------------------------------------------

test('bind 127.0.0.1, /api/health เปิดเฉพาะ direct loopback และ /api/auth-state ไม่รั่วข้อมูล', async () => {
  const store = await tempStore();
  const started = await startServerV2(store, {
    port: 0,
    publicDir: path.resolve('public'),
    cliRunner: createFakeRunner(),
  });
  servers.push(started.server);
  const address = started.server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(address.address, '127.0.0.1');
  assert.equal(address.port, started.port);
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.bindHost, '127.0.0.1');
  assert.equal(typeof healthBody.version, 'string');
  assert.equal(healthBody.mode, 'off');
  // Defect 4: the REST health payload reports the listener's real port,
  // even though settings.json still says 3000.
  assert.equal(healthBody.port, address.port);
  assert.equal(healthBody.port, started.port);
  assert.notEqual(healthBody.port, 3000);

  assert.equal((await fetch(`${base}/api/health`, { headers: proxyHeaders })).status, 403);
  await setRemoteMode(store, 'tailscale-funnel');
  assert.equal((await fetch(`${base}/api/health`, { headers: proxyHeaders })).status, 401);

  // Defect 1: a fresh install must not reveal `needsSetup: true` to the public.
  const remoteState = await fetch(`${base}/api/auth-state`, { headers: proxyHeaders });
  assert.equal(remoteState.status, 200);
  assert.deepEqual(await remoteState.json(), {
    authenticated: false,
    needsSetup: false,
    settingsError: false,
    isLoopbackDirect: false,
  });

  const loopbackState = await (await fetch(`${base}/api/auth-state`)).json();
  assert.deepEqual(loopbackState, {
    authenticated: false,
    needsSetup: true,
    settingsError: false,
    isLoopbackDirect: true,
    requirePasswordOnPc: true,
    hasPassword: false,
    setupRequiredOnPc: true,
  });

  await setupPassword(base);
  const initializedRemote = await (await fetch(`${base}/api/auth-state`, { headers: proxyHeaders })).json();
  assert.deepEqual(initializedRemote, {
    authenticated: false,
    needsSetup: false,
    settingsError: false,
    isLoopbackDirect: false,
  });
});

test('zero unauthenticated endpoints ผ่าน proxy/Funnel และ loopback-only ต้องได้ 403', async () => {
  const store = await tempStore();
  const base = await start(store);
  await setupPassword(base);
  const endpoints: Array<[string, string]> = [
    ['GET', '/api/state'],
    ['GET', '/api/devices'],
    ['GET', '/api/quota'],
    ['GET', '/api/quota-policy'],
    ['GET', '/api/departments'],
    ['GET', '/api/remote-access'],
    ['GET', '/api/backup/export'],
    ['POST', '/api/profiles'],
    ['POST', '/api/settings'],
  ];
  for (const [method, route] of endpoints) {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { ...jsonHeaders, ...proxyHeaders },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(response.status, 401, `${method} ${route} must be 401 without a session`);
  }

  assert.equal((await post(base, '/api/setup', { password: PASSWORD }, proxyHeaders)).status, 403);
  assert.equal((await post(base, '/api/pairing/create', {}, proxyHeaders)).status, 403);
  assert.equal((await fetch(`${base}/api/pairing/pending`, { method: 'DELETE', headers: proxyHeaders })).status, 403);
  assert.equal((await post(base, '/api/devices/revoke-all', {}, proxyHeaders)).status, 403);
});

test('quota-policy read/write is owner-PC only and requires current password', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const read = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
  assert.equal(read.status, 200);
  const snapshot = await read.json();
  assert.equal(snapshot.policy.reserveFor.mode, 'main');
  assert.ok(Array.isArray(snapshot.reserveProviders));
  assert.match(snapshot.relationRevision, /^[a-f0-9]{64}$/, 'the live relation revision is returned');

  const remoteWrite = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
  }, { ...proxyHeaders, cookie });
  assert.equal(remoteWrite.status, 403);

  const noPassword = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
  }, { cookie });
  assert.equal(noPassword.status, 403);

  const wrongPassword = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: 'wrong-password',
  }, { cookie });
  assert.equal(wrongPassword.status, 403);

  const saved = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(saved.status, 200);
  const body = await saved.json();
  assert.equal(body.ok, true);
  assert.equal(body.revision, snapshot.revision + 1);
  assert.equal(body.relationRevision, snapshot.relationRevision);
});

test('M2 quota-policy round-trip POST stays 200 across repeated owner writes', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  // A read-write-read loop must never surface a transient lock/rename failure
  // as a 500 (the Windows flake reported in the round-3 review).
  let revision = 0;
  for (let round = 0; round < 5; round += 1) {
    const read = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
    assert.equal(read.status, 200, `round ${round} GET`);
    const snapshot = await read.json();
    assert.equal(snapshot.revision, revision, `round ${round} revision`);

    const saved = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: revision,
      expectedRelationRevision: snapshot.relationRevision,
      policy: snapshot.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    const savedBody = await saved.json();
    assert.equal(
      saved.status,
      200,
      `round ${round} POST must be 200, got ${saved.status}: ${JSON.stringify(savedBody)}`,
    );
    assert.equal(savedBody.ok, true);
    revision += 1;
    assert.equal(savedBody.revision, revision);
  }
});


test('quota-policy resolves custom reserve bots and only real department-head coordinators', async () => {
  const store = await tempStore();
  const departmentsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(departmentsPath), { recursive: true });
  await writeFile(departmentsPath, JSON.stringify({
    departments: {
      research: { label: 'Research', bot: 'Saturday' },
      systems: { label: 'Systems', bot: 'Monday' },
    },
  }));
  await store.saveSettings({ optionsPath: departmentsPath, coordinatorProvider: 'codex' });

  const bots = [
    { id: 'b-friday', name: 'Friday', agent: 'claude', paused: false },
    { id: 'b-saturday', name: 'Saturday', agent: 'antigravity', paused: false },
    { id: 'b-monday', name: 'Monday', agent: 'opencode', paused: false },
    { id: 'b-wednesday', name: 'Wednesday', agent: 'claude', paused: false },
  ];
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);

  const allCoordinators = {
    ...DEFAULT_QUOTA_POLICY,
    reserveFor: { mode: 'allCoordinators' as const, bots: [] },
  };
  const first = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'edit',
    expectedRevision: 0,
    policy: allCoordinators,
  });
  assert.equal(first.ok, true);

  const read = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
  assert.equal(read.status, 200);
  const snapshot = await read.json();
  // Main provider (codex) + department heads only: Friday/Wednesday are
  // worker-only claude bots and must not become reserve providers.
  assert.deepEqual([...snapshot.reserveProviders].sort(), ['antigravity', 'codex', 'opencodeGo']);
  // Display names are sanitized through the approved-label allowlist; the raw
  // internal bot names must never serialize.
  assert.deepEqual(
    snapshot.liveCoordinators.map((bot: any) => bot.name).sort(),
    snapshot.liveCoordinators.map((bot: any) => `Bot (${bot.id})`).sort(),
  );
  for (const bot of snapshot.liveCoordinators) {
    assert.equal(bot.name.includes('Monday') || bot.name.includes('Saturday'), false);
    assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
    assert.equal(bot.id.includes('b-monday') || bot.id.includes('b-saturday'), false);
  }

  const custom = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'edit',
    expectedRevision: first.ok ? first.revision : 0,
    policy: { ...allCoordinators, reserveFor: { mode: 'custom', bots: ['b-friday'] } },
  });
  assert.equal(custom.ok, true);
  const customRead = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
  const customSnapshot = await customRead.json();
  assert.deepEqual(customSnapshot.reserveProviders, ['claude'], 'custom IDs resolve to their provider keys');

  const unknown = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'edit',
    expectedRevision: custom.ok ? custom.revision : 0,
    policy: { ...allCoordinators, reserveFor: { mode: 'custom', bots: ['b-missing'] } },
  });
  assert.equal(unknown.ok, true);
  const unknownRead = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
  const unknownSnapshot = await unknownRead.json();
  assert.deepEqual(unknownSnapshot.reserveProviders, [], 'an unresolved custom selection stays an empty set');
  assert.equal(unknownSnapshot.derived.dispatchBlocked, true);
});

test('quota-policy owner re-auth holds the settings guard through discovery and the write', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  let releaseBotList: () => void = () => {};
  let enteredBotList: () => void = () => {};
  const entered = new Promise<void>((resolve) => { enteredBotList = resolve; });
  let listCalls = 0;
  let blockNextList = false;
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      listCalls += 1;
      if (blockNextList) {
        blockNextList = false;
        enteredBotList();
        await new Promise<void>((resolve) => { releaseBotList = resolve; });
      }
      return { stdout: JSON.stringify({ ok: true, result: { bots: [] } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  const before = await store.getSettings();
  const snapshot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;

  blockNextList = true;
  const saving = post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: 0,
    expectedRelationRevision: snapshot.relationRevision,
    policy: DEFAULT_QUOTA_POLICY,
    currentPassword: PASSWORD,
  }, { cookie });
  await entered;

  let passwordChanged = false;
  const rotation = store.changePassword(PASSWORD, 'rotated-password-456', {}).then((result) => {
    passwordChanged = true;
    return result;
  });
  // The guarded section holds the same in-process queue + settings.lock as
  // changePassword, so rotation must still be waiting while discovery runs.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(passwordChanged, false, 'password rotation must wait for the quota settings guard');

  releaseBotList();
  const [saved, rotated] = await Promise.all([saving, rotation]);
  assert.equal(saved.status, 200);
  assert.equal(rotated.ok, true);
  const after = await store.getSettings();
  assert.notEqual(after.passwordHash, before.passwordHash);
  const quota = await store.readQuotaPolicy();
  assert.equal(quota.revision, 1, 'the quota write completed under the guard');
});




// ---------------------------------------------------------------------------
// H3-3 · rate limit, progressive delay, lockout, global remote bucket
// ---------------------------------------------------------------------------

test('ล็อกอินผิด: หน่วง 1s/3s แล้วล็อก 15 นาที พร้อม Retry-After', async () => {
  const store = await tempStore();
  const base = await start(store);
  await setupPassword(base);
  const attacker = { ...proxyHeaders, 'x-forwarded-for': '203.0.113.5' };

  const times: number[] = [];
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const startedAt = Date.now();
    const response = await login(base, 'wrong-password', attacker);
    times.push(Date.now() - startedAt);
    assert.equal(response.status, 401, `attempt ${attempt}`);
  }
  assert.ok(times[0] < 800, `attempt 1 should be fast, was ${times[0]}ms`);
  assert.ok(times[1] < 800, `attempt 2 should be fast, was ${times[1]}ms`);
  assert.ok(times[2] >= 900, `attempt 3 should be delayed ~1s, was ${times[2]}ms`);
  assert.ok(times[3] >= 2900, `attempt 4 should be delayed ~3s, was ${times[3]}ms`);

  const locked = await login(base, 'wrong-password', attacker);
  assert.equal(locked.status, 429);
  const retryAfter = Number(locked.headers.get('retry-after'));
  assert.ok(retryAfter >= 890 && retryAfter <= 900, `Retry-After must be ~900s, was ${retryAfter}`);
  const body = await locked.json();
  assert.equal(body.retryAfterSec, retryAfter);
  assert.equal((await login(base, PASSWORD, attacker)).status, 429);
});

test('การแลกรหัสจับคู่ก็ถูกล็อกด้วย และเพดานรวม remote ไม่ล็อกเครื่องคอมหลัก', async () => {
  const store = await tempStore();
  const base = await start(store);
  await setupPassword(base);
  await setRemoteMode(store, 'tailscale-funnel');
  const attacker = { ...proxyHeaders, 'x-forwarded-for': '203.0.113.9' };
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const response = await post(base, '/api/pairing/redeem', { code: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF' }, attacker);
    assert.equal(response.status, 401, `redeem attempt ${attempt}`);
  }
  const locked = await post(base, '/api/pairing/redeem', { code: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF' }, attacker);
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) >= 890);

  // A different remote IP is still not blocked by the per-IP lock.
  const other = await post(base, '/api/pairing/redeem', { code: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF' }, {
    ...proxyHeaders,
    'x-forwarded-for': '203.0.113.10',
  });
  assert.equal(other.status, 401);

  // 15 failures across many remote IPs lock the whole remote side…
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await post(base, '/api/pairing/redeem', { code: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF' }, {
      ...proxyHeaders,
      'x-forwarded-for': `198.51.100.${attempt + 1}`,
    });
  }
  const remoteLogin = await login(base, PASSWORD, {
    ...proxyHeaders,
    'x-forwarded-for': '198.51.100.200',
  });
  assert.equal(remoteLogin.status, 429);
  // …but the main PC (direct loopback) still signs in normally.
  assert.equal((await login(base, PASSWORD)).status, 200);
});

// ---------------------------------------------------------------------------
// H3-4 · pairing flow end to end + revoke
// ---------------------------------------------------------------------------

test('จับคู่มือถือ E2E: สร้างเฉพาะ loopback, redeem ใช้ครั้งเดียว, cookie Secure, เพิกถอนแล้ว 401', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  assert.equal((await post(base, '/api/pairing/create', {}, { ...proxyHeaders, cookie })).status, 403);

  const created = await post(base, '/api/pairing/create', {}, { cookie });
  assert.equal(created.status, 200);
  const pairing = await created.json();
  assert.match(pairing.code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
  assert.ok(Date.parse(pairing.expiresAt) > Date.now());
  assert.match(pairing.pairPath, /^\/#pair=/);
  assert.ok(pairing.pairUrl.endsWith(pairing.pairPath));

  const redeemHeaders = { ...proxyHeaders, 'x-forwarded-for': '203.0.113.30', 'user-agent': 'TestPhone/1.0' };
  const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: 'มือถือทดสอบ' }, redeemHeaders);
  assert.equal(redeemed.status, 200);
  const setCookie = redeemed.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Secure/);
  const redeemedBody = await redeemed.json();
  assert.equal(redeemedBody.ok, true);
  assert.equal(redeemedBody.device.name, 'มือถือทดสอบ');
  assert.match(redeemedBody.token, /^[A-Za-z0-9_-]{40,}$/);

  const second = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: 'ซ้ำ' }, redeemHeaders);
  assert.equal(second.status, 401);

  const bearer = { authorization: `Bearer ${redeemedBody.token}` };
  const stateResponse = await fetch(`${base}/api/state`, { headers: bearer });
  assert.equal(stateResponse.status, 200);
  const stateBody = await stateResponse.json();
  assert.equal('passwordHash' in stateBody.settings, false);
  assert.equal('passwordSalt' in stateBody.settings, false);

  const devices = await (await fetch(`${base}/api/devices`, { headers: bearer })).json();
  assert.equal(devices.devices.length, 1);
  assert.equal(devices.devices[0].name, 'มือถือทดสอบ');
  assert.equal(typeof devices.devices[0].lastUsedAt, 'string');
  assert.equal(devices.devices[0].isCurrent, true);
  assert.equal('tokenHash' in devices.devices[0], false);

  const revoked = await fetch(`${base}/api/devices/${devices.devices[0].id}`, { method: 'DELETE', headers: bearer });
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer })).status, 401);
});

// ---------------------------------------------------------------------------
// H3-5 · remote access switching is loopback-only
// ---------------------------------------------------------------------------

test('สลับโหมดระยะไกลได้เฉพาะ loopback และปฏิเสธ Cloudflare ที่ยังไม่ตั้งค่า', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const fromPhone = await post(base, '/api/remote-access/mode', { mode: 'tailscale-funnel' }, { ...proxyHeaders, cookie });
  assert.equal(fromPhone.status, 403);

  for (const mode of ['tailscale-funnel', 'tailscale-serve', 'off']) {
    const body = mode === 'off' ? { mode } : { mode, currentPassword: PASSWORD };
    const response = await post(base, '/api/remote-access/mode', body, { cookie });
    assert.equal(response.status, 200, `switch to ${mode}`);
    const bodyJson = await response.json();
    assert.equal(bodyJson.ok, true);
    const status = await (await fetch(`${base}/api/remote-access`, { headers: { cookie } })).json();
    assert.equal(status.status.mode, mode);
    assert.equal(status.canManageRemoteAccess, true);
  }

  const settingsFile = path.join(store.root, 'settings.json');
  assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')).remoteAccess.mode, 'off');

  const cloudflare = await post(base, '/api/remote-access/mode', { mode: 'cloudflare-tunnel', currentPassword: PASSWORD }, { cookie });
  assert.equal(cloudflare.status, 400);
  const cloudflareBody = await cloudflare.json();
  assert.match(cloudflareBody.error, /โดเมน|cloudflared|Named Tunnel/);

  const quickTunnel = await post(base, '/api/remote-access/mode', {
    mode: 'cloudflare-tunnel',
    currentPassword: PASSWORD,
    cloudflareTunnel: { configured: true, hostname: 'random.trycloudflare.com', tunnelName: 'x', accessConfigured: true },
  }, { cookie });
  assert.equal(quickTunnel.status, 400);
  assert.match((await quickTunnel.json()).error, /Quick Tunnel/);
});

test('เปิดโหมดสาธารณะต้องยืนยันรหัสผ่านเจ้าของทุกครั้ง และ /api/settings ห้ามข้ามด่าน', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  const modeOf = async (): Promise<string> =>
    JSON.parse(await readFile(path.join(store.root, 'settings.json'), 'utf8')).remoteAccess.mode;

  const missing = await post(base, '/api/remote-access/mode', { mode: 'tailscale-funnel' }, { cookie });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal(await modeOf(), 'off', 'a request without re-auth must not open the door');

  const wrong = await post(base, '/api/remote-access/mode', { mode: 'tailscale-funnel', currentPassword: 'wrong-password-1' }, { cookie });
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.json()).code, 'OWNER_REAUTH_INVALID');
  assert.equal(await modeOf(), 'off');

  const allowed = await post(base, '/api/remote-access/mode', { mode: 'tailscale-funnel', currentPassword: PASSWORD }, { cookie });
  assert.equal(allowed.status, 200);
  assert.equal(await modeOf(), 'tailscale-funnel');

  // The generic settings endpoint cannot flip the mode to public either.
  const current = JSON.parse(await readFile(path.join(store.root, 'settings.json'), 'utf8'));
  const settingsNoProof = await post(base, '/api/settings', {
    remoteAccess: { ...current.remoteAccess, mode: 'cloudflare-tunnel' },
  }, { cookie });
  assert.equal(settingsNoProof.status, 403);
  assert.equal((await settingsNoProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal(await modeOf(), 'tailscale-funnel');

  const settingsWrong = await post(base, '/api/settings', {
    remoteAccess: { ...current.remoteAccess, mode: 'cloudflare-tunnel' },
    currentPassword: 'wrong-password-1',
  }, { cookie });
  assert.equal(settingsWrong.status, 403);
  assert.equal(await modeOf(), 'tailscale-funnel');

  const settingsAllowed = await post(base, '/api/settings', {
    remoteAccess: { ...current.remoteAccess, mode: 'cloudflare-tunnel' },
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(settingsAllowed.status, 200);
  assert.equal(await modeOf(), 'cloudflare-tunnel');
});

test('settings race: a stale current-mode read cannot reopen a public door without owner proof', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const modeOf = async (): Promise<string> =>
    JSON.parse(await readFile(path.join(store.root, 'settings.json'), 'utf8')).remoteAccess.mode;

  assert.equal((await post(base, '/api/remote-access/mode', {
    mode: 'tailscale-funnel',
    currentPassword: PASSWORD,
  }, { cookie })).status, 200);
  assert.equal(await modeOf(), 'tailscale-funnel');

  // Snapshot of the public mode the settings request will claim it saw.
  const stale = await store.getSettings();
  assert.equal(stale.remoteAccess.mode, 'tailscale-funnel');

  // Deterministic interleaving of the old check-then-write race: the settings
  // handler's mode read resolves to the public snapshot, while an authenticated
  // `off` switch commits during that same read and lands on disk first. If the
  // handler compared against a separately read current mode, it would skip
  // proof and save the stale public value afterwards. The fix always requires
  // proof for a public mode, so this request must fail before any write.
  const originalGetSettings = store.getSettings.bind(store);
  let armed = true;
  (store as any).getSettings = async () => {
    if (!armed) return originalGetSettings();
    armed = false;
    const off = await post(base, '/api/remote-access/mode', { mode: 'off' }, { cookie });
    assert.equal(off.status, 200, 'the concurrent off switch commits during the stale read');
    return stale;
  };
  try {
    const raced = await post(base, '/api/settings', {
      remoteAccess: { ...stale.remoteAccess, mode: 'tailscale-funnel' },
    }, { cookie });
    assert.equal(raced.status, 403);
    assert.equal((await raced.json()).code, 'OWNER_PASSWORD_REQUIRED');
  } finally {
    (store as any).getSettings = originalGetSettings;
  }
  assert.equal(armed, false, 'the interleaved off switch ran during the settings read');
  assert.equal(await modeOf(), 'off', 'an unproven stale public write must not reopen the door');
});

test('mode endpoint: password rotation before connector apply returns 409 and starts no public connector', async () => {
  const store = await tempStore();
  const baseRunner = createFakeRunner();
  let publicConnectorStarts = 0;
  const runner: CliRunner = async (file, args) => {
    if (file === 'tailscale' && args[0] === 'funnel' && args.includes('--bg')) {
      publicConnectorStarts += 1;
    }
    return baseRunner(file, args);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);

  const originalGetCredentials = store.getOwnerCredentialProof.bind(store);
  const originalHash = (await store.getSettings()).passwordHash;
  let rotated = false;
  (store as any).getOwnerCredentialProof = async () => {
    const snapshot = await originalGetCredentials();
    if (!rotated) {
      rotated = true;
      // Rotate right after verifyOwnerReauth read the credential and before the
      // handler enters the settings mutation guard. The connector apply must not
      // run on the stale proof, even though the initial password check passed.
      const rotation = await store.changePassword(PASSWORD, 'rotated-password-456', {});
      assert.equal(rotation.ok, true);
    }
    return snapshot;
  };
  try {
    const stale = await post(base, '/api/remote-access/mode', {
      mode: 'tailscale-funnel',
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'OWNER_REAUTH_STALE');
  } finally {
    (store as any).getOwnerCredentialProof = originalGetCredentials;
  }
  assert.equal(rotated, true, 'the password rotated between proof verification and connector apply');

  const after = await store.getSettings();
  assert.equal(after.remoteAccess.mode, 'off', 'the stale public switch must not persist a public mode');
  assert.notEqual(after.passwordHash, originalHash);
  assert.equal(publicConnectorStarts, 0, 'a stale proof must not start a public connector');
});

test('/api/settings connector trust change while a public mode is active requires owner proof without a mode field', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const before = await store.getSettings();
  assert.equal(before.remoteAccess.mode, 'tailscale-funnel');
  assert.equal(before.remoteAccess.cloudflareTunnel.accessConfigured, true);
  const { mode: _publicMode, ...remoteWithoutMode } = before.remoteAccess;
  const connectorChange = {
    ...remoteWithoutMode,
    cloudflareTunnel: { ...before.remoteAccess.cloudflareTunnel, accessConfigured: false },
  };

  const noProof = await post(base, '/api/settings', { remoteAccess: connectorChange }, { cookie });
  assert.equal(noProof.status, 403);
  assert.equal((await noProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await store.getSettings()).remoteAccess.cloudflareTunnel.accessConfigured, true);
  assert.equal((await store.getSettings()).remoteAccess.mode, 'tailscale-funnel');

  const withProof = await post(base, '/api/settings', {
    remoteAccess: connectorChange,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(withProof.status, 200);
  const after = await store.getSettings();
  assert.equal(after.remoteAccess.cloudflareTunnel.accessConfigured, false);
  assert.equal(after.remoteAccess.mode, 'tailscale-funnel');
});

test('Tailscale Serve mode and URL/trust changes require owner re-auth through both routes', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const modeOf = async (): Promise<string> =>
    JSON.parse(await readFile(path.join(store.root, 'settings.json'), 'utf8')).remoteAccess.mode;

  // L1: the Serve URL is a trust anchor even while the mode is `off`; changing
  // it must require the owner password without flipping the mode.
  const beforeOff = await store.getSettings();
  assert.equal(beforeOff.remoteAccess.mode, 'off');
  const offUrlChange = {
    ...beforeOff.remoteAccess,
    tailscaleServe: { url: 'https://off-mode-node.example.ts.net' },
  };
  const offNoProof = await post(base, '/api/settings', { remoteAccess: offUrlChange }, { cookie });
  assert.equal(offNoProof.status, 403);
  assert.equal((await offNoProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, beforeOff.remoteAccess.tailscaleServe.url);
  const offWithProof = await post(base, '/api/settings', {
    remoteAccess: offUrlChange,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(offWithProof.status, 200);
  assert.equal((await store.getSettings()).remoteAccess.mode, 'off', 'the mode must stay off');
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, 'https://off-mode-node.example.ts.net');

  // POST /api/remote-access/mode: switching to Serve needs the password.
  const noProof = await post(base, '/api/remote-access/mode', { mode: 'tailscale-serve' }, { cookie });
  assert.equal(noProof.status, 403);
  assert.equal((await noProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal(await modeOf(), 'off');

  const withProof = await post(base, '/api/remote-access/mode', {
    mode: 'tailscale-serve',
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(withProof.status, 200);
  assert.equal(await modeOf(), 'tailscale-serve');

  // POST /api/settings: changing the Serve URL without a mode field is a
  // trust change while Serve is active and must also require proof.
  const before = await store.getSettings();
  const { mode: _serveMode, ...remoteWithoutMode } = before.remoteAccess;
  const serveChange = {
    ...remoteWithoutMode,
    tailscaleServe: { url: 'https://other-node.example.ts.net' },
  };
  const settingsNoProof = await post(base, '/api/settings', { remoteAccess: serveChange }, { cookie });
  assert.equal(settingsNoProof.status, 403);
  assert.equal((await settingsNoProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, before.remoteAccess.tailscaleServe.url);

  const settingsWithProof = await post(base, '/api/settings', {
    remoteAccess: serveChange,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(settingsWithProof.status, 200);
  const after = await store.getSettings();
  assert.equal(after.remoteAccess.mode, 'tailscale-serve');
  assert.equal(after.remoteAccess.tailscaleServe.url, 'https://other-node.example.ts.net');
});

test('a stale owner proof after concurrent password rotation is rejected without mutating settings/mode', async (t) => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const before = await store.getSettings();
  assert.equal(before.remoteAccess.mode, 'tailscale-funnel');
  const { mode: _publicMode, ...remoteWithoutMode } = before.remoteAccess;
  const connectorChange = {
    ...remoteWithoutMode,
    cloudflareTunnel: { ...before.remoteAccess.cloudflareTunnel, accessConfigured: false },
  };

  const guarded = store.saveSettingsWithOwnerProof.bind(store);
  let rotated = false;
  t.mock.method(store, 'saveSettingsWithOwnerProof', async (
    patch: Partial<Settings>,
    proof: Parameters<Store['saveSettingsWithOwnerProof']>[1],
    proofRequired: Parameters<Store['saveSettingsWithOwnerProof']>[2],
  ) => {
    const rotation = await store.changePassword(PASSWORD, 'rotated-password-456', {});
    assert.equal(rotation.ok, true);
    rotated = true;
    return guarded(patch, proof, proofRequired);
  });

  const stale = await post(base, '/api/settings', {
    remoteAccess: connectorChange,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'OWNER_REAUTH_STALE');
  assert.equal(rotated, true, 'the password rotated between proof and commit');

  const after = await store.getSettings();
  assert.equal(after.remoteAccess.mode, before.remoteAccess.mode);
  assert.equal(
    after.remoteAccess.cloudflareTunnel.accessConfigured,
    before.remoteAccess.cloudflareTunnel.accessConfigured,
  );
  assert.notEqual(after.passwordHash, before.passwordHash);
});

// ---------------------------------------------------------------------------
test('non-string Serve URL is normalized and a clearing change still needs owner proof in mode off', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const seeded = await store.getSettings();
  await store.saveSettings({
    remoteAccess: {
      ...seeded.remoteAccess,
      tailscaleServe: { url: 'https://trusted-node.example.ts.net' },
    },
  });

  // A non-string URL is coerced to '' exactly like migrateSettings; clearing a
  // trusted URL is a trust change and must require owner proof even off.
  const noProof = await post(base, '/api/settings', {
    remoteAccess: { mode: 'off', tailscaleServe: { url: 42 } },
  }, { cookie });
  assert.equal(noProof.status, 403);
  assert.equal((await noProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, 'https://trusted-node.example.ts.net');

  const withProof = await post(base, '/api/settings', {
    remoteAccess: { mode: 'off', tailscaleServe: { url: 42 } },
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(withProof.status, 200);
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, '');
  assert.equal((await store.getSettings()).remoteAccess.mode, 'off');

  // When the normalized URL is unchanged, a non-string value is not a trust
  // change and must not silently skip the request.
  const noChange = await post(base, '/api/settings', {
    remoteAccess: { mode: 'off', tailscaleServe: { url: null } },
  }, { cookie });
  assert.equal(noChange.status, 200);
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, '');
});

test('a Serve URL change is evaluated against the locked current settings, not a stale pre-read', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const seeded = await store.getSettings();
  const lockedUrl = 'https://locked-node.example.ts.net';
  await store.saveSettings({
    remoteAccess: { ...seeded.remoteAccess, tailscaleServe: { url: lockedUrl } },
  });

  const originalGetSettings = store.getSettings.bind(store);
  let staleReads = 1;
  (store as any).getSettings = async () => {
    const real = await originalGetSettings();
    if (staleReads > 0) {
      staleReads -= 1;
      // Simulate a pre-lock snapshot that already matches the requested URL,
      // while a concurrent writer has since changed the locked setting.
      return {
        ...real,
        remoteAccess: { ...real.remoteAccess, tailscaleServe: { url: 'https://stale-node.example.ts.net' } },
      };
    }
    return real;
  };

  try {
    const response = await post(base, '/api/settings', {
      remoteAccess: { mode: 'off', tailscaleServe: { url: 'https://stale-node.example.ts.net' } },
    }, { cookie });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'OWNER_PASSWORD_REQUIRED');
  } finally {
    (store as any).getSettings = originalGetSettings;
  }
  assert.equal((await store.getSettings()).remoteAccess.tailscaleServe.url, lockedUrl, 'the unproven change is not written');
  assert.equal((await store.getSettings()).remoteAccess.mode, 'off');
});

// H3-6 · previous security requirements
// ---------------------------------------------------------------------------

test('ตั้งรหัสครั้งแรก atomic เฉพาะ loopback: ผ่าน proxy 403, พร้อมกันได้ 200 และ 409', async () => {
  const store = await tempStore();
  const base = await start(store);

  assert.equal((await post(base, '/api/setup', { password: PASSWORD }, proxyHeaders)).status, 403);

  const [first, second] = await Promise.all([
    post(base, '/api/setup', { password: PASSWORD }),
    post(base, '/api/setup', { password: PASSWORD }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  assert.equal((await post(base, '/api/setup', { password: PASSWORD })).status, 409);
});

test('บอดี้เกิน 16 KB ได้ 413, scrypt เกิน 2 งานได้ 429, และ cookie เป็น Secure เฉพาะ HTTPS จาก loopback', async () => {
  const store = await tempStore();
  const base = await start(store);
  await setupPassword(base);

  const huge = await post(base, '/api/login', { password: 'x'.repeat(17 * 1024) });
  assert.equal(huge.status, 413);

  const [a, b, c] = await Promise.all([
    login(base, PASSWORD, { ...proxyHeaders, 'x-forwarded-for': '203.0.113.41' }),
    login(base, PASSWORD, { ...proxyHeaders, 'x-forwarded-for': '203.0.113.42' }),
    login(base, PASSWORD, { ...proxyHeaders, 'x-forwarded-for': '203.0.113.43' }),
  ]);
  const statuses = [a.status, b.status, c.status].sort();
  assert.deepEqual(statuses, [200, 200, 429]);

  const secure = await login(base, PASSWORD, proxyHeaders, { rememberMe: true });
  assert.equal(secure.status, 200);
  const secureCookie = secure.headers.get('set-cookie') || '';
  assert.match(secureCookie, /Max-Age=2592000/);
  assert.match(secureCookie, /Secure/);

  const plain = await login(base, PASSWORD);
  assert.equal(plain.status, 200);
  assert.equal(/Secure/.test(plain.headers.get('set-cookie') || ''), false);
});

test('Bearer, UNC 400, path traversal 404 และ fail-closed 503 เมื่อ settings เสีย', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const login = await post(base, '/api/login', { password: PASSWORD });
  assert.equal(login.status, 200);
  const token = (await login.json()).token as string;
  assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } })).status, 200);

  const unc = await post(base, '/api/settings', {
    optionsPath: '\\\\server\\share\\options.json',
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(unc.status, 400);
  assert.match((await unc.json()).error, /UNC|เครือข่าย|device path/);

  assert.equal((await fetch(`${base}/%2e%2e%2f%2e%2e%2fpackage.json`)).status, 404);

  const corruptStore = await tempStore();
  await writeFile(path.join(corruptStore.root, 'settings.json'), '{ this is not json');
  const corruptBase = await start(corruptStore, { remote: false });
  const authState = await (await fetch(`${corruptBase}/api/auth-state`)).json();
  assert.equal(authState.settingsError, true);
  assert.equal(authState.needsSetup, false);
  assert.equal((await post(corruptBase, '/api/setup', { password: PASSWORD })).status, 503);
  assert.equal((await post(corruptBase, '/api/login', { password: PASSWORD })).status, 503);
  assert.equal((await post(corruptBase, '/api/pairing/redeem', { code: 'x' })).status, 503);
});

test('เปลี่ยนรหัสผ่าน: ไม่เพิกถอนมือถือเมื่อไม่ติ๊ก และเพิกถอนทั้งหมดเมื่อติ๊ก', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const pairing = await (await post(base, '/api/pairing/create', {}, { cookie })).json();
  const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: 'มือถือ' }, proxyHeaders);
  assert.equal(redeemed.status, 200);
  const deviceToken = (await redeemed.json()).token as string;

  // A second password session must be cleared while the caller stays signed in.
  const otherSession = await login(base, PASSWORD);
  assert.equal(otherSession.status, 200);
  const otherCookie = (otherSession.headers.get('set-cookie') || '').split(';')[0];

  const firstChange = await post(base, '/api/change-password', {
    currentPassword: PASSWORD,
    newPassword: 'new-password-123',
    signOutAllDevices: false,
  }, { cookie });
  assert.equal(firstChange.status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: otherCookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${deviceToken}` } })).status, 200);

  // W4 sends `revokePairedDevices`; it is accepted as the same checkbox.
  const secondChange = await post(base, '/api/change-password', {
    currentPassword: 'new-password-123',
    newPassword: 'another-password-123',
    revokePairedDevices: true,
  }, { cookie });
  assert.equal(secondChange.status, 200);
  const secondBody = await secondChange.json();
  assert.equal(secondBody.signedOut, true);
  assert.equal('token' in secondBody, false, 'ห้ามคืน raw token ใน body');
  assert.match(secondChange.headers.get('set-cookie') || '', /Max-Age=0/);
  // ผู้เรียกก็ถูกออกจากระบบด้วย — session เดิมใช้ไม่ได้แล้ว
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${deviceToken}` } })).status, 401);
  assert.equal((await login(base, PASSWORD)).status, 401);
  assert.equal((await login(base, 'another-password-123')).status, 200);
});

test('แก้ remoteAccess ผ่าน POST /api/settings จากมือถือ/proxy ได้ 403', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const response = await post(base, '/api/settings', { remoteAccess: { mode: 'off' } }, { ...proxyHeaders, cookie });
  assert.equal(response.status, 403);
});

test('เปลี่ยนรหัสผ่านจากมือถือ: ไม่ติ๊กสำเร็จ แต่ signOutAllDevices เป็นคำสั่ง PC-only (403)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktopCookie = await setupPassword(base);

  async function pair(name: string): Promise<string> {
    const pairing = await (await post(base, '/api/pairing/create', {}, { cookie: desktopCookie })).json();
    const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: name }, proxyHeaders);
    assert.equal(redeemed.status, 200);
    return (await redeemed.json()).token as string;
  }
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const initiatingToken = await pair('เบราว์เซอร์มือถือ');
  const secondPhoneToken = await pair('มือถือเครื่องที่สอง');

  // Unchecked from a paired phone: allowed, and both pairings keep working.
  const unchecked = await post(base, '/api/change-password', {
    currentPassword: PASSWORD,
    newPassword: 'phone-change-123',
    signOutAllDevices: false,
  }, { ...proxyHeaders, ...bearer(initiatingToken) });
  assert.equal(unchecked.status, 200);
  assert.equal(unchecked.headers.get('set-cookie'), null);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(initiatingToken) })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(secondPhoneToken) })).status, 200);

  // A password session for the remaining remote checks (the phone change
  // revoked every old password session).
  const desktopLogin = await login(base, 'phone-change-123');
  assert.equal(desktopLogin.status, 200);
  const desktop2 = (desktopLogin.headers.get('set-cookie') || '').split(';')[0];

  // Checked from a paired phone through the proxy: refused, nothing revoked.
  const checkedPhone = await post(base, '/api/change-password', {
    currentPassword: 'phone-change-123',
    newPassword: 'phone-change-456',
    revokePairedDevices: true,
  }, { ...proxyHeaders, ...bearer(initiatingToken) });
  assert.equal(checkedPhone.status, 403);
  assert.match((await checkedPhone.json()).error, /คอมหลัก|direct loopback/);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(initiatingToken) })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(secondPhoneToken) })).status, 200);

  // Checked through the proxy with a password session (alias `allDevices`): 403.
  const checkedProxy = await post(base, '/api/change-password', {
    currentPassword: 'phone-change-123',
    newPassword: 'phone-change-456',
    allDevices: true,
  }, { ...proxyHeaders, cookie: desktop2 });
  assert.equal(checkedProxy.status, 403);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(initiatingToken) })).status, 200);
  assert.equal((await login(base, 'phone-change-123')).status, 200);

  // Checked on direct loopback: allowed, revokes every paired device.
  const checkedDesktop = await post(base, '/api/change-password', {
    currentPassword: 'phone-change-123',
    newPassword: 'phone-change-456',
    signOutAllDevices: true,
  }, { cookie: desktop2 });
  assert.equal(checkedDesktop.status, 200);
  const checkedBody = await checkedDesktop.json();
  assert.equal(checkedBody.revokedDeviceCount, 2);
  assert.equal(checkedBody.signedOut, true);
  assert.equal('token' in checkedBody, false, 'ห้ามคืน raw token ใน body');
  assert.match(checkedDesktop.headers.get('set-cookie') || '', /Max-Age=0/);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(initiatingToken) })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: bearer(secondPhoneToken) })).status, 401);
  // ผู้เรียก (desktop2) ก็ถูกออกจากระบบด้วย
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktop2 } })).status, 401);
  assert.equal((await login(base, 'phone-change-456')).status, 200);
  assert.equal((await login(base, 'phone-change-123')).status, 401);
});

test('change-password ที่ติ๊กเพิกถอนอุปกรณ์แต่ devices.json เสีย: แจ้ง error คนละแบบและไม่เปลี่ยนรหัส', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const pairing = await (await post(base, '/api/pairing/create', {}, { cookie })).json();
  const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: 'มือถือ' }, proxyHeaders);
  assert.equal(redeemed.status, 200);
  const deviceToken = (await redeemed.json()).token as string;
  const deviceHeaders = { authorization: `Bearer ${deviceToken}` };

  const settingsFile = path.join(store.root, 'settings.json');
  const devicesFile = path.join(store.root, 'devices.json');
  const devicesBefore = await readFile(devicesFile, 'utf8');
  const settingsBefore = await readFile(settingsFile, 'utf8');

  // Wrong current password with the checkbox still gets the credential error.
  const wrongPassword = await post(base, '/api/change-password', {
    currentPassword: 'not-the-password',
    newPassword: 'replacement-123',
    revokePairedDevices: true,
  }, { cookie });
  assert.equal(wrongPassword.status, 400);
  assert.match((await wrongPassword.json()).error, /รหัสผ่านปัจจุบันไม่ถูกต้อง/);

  await writeFile(devicesFile, '{ this is not json');

  const corrupt = await post(base, '/api/change-password', {
    currentPassword: PASSWORD,
    newPassword: 'replacement-123',
    revokePairedDevices: true,
  }, { cookie });
  assert.equal(corrupt.status, 500);
  const corruptBody = await corrupt.json();
  assert.equal(corruptBody.code, 'DEVICES_READ_FAILED');
  assert.match(corruptBody.error, /devices\.json/);
  assert.doesNotMatch(corruptBody.error, /รหัสผ่านปัจจุบันไม่ถูกต้อง/);
  assert.equal(corrupt.headers.get('set-cookie'), null);

  // No partial change: settings stay byte-identical, the old password still
  // works and the proposed one does not.
  assert.equal(await readFile(settingsFile, 'utf8'), settingsBefore);
  assert.equal((await login(base, PASSWORD)).status, 200);
  assert.equal((await login(base, 'replacement-123')).status, 401);

  // Restoring the device store proves nothing was revoked either.
  await writeFile(devicesFile, devicesBefore);
  assert.equal((await fetch(`${base}/api/state`, { headers: deviceHeaders })).status, 200);
});

// ---------------------------------------------------------------------------
// H3-7 · change-password failure codes come from the store, never re-verified
// ---------------------------------------------------------------------------

async function pairPhone(base: string, desktopCookie: string, name: string) {
  const pairing = await (await post(base, '/api/pairing/create', {}, { cookie: desktopCookie })).json();
  const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: name }, proxyHeaders);
  assert.equal(redeemed.status, 200);
  return (await redeemed.json()).token as string;
}

test('C2 paired logout revokes its stored pass and leaves other devices signed in', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Phone');
  const other = await pairPhone(base, desktop, 'Other');
  const headers = { ...proxyHeaders, cookie: `orca_session=${phone}` };

  const response = await post(base, '/api/logout', {}, headers);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie') ?? '', /Max-Age=0; Secure/);
  assert.equal(store.verifyDeviceToken(phone), null);
  assert.equal((await fetch(`${base}/api/state`, { headers })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, authorization: `Bearer ${phone}` } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, authorization: `Bearer ${other}` } })).status, 200);
});

function pauseScrypt(t: TestContext, count: number) {
  const scrypt = crypto.scrypt;
  const release: Array<() => void> = [];
  let remaining = count;
  const paused = new Promise<void>((resolve) => {
    t.mock.method(crypto, 'scrypt', function (
      password: Parameters<typeof crypto.scrypt>[0], salt: Parameters<typeof crypto.scrypt>[1],
      length: number, callback: (error: Error | null, derivedKey: Buffer) => void,
    ) {
      if (remaining === 0) return scrypt(password, salt, length, callback);
      remaining -= 1;
      return scrypt(password, salt, length, (error, derivedKey) => {
        release.push(() => callback(error, derivedKey));
        if (release.length === count) resolve();
      });
    });
  });
  return { paused, resume: () => release.forEach((callback) => callback()) };
}

test('C3 login verifying the old password cannot issue a session after password change', async (t) => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const verification = pauseScrypt(t, 1);
  const staleLogin = login(base, PASSWORD);
  await verification.paused;
  const replacement = 'replacement-123';
  try {
    const changed = await post(base, '/api/change-password', {
      currentPassword: PASSWORD, newPassword: replacement, signOutAllDevices: true,
    }, { cookie: desktop });
    assert.equal(changed.status, 200);
  } finally {
    verification.resume();
  }

  const stale = await staleLogin;
  assert.equal(stale.status, 401);
  assert.equal(stale.headers.get('set-cookie'), null);
  assert.equal((await stale.json()).token, undefined);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktop } })).status, 401);
  assert.equal((await login(base, replacement)).status, 200);
});

test('C8 a phone may revoke only its own device pass', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Phone');
  const other = await pairPhone(base, desktop, 'Other');
  const phoneId = store.verifyDeviceToken(phone)!.id;
  const otherId = store.verifyDeviceToken(other)!.id;
  const remove = (id: string, headers: Record<string, string>) =>
    fetch(`${base}/api/devices/${id}`, { method: 'DELETE', headers });

  const phoneHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  assert.equal((await remove(otherId, phoneHeaders)).status, 403);
  assert.equal((await remove(otherId, { ...proxyHeaders, cookie: desktop })).status, 403);
  assert.ok(store.verifyDeviceToken(other));
  const self = await remove(phoneId, phoneHeaders);
  assert.equal(self.status, 200);
  assert.match(self.headers.get('set-cookie') ?? '', /Max-Age=0; Secure/);
  assert.equal((await fetch(`${base}/api/state`, { headers: phoneHeaders })).status, 401);
  assert.equal((await remove(otherId, { cookie: desktop })).status, 200);
  assert.equal(store.verifyDeviceToken(other), null);
});

function denySessionWrites(): () => void {
  const original = (fsp as any).writeFile;
  (fsp as any).writeFile = async (file: unknown, ...args: unknown[]) => {
    if (String(file).includes('sessions.json')) {
      const error: NodeJS.ErrnoException = new Error('denied');
      error.code = 'EACCES';
      throw error;
    }
    return original(file, ...args);
  };
  return () => {
    (fsp as any).writeFile = original;
  };
}

test('H3-7 sessions.json เขียนล้มเหลว: 500 SESSIONS_REVOKE_FAILED พร้อม rollback และรหัสเดิมยังใช้ได้', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const phoneToken = await pairPhone(base, cookie, 'มือถือ');
  // Another password session must exist, otherwise no sessions.json write is
  // attempted and the fault cannot be injected.
  assert.equal((await login(base, PASSWORD)).status, 200);

  const restore = denySessionWrites();
  let response: Response;
  try {
    response = await post(base, '/api/change-password', {
      currentPassword: PASSWORD,
      newPassword: 'replacement-123',
      signOutAllDevices: true,
    }, { cookie });
  } finally {
    restore();
  }
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.code, 'SESSIONS_REVOKE_FAILED');
  assert.equal(body.rollback?.passwordRestored, true);
  assert.equal(body.rollback?.devicesRestored, 'restored');
  assert.doesNotMatch(body.error, /รหัสผ่านปัจจุบันไม่ถูกต้อง/);

  assert.equal((await login(base, PASSWORD)).status, 200);
  assert.equal((await login(base, 'replacement-123')).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${phoneToken}` } })).status, 200);
});

test('H3-7 settings.json เสียหายระหว่างใช้งาน: change-password ตอบ 503 (fail-closed)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  await writeFile(path.join(store.root, 'settings.json'), '{ broken');
  const response = await post(base, '/api/change-password', {
    currentPassword: PASSWORD,
    newPassword: 'replacement-123',
    signOutAllDevices: true,
  }, { cookie });
  assert.equal(response.status, 503);
});

test('H3-7 sessions ล้มเหลว + กู้ devices ไม่ได้: 500 ROLLBACK_PARTIAL และรหัสเดิมยังใช้ได้', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  await pairPhone(base, cookie, 'มือถือ');
  assert.equal((await login(base, PASSWORD)).status, 200);

  const restoreSessions = denySessionWrites();
  const originalSyncWrite = fs.writeFileSync;
  let devicesWrites = 0;
  (fs as any).writeFileSync = (file: unknown, ...args: unknown[]) => {
    if (String(file).includes('devices.json')) {
      devicesWrites += 1;
      if (devicesWrites > 1) {
        const error: NodeJS.ErrnoException = new Error('denied');
        error.code = 'EACCES';
        throw error;
      }
    }
    return (originalSyncWrite as any)(file, ...args);
  };
  let response: Response;
  try {
    response = await post(base, '/api/change-password', {
      currentPassword: PASSWORD,
      newPassword: 'replacement-123',
      signOutAllDevices: true,
    }, { cookie });
  } finally {
    restoreSessions();
    (fs as any).writeFileSync = originalSyncWrite;
  }
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.code, 'ROLLBACK_PARTIAL');
  assert.equal(body.causeCode, 'SESSIONS_REVOKE_FAILED');
  assert.equal(body.rollback?.passwordRestored, true);
  assert.equal(body.rollback?.devicesRestored, 'failed');

  assert.equal((await login(base, PASSWORD)).status, 200);
  assert.equal((await login(base, 'replacement-123')).status, 401);
});

// ---------------------------------------------------------------------------
// H3-5 · backup import must not race a desktop remoteAccess change
// ---------------------------------------------------------------------------

test('backup import fail-closed ทุกเส้นทาง: 409 RESTORE_DISABLED และไม่ทับโหมดที่เพิ่งเปลี่ยนบนคอม', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const settingsFile = path.join(store.root, 'settings.json');
  const current = JSON.parse(await readFile(settingsFile, 'utf8'));
  const staleBackup = {
    settings: {
      ...current,
      remoteAccess: {
        ...current.remoteAccess,
        mode: 'tailscale-funnel',
        tailscaleFunnel: { url: 'https://test-node.example.ts.net' },
      },
    },
  };
  const persistedMode = async (): Promise<string> =>
    JSON.parse(await readFile(settingsFile, 'utf8')).remoteAccess.mode;

  // The desktop switches mode while a phone still holds an older snapshot.
  const desktopSwitch = await post(base, '/api/remote-access/mode', { mode: 'tailscale-serve', currentPassword: PASSWORD }, { cookie });
  assert.equal(desktopSwitch.status, 200);
  assert.equal(await persistedMode(), 'tailscale-serve');

  const remote = await post(base, '/api/backup/import', staleBackup, { ...proxyHeaders, cookie });
  assert.equal(remote.status, 409);
  assert.equal((await remote.json()).code, 'RESTORE_DISABLED');
  assert.equal(await persistedMode(), 'tailscale-serve');

  // Restore is OFF everywhere in P2: even an authenticated remote import
  // that only carries profiles fails closed with no mutations.
  const profilesOnly = await post(base, '/api/backup/import', { profiles: [] }, { ...proxyHeaders, cookie });
  assert.equal(profilesOnly.status, 409);
  assert.equal((await profilesOnly.json()).code, 'RESTORE_DISABLED');

  // Even raced against a live desktop switch, the stale snapshot never lands.
  const [racedRestore, racedSwitch] = await Promise.all([
    post(base, '/api/backup/import', staleBackup, { ...proxyHeaders, cookie }),
    post(base, '/api/remote-access/mode', { mode: 'off' }, { cookie }),
  ]);
  assert.equal(racedRestore.status, 409);
  assert.equal(racedSwitch.status, 200);
  assert.equal(await persistedMode(), 'off');

  // Direct loopback also fails closed and never applies the backup file.
  const desktop = await post(base, '/api/backup/import', staleBackup, { cookie });
  assert.equal(desktop.status, 409);
  assert.equal(await persistedMode(), 'off');

  const unc = await post(base, '/api/backup/import', {
    settings: { ...current, optionsPath: '\\\\server\\share\\options.json' },
  }, { cookie });
  assert.equal(unc.status, 409);
  assert.equal((await unc.json()).code, 'RESTORE_DISABLED');
});

test('backup import ไม่รับโหมดจากไฟล์: CF-Connecting-IP ปลอมไม่ถูกเชื่อเมื่อเครื่องเปิด Funnel', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  await setRemoteMode(store, 'tailscale-funnel');
  const settingsFile = path.join(store.root, 'settings.json');
  const current = JSON.parse(await readFile(settingsFile, 'utf8'));

  // ไฟล์สำรองพยายามตั้ง cloudflare-tunnel ขณะที่ประตูจริงคือ Funnel
  const backup = {
    settings: { ...current, remoteAccess: {
      ...current.remoteAccess, mode: 'cloudflare-tunnel', tailscaleFunnel: { url: 'https://other.example.ts.net' },
    } },
  };
  const response = await post(base, '/api/backup/import', backup, { cookie });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'RESTORE_DISABLED');

  // โหมดที่เขียนลงดิสก์ต้องยังเป็น Funnel (ไม่รับ cloudflare-tunnel จากไฟล์)
  const persisted = JSON.parse(await readFile(settingsFile, 'utf8')).remoteAccess.mode as string;
  assert.equal(persisted, 'tailscale-funnel');

  // activeMode ที่ server อ่านได้จึงเป็น Funnel → CF-Connecting-IP ปลอมถูกเมิน
  // (เชื่อเฉพาะ rightmost X-Forwarded-For) ไม่ใช่ถูกเชื่อเป็น client IP
  const req = {
    headers: { ...proxyHeaders, host: '127.0.0.1:3000', 'cf-connecting-ip': '203.0.113.66' },
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
  const proxy = trustedProxyForRequest(req, (await store.getSettings()).remoteAccess, 3000);
  assert.equal(getClientKey(req, proxy, 3000), 'ip:198.51.100.10');
});

test('GET /api/state คืน dataDir เป็นข้อความแสดงผล ไม่ใช่ path จริง (B3)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  // direct loopback → คืนข้อความแสดงผลเท่านั้น ไม่ใช่ store.root
  const direct = await fetch(`${base}/api/state`, { headers: { cookie } });
  assert.equal(direct.status, 200);
  const directBody = await direct.json();
  assert.equal(directBody.dataDir, '%USERPROFILE%\\.orca\\console-data');
  assert.notEqual(directBody.dataDir, store.root);

  // ผ่าน proxy → ละฟิลด์ dataDir
  const proxied = await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, cookie } });
  assert.equal(proxied.status, 200);
  const proxiedBody = await proxied.json();
  assert.equal('dataDir' in proxiedBody, false);
});

test('logout allDevices จากมือถือไม่เพิกถอนอุปกรณ์ แต่ direct loopback เพิกถอนได้', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const pairing = await (await post(base, '/api/pairing/create', {}, { cookie })).json();
  const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: 'มือถือ' }, proxyHeaders);
  assert.equal(redeemed.status, 200);
  const deviceToken = (await redeemed.json()).token as string;
  const deviceHeaders = { authorization: `Bearer ${deviceToken}` };

  const remoteLogout = await post(base, '/api/logout', { allDevices: true }, { ...proxyHeaders, cookie });
  assert.equal(remoteLogout.status, 403);
  assert.equal((await remoteLogout.json()).code, 'REMOTE_BULK_LOGOUT_FORBIDDEN');
  assert.equal((await fetch(`${base}/api/state`, { headers: deviceHeaders })).status, 200);

  const relogin = await login(base, PASSWORD);
  assert.equal(relogin.status, 200);
  const freshCookie = (relogin.headers.get('set-cookie') || '').split(';')[0];
  const desktopLogout = await post(base, '/api/logout', { allDevices: true, currentPassword: PASSWORD }, { cookie: freshCookie });
  assert.equal(desktopLogout.status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: deviceHeaders })).status, 401);
});

test('logout allPasswordSessions ล้างทุกเซสชันรหัสผ่านและไม่แตะอุปกรณ์ที่จับคู่', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktopCookie = await setupPassword(base);

  const pairing = await (await post(base, '/api/pairing/create', {}, { cookie: desktopCookie })).json();
  const redeemed = await post(base, '/api/pairing/redeem', { code: pairing.code, deviceName: 'มือถือ' }, proxyHeaders);
  assert.equal(redeemed.status, 200);
  const deviceToken = (await redeemed.json()).token as string;
  const deviceHeaders = { authorization: `Bearer ${deviceToken}` };

  const second = await login(base, PASSWORD);
  assert.equal(second.status, 200);
  const secondCookie = (second.headers.get('set-cookie') || '').split(';')[0];

  const logout = await post(base, '/api/logout', { allPasswordSessions: true, currentPassword: PASSWORD }, { cookie: desktopCookie });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true });
  assert.match(logout.headers.get('set-cookie') || '', /Max-Age=0/);

  // Every password session goes — the caller's included — and the cookie clears.
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: secondCookie } })).status, 401);
  assert.equal((await login(base, PASSWORD)).status, 200);

  // Paired devices are untouched: the phone pass still authenticates and the
  // device list still shows it.
  assert.equal((await fetch(`${base}/api/state`, { headers: deviceHeaders })).status, 200);
  const relogin = await login(base, PASSWORD);
  const freshCookie = (relogin.headers.get('set-cookie') || '').split(';')[0];
  const devices = await (await fetch(`${base}/api/devices`, { headers: { cookie: freshCookie } })).json();
  assert.equal(devices.devices.length, 1);
  assert.equal(devices.devices[0].name, 'มือถือ');

  // A paired caller cannot bulk-revoke password sessions: 403, caller's own
  // session and the password sessions both survive.
  const third = await login(base, PASSWORD);
  const thirdCookie = (third.headers.get('set-cookie') || '').split(';')[0];
  const fromPhone = await post(base, '/api/logout', { allPasswordSessions: true }, { ...proxyHeaders, ...deviceHeaders });
  assert.equal(fromPhone.status, 403);
  assert.equal((await fromPhone.json()).code, 'REMOTE_BULK_LOGOUT_FORBIDDEN');
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: thirdCookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: deviceHeaders })).status, 200);
});

test('bulk logout requires per-action owner proof on direct loopback, single-session self-logout does not', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktopCookie = await setupPassword(base);
  const second = await login(base, PASSWORD);
  assert.equal(second.status, 200);
  const secondCookie = (second.headers.get('set-cookie') || '').split(';')[0];

  const missing = await post(base, '/api/logout', { allPasswordSessions: true }, { cookie: desktopCookie });
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: secondCookie } })).status, 200);

  const wrong = await post(base, '/api/logout', {
    allPasswordSessions: true,
    currentPassword: 'wrong-password-1',
  }, { cookie: desktopCookie });
  assert.equal(wrong.status, 403);
  assert.equal((await wrong.json()).code, 'OWNER_REAUTH_INVALID');
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: secondCookie } })).status, 200);

  const devicesMissing = await post(base, '/api/logout', { allDevices: true }, { cookie: desktopCookie });
  assert.equal(devicesMissing.status, 403);
  assert.equal((await devicesMissing.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 200);

  // Plain single-session self-logout stays unchanged: no owner password.
  const plain = await post(base, '/api/logout', {}, { cookie: secondCookie });
  assert.equal(plain.status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: secondCookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 200);

  const accepted = await post(base, '/api/logout', {
    allPasswordSessions: true,
    currentPassword: PASSWORD,
  }, { cookie: desktopCookie });
  assert.equal(accepted.status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 401);
});

test('bulk logout re-verifies the owner proof under the settings lock after a password rotation', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktopCookie = await setupPassword(base);
  const desktopToken = desktopCookie.replace(/^orca_session=/, '');
  const second = await login(base, PASSWORD);
  assert.equal(second.status, 200);
  const secondCookie = (second.headers.get('set-cookie') || '').split(';')[0];

  const originalGetCredentials = store.getOwnerCredentialProof.bind(store);
  let rotated = false;
  (store as any).getOwnerCredentialProof = async () => {
    const snapshot = await originalGetCredentials();
    if (!rotated) {
      rotated = true;
      // Rotate after verifyOwnerReauth captured the old credential but before
      // the bulk revocation acquires the settings mutation guard. Keep the
      // caller's own session so this test observes only the bulk-revoke step.
      const rotation = await store.changePassword(PASSWORD, 'rotated-password-456', {
        keepSessionToken: desktopToken,
      });
      assert.equal(rotation.ok, true);
    }
    return snapshot;
  };
  try {
    const stale = await post(base, '/api/logout', {
      allPasswordSessions: true,
      currentPassword: PASSWORD,
    }, { cookie: desktopCookie });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'OWNER_REAUTH_STALE');
  } finally {
    (store as any).getOwnerCredentialProof = originalGetCredentials;
  }
  assert.equal(rotated, true, 'the password rotated between proof verification and revocation');

  // Rotation retired every other session, but the stale bulk proof must not
  // have revoked the caller's session a second time.
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: secondCookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 200);
  assert.equal((await login(base, PASSWORD)).status, 401, 'the old password was retired');
  assert.equal((await login(base, 'rotated-password-456')).status, 200);

  // A fresh proof against the current credential succeeds and revokes.
  const accepted = await post(base, '/api/logout', {
    allPasswordSessions: true,
    currentPassword: 'rotated-password-456',
  }, { cookie: desktopCookie });
  assert.equal(accepted.status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: desktopCookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { cookie: secondCookie } })).status, 401);
});

test('delayFn delays login and pairing redeem', async () => {
  const delays: number[] = [];
  const store = await tempStore();
  const base = await start(store, {
    delay: async (ms) => {
      delays.push(ms);
    },
  });
  await setupPassword(base);
  await setRemoteMode(store, 'tailscale-funnel');
  const startedAt = Date.now();

  const loginHeaders = { ...proxyHeaders, 'x-forwarded-for': '203.0.113.71' };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal((await login(base, 'wrong-password', loginHeaders)).status, 401);
  }
  assert.deepEqual(delays.splice(0), [1000, 3000]);

  const redeemHeaders = { ...proxyHeaders, 'x-forwarded-for': '203.0.113.72' };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await post(base, '/api/pairing/redeem', { code: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF' }, redeemHeaders);
    assert.equal(response.status, 401);
  }
  assert.deepEqual(delays, [1000, 3000]);
  assert.ok(Date.now() - startedAt < 2000, 'injected delays must not wait real seconds');
});

test('request helpers: loopback-direct, proxy headers, trusted X-Forwarded-Proto และ client key', async () => {
  const store = await tempStore();
  const server = createServerV2(store, { publicDir: path.resolve('public'), cliRunner: createFakeRunner() });
  const seen: Array<{ loopback: boolean; https: boolean; key: string; proxy: boolean }> = [];
  server.on('request', (req) => {
    const listenPort = req.socket.localPort ?? 0;
    seen.push({
      loopback: isLoopbackDirect(req, listenPort),
      https: isRequestHttps(req),
      key: getClientKey(req, null, listenPort),
      proxy: hasProxyHeaders(req),
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  servers.push(server);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  await fetch(`${base}/api/health`);
  await fetch(`${base}/api/health`, { headers: { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https' } });
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(seen[0].loopback, true);
  assert.equal(seen[0].https, false);
  assert.equal(seen[0].key, 'loopback-direct');
  assert.equal(seen[1].loopback, false);
  assert.equal(seen[1].https, false);
  assert.equal(seen[1].key, 'proxy-unknown', 'โหมด off ห้ามเชื่อ proxy header');

  assert.equal(isAllowedLoopbackHost(`127.0.0.1:${address.port}`, address.port), true);
  assert.equal(isAllowedLoopbackHost(`localhost:${address.port}`, address.port), true);
  assert.equal(isAllowedLoopbackHost(`[::1]:${address.port}`, address.port), true);
  assert.equal(isAllowedLoopbackHost(`attacker.example:${address.port}`, address.port), false);
  assert.equal(isAllowedLoopbackHost(`127.0.0.1.nip.io:${address.port}`, address.port), false);
  assert.equal(normalizeClientIp('::ffff:198.51.100.9'), '198.51.100.9');
  assert.equal(normalizeClientIp('not-an-ip'), null);
  assert.equal(expectedRequestOrigin({ headers: { host: `localhost:${address.port}` }, socket: { remoteAddress: '127.0.0.1' } } as never), `http://localhost:${address.port}`);
});

// ---------------------------------------------------------------------------
// H3-8 · real-PC detection (Host / Origin / Sec-Fetch-Site / Content-Type)
// ---------------------------------------------------------------------------

function portOf(base: string): number {
  return Number(new URL(base).port);
}

test('H3-8 (ก) DNS rebinding Host is 403 on static and every PC route', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const port = portOf(base);
  const host = `attacker.example:${port}`;
  const json = { host, 'content-type': 'application/json' };

  for (const [method, route, body] of [
    ['GET', '/api/auth-state', undefined],
    ['GET', '/api/health', undefined],
    ['GET', '/', undefined],
    ['POST', '/api/setup', JSON.stringify({ password: PASSWORD })],
    ['POST', '/api/pairing/create', '{}'],
    ['POST', '/api/login', JSON.stringify({ password: PASSWORD })],
  ] as Array<[string, string, string | undefined]>) {
    const response = await rawRequest(port, method, route, json, body);
    assert.equal(response.status, 403, `${method} ${route}`);
  }
  assert.equal((await store.getSettings()).passwordHash, undefined, 'ห้ามตั้งรหัสผ่านจาก DNS rebinding');
});

test('H3-8 (ข) cross-origin text/plain POST is 403 before state/rate/scrypt', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const port = portOf(base);
  const crossOrigin = {
    origin: 'https://attacker.example',
    'sec-fetch-site': 'cross-site',
    'content-type': 'text/plain',
  };

  const setup = await rawRequest(port, 'POST', '/api/setup', crossOrigin, JSON.stringify({ password: PASSWORD }));
  assert.equal(setup.status, 403);
  assert.equal((await store.getSettings()).passwordHash, undefined);

  await setupPassword(base);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await rawRequest(port, 'POST', '/api/login', crossOrigin, JSON.stringify({ password: 'wrong-password' }));
    assert.equal(response.status, 403, `cross-origin attempt ${attempt + 1}`);
  }
  assert.equal((await login(base, PASSWORD)).status, 200, 'คีย์ loopback-direct ต้องไม่ถูกล็อกจากคำขอข้ามต้นทาง');
});

test('H3-8 (ค) Origin null, Host/Origin mismatch and same-site are 403', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  await setupPassword(base);
  const port = portOf(base);
  const host = `127.0.0.1:${port}`;

  const nullOrigin = await rawRequest(port, 'POST', '/api/login', {
    host, origin: 'null', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json',
  }, JSON.stringify({ password: PASSWORD }));
  assert.equal(nullOrigin.status, 403);

  const mismatched = await rawRequest(port, 'POST', '/api/login', {
    host, origin: `http://localhost:${port}`, 'sec-fetch-site': 'cross-site', 'content-type': 'application/json',
  }, JSON.stringify({ password: PASSWORD }));
  assert.equal(mismatched.status, 403);

  const sameSite = await rawRequest(port, 'POST', '/api/login', {
    host, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-site', 'content-type': 'application/json',
  }, JSON.stringify({ password: PASSWORD }));
  assert.equal(sameSite.status, 403);
});

test('H3-8 (ง) local text/plain JSON routes get 415 before state/rate/scrypt', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const port = portOf(base);
  const textPlain = { 'content-type': 'text/plain' };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await rawRequest(port, 'POST', '/api/setup', textPlain, JSON.stringify({ password: PASSWORD }));
    assert.equal(response.status, 415, `setup attempt ${attempt + 1}`);
  }
  const state = await (await fetch(`${base}/api/auth-state`)).json();
  assert.equal(state.needsSetup, true, 'ต้องยังไม่ตั้งรหัสผ่าน');

  await setupPassword(base);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await rawRequest(port, 'POST', '/api/login', textPlain, JSON.stringify({ password: 'wrong-password' }));
    assert.equal(response.status, 415, `login attempt ${attempt + 1}`);
  }
  assert.equal((await login(base, PASSWORD)).status, 200, '415 ต้องไม่นับเป็นความผิดของ rate limiter');
});

test('H3-8 (จ) correct PC Host/Origin/Sec-Fetch-Site combinations are accepted', async () => {
  const store = await tempStore();
  const base = await start(store);
  const port = portOf(base);
  const cases: Array<{ name: string; headers: Record<string, string> }> = [
    { name: '127 + same-origin', headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' } },
    { name: 'localhost no origin', headers: { host: `localhost:${port}` } },
    { name: '[::1] no origin', headers: { host: `[::1]:${port}` } },
    { name: 'CLI no origin', headers: { host: `127.0.0.1:${port}` } },
  ];
  for (const entry of cases) {
    const response = await rawRequest(port, 'GET', '/api/auth-state', entry.headers);
    assert.equal(response.status, 200, entry.name);
    assert.equal(JSON.parse(response.body).isLoopbackDirect, true, entry.name);
  }
});

// ---------------------------------------------------------------------------
// H3-9 · mode-aware trusted client-address headers
// ---------------------------------------------------------------------------

test('C4 only configured HTTPS proxy traffic may reach the shell or set a Secure cookie', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const port = portOf(base);
  await setupPassword(base);
  const attempt = (headers: Record<string, string>) =>
    rawRequest(port, 'POST', '/api/login', { ...jsonHeaders, ...headers }, JSON.stringify({ password: PASSWORD }));
  const blocked = async (headers: Record<string, string>) => {
    const response = await attempt(headers);
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(response.headers['set-cookie'], undefined);
  };
  const trusted = { ...proxyHeaders, origin: `https://${tailscaleHost}` };

  await blocked(trusted);
  assert.equal((await rawRequest(port, 'GET', '/', proxyHeaders)).status, 403);
  assert.equal((await rawRequest(port, 'GET', '/api/auth-state', proxyHeaders)).status, 403);
  await setRemoteMode(store, 'tailscale-funnel');
  await blocked({ ...trusted, host: 'other.example.test' });
  await blocked({ ...trusted, origin: 'https://other.example.test', 'x-forwarded-host': 'other.example.test' });
  await blocked({ ...trusted, 'x-forwarded-host': `${tailscaleHost}, other.example.test` });
  await blocked({ ...trusted, 'x-forwarded-proto': 'https, http' });
  await blocked({ ...trusted, 'x-forwarded-proto': 'http' });
  await blocked({ ...trusted, origin: `http://${tailscaleHost}` });
  const accepted = await attempt(trusted);
  assert.equal(accepted.status, 200);
  assert.match(String(accepted.headers['set-cookie']), /; Secure$/);
  const direct = await attempt({});
  assert.equal(direct.status, 200);
  assert.doesNotMatch(String(direct.headers['set-cookie']), /; Secure/);

  await setRemoteMode(store, 'tailscale-serve');
  await blocked({ ...trusted, 'tailscale-funnel-request': '?1' });
  assert.equal((await attempt(trusted)).status, 200);

  await setRemoteMode(store, 'cloudflare-tunnel');
  const cloudflare = { ...cloudflareHeaders, origin: `https://${cloudflareHost}` };
  await blocked(trusted);
  await blocked({ ...cloudflare, host: tailscaleHost });
  await blocked({ ...cloudflare, 'cf-access-jwt-assertion': '' });
  await blocked({ ...cloudflare, 'x-forwarded-host': tailscaleHost });
  await blocked({ ...cloudflare, 'x-forwarded-proto': 'http' });
  const cloudflareLogin = await attempt(cloudflare);
  assert.equal(cloudflareLogin.status, 200);
  assert.match(String(cloudflareLogin.headers['set-cookie']), /; Secure$/);

  const remote = (await store.getSettings()).remoteAccess;
  await store.saveSettings({ remoteAccess: {
    ...remote,
    cloudflareTunnel: { ...remote.cloudflareTunnel, accessConfigured: false },
  } });
  await blocked(cloudflare);
  await writeFile(path.join(store.root, 'settings.json'), '{ invalid');
  await blocked(cloudflare);
});

test('H3-9 forged client-IP headers cannot bypass lockout in any mode', async () => {
  const cases: Array<{ mode: Settings['remoteAccess']['mode']; headers: (attempt: number) => Record<string, string> }> = [
    {
      mode: 'tailscale-funnel',
      headers: (attempt) => ({ ...proxyHeaders, 'cf-connecting-ip': `203.0.113.${attempt}` }),
    },
    {
      mode: 'tailscale-serve',
      headers: (attempt) => ({ ...proxyHeaders, 'x-forwarded-for': `203.0.113.${attempt}, 198.51.100.11`, 'cf-connecting-ip': `203.0.113.${attempt}` }),
    },
    {
      mode: 'cloudflare-tunnel',
      headers: (attempt) => ({ ...cloudflareHeaders, 'cf-connecting-ip': '198.51.100.20', 'x-forwarded-for': `203.0.113.${attempt}` }),
    },
    {
      mode: 'cloudflare-tunnel',
      headers: (attempt) => ({ ...cloudflareHeaders, 'cf-connecting-ip': 'invalid', 'x-forwarded-for': `203.0.113.${attempt}, 198.51.100.21` }),
    },
    {
      mode: 'tailscale-funnel',
      headers: (attempt) => ({ ...proxyHeaders, 'x-forwarded-for': `203.0.113.${attempt}, not-an-ip` }),
    },
  ];

  for (const entry of cases) {
    const store = await tempStore();
    const base = await start(store, { delay: async () => undefined });
    await setupPassword(base);
    await setRemoteMode(store, entry.mode);
    const port = portOf(base);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await rawRequest(port, 'POST', '/api/login', { ...jsonHeaders, ...entry.headers(attempt) }, JSON.stringify({ password: 'wrong-password' }));
      if (attempt < 5) {
        assert.equal(response.status, 401, `${entry.mode} attempt ${attempt}`);
      } else {
        assert.equal(response.status, 429, `${entry.mode} attempt 5`);
        assert.equal(Number(response.headers['retry-after']), 900);
      }
    }
    assert.equal((await login(base, PASSWORD)).status, 200, `${entry.mode}: loopback-direct must stay usable`);
  }

  // Non-loopback socket: forged headers are ignored and the socket IP is the key.
  const lanReq = {
    headers: { 'cf-connecting-ip': '203.0.113.99', 'x-forwarded-for': '203.0.113.98' },
    socket: { remoteAddress: '192.0.2.10' },
  } as never;
  assert.equal(getClientKey(lanReq, null, 3000), 'ip:192.0.2.10');
  const limiter = new InMemoryAuthRateLimiter();
  let last = limiter.check('ip:192.0.2.10', true, 1_000);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    last = limiter.recordFailure('ip:192.0.2.10', true, 1_000 + attempt);
  }
  assert.equal(last.allowed, false);
  assert.equal(last.retryAfterSec, 900);
});

// ---------------------------------------------------------------------------
// H3-10 · change-password rate limit + shared scrypt semaphore
// ---------------------------------------------------------------------------

test('H3-10 (ก) paired phone current-password failures lock at 5 with Retry-After 900', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'มือถือ H3-10');
  const headers = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  const statuses: number[] = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await post(base, '/api/change-password', {
      currentPassword: 'wrong-password',
      newPassword: 'replacement-123',
    }, headers);
    statuses.push(response.status);
  }
  assert.deepEqual(statuses.slice(0, 4), [400, 400, 400, 400]);
  assert.equal(statuses[4], 429);
  const locked = await post(base, '/api/change-password', {
    currentPassword: 'wrong-password',
    newPassword: 'replacement-123',
  }, headers);
  assert.equal(locked.status, 429);
  assert.equal(Number(locked.headers.get('retry-after')), 900);
});

test('H3-10 (ข) change-password shares the two-slot scrypt semaphore with login', async (t) => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const cookie = await setupPassword(base);

  const verification = pauseScrypt(t, 2);
  const signedIn = login(base, PASSWORD);
  const passwordChange = post(base, '/api/change-password', {
    currentPassword: 'wrong-password', newPassword: 'replacement-123',
  }, { cookie });
  await verification.paused;
  try {
    const rejected = await login(base, PASSWORD);
    assert.equal(rejected.status, 429);
    assert.equal(Number(rejected.headers.get('retry-after')), 5);
  } finally {
    verification.resume();
  }
  assert.equal((await signedIn).status, 200);
  assert.equal((await passwordChange).status, 400);
});

test('H3-10 (ค) PC-only signOutAllDevices is 403 and does not count as a failure', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'มือถือ H3-10c');
  const headers = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await post(base, '/api/change-password', {
      currentPassword: 'wrong-password',
      newPassword: 'replacement-123',
      signOutAllDevices: true,
    }, headers);
    assert.equal(response.status, 403);
  }
  const unchecked = await post(base, '/api/change-password', {
    currentPassword: 'wrong-password',
    newPassword: 'replacement-123',
  }, headers);
  assert.equal(unchecked.status, 400, '403 PC-only ต้องไม่นับเพิ่มใน rate limiter');
});

// ---------------------------------------------------------------------------
// H3-11 · server/desktop/remoteAccess are PC-only settings fields
// ---------------------------------------------------------------------------

test('H3-11 POST /api/settings: server/desktop/remoteAccess are 403 off the PC', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'มือถือ H3-11');
  const headers = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const settingsFile = path.join(store.root, 'settings.json');
  const before = await readFile(settingsFile, 'utf8');

  for (const body of [
    { server: { port: 9999 } },
    { desktop: { autoStart: false } },
    { remoteAccess: { mode: 'tailscale-funnel' } },
  ]) {
    const response = await post(base, '/api/settings', body, headers);
    assert.equal(response.status, 403, JSON.stringify(body));
  }
  assert.equal(await readFile(settingsFile, 'utf8'), before, 'ห้ามเขียน settings จากระยะไกล');

  // `coordinatorProvider` is a quota-selection field: a remote/phone change is
  // now rejected as PC-only even though other non-PC fields stay editable.
  const remoteCoordinator = await post(base, '/api/settings', {
    coordinatorProvider: 'codex',
  }, headers);
  assert.equal(remoteCoordinator.status, 403);
  assert.equal((await store.getSettings()).coordinatorProvider, 'claude');

  const allowed = await post(base, '/api/settings', {
    globalBlocked: [{ id: 'b1', provider: 'claude', model: '*', effort: '*', reason: 'test' }],
  }, headers);
  assert.equal(allowed.status, 200, 'ฟิลด์ที่ไม่ใช่ PC-only ยังแก้ได้จากมือถือ');

  const loopback = await post(base, '/api/settings', {
    server: { port: 4321 },
    desktop: { autoStart: false, minimizeToTray: true, autoCheckUpdates: true },
    remoteAccess: { ...(await store.getSettings()).remoteAccess, mode: 'off' },
    coordinatorProvider: 'claude',
  }, { cookie: desktop });
  assert.equal(loopback.status, 200, 'direct loopback แก้ได้ครบ');
  assert.equal((await store.getSettings()).server.port, 4321);
});

// ---------------------------------------------------------------------------
// Data-source path settings are PC-only.
// ---------------------------------------------------------------------------

test('C1 remote quota-source and coordinator changes are rejected; loopback re-auth saves win', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phoneToken = await pairPhone(base, desktop, 'มือถือ paths');
  const phone = { ...proxyHeaders, authorization: `Bearer ${phoneToken}` };
  const oldPaths = Object.fromEntries(SOURCE_PATH_FIELDS.map((field) => [field, path.join(store.root, `old-${field}.json`)]));
  const newPaths = Object.fromEntries(SOURCE_PATH_FIELDS.map((field) => [field, path.join(store.root, `new-${field}.json`)]));
  // A quota-source path change needs fresh owner proof even on loopback.
  assert.equal((await post(base, '/api/settings', oldPaths, { cookie: desktop })).status, 403);
  assert.equal((await post(base, '/api/settings', { ...oldPaths, currentPassword: PASSWORD }, { cookie: desktop })).status, 200);

  // A remote/paired-phone write can no longer change quota source paths or the
  // coordinator provider at all; it must not overwrite the PC's saved values.
  assert.equal(
    (await post(base, '/api/settings', { ...newPaths, coordinatorProvider: 'codex' }, phone)).status,
    403,
  );
  assert.equal(
    (await post(base, '/api/settings', { ...oldPaths, coordinatorProvider: 'codex' }, { ...proxyHeaders, cookie: desktop })).status,
    403,
  );
  const afterRemote = await store.getSettings();
  for (const field of SOURCE_PATH_FIELDS) assert.equal(afterRemote[field], oldPaths[field]);
  assert.equal(afterRemote.coordinatorProvider, 'claude');

  // A direct-loopback owner re-auth save still applies both atomically.
  const loopback = await post(base, '/api/settings', {
    ...newPaths,
    coordinatorProvider: 'codex',
    currentPassword: PASSWORD,
  }, { cookie: desktop });
  assert.equal(loopback.status, 200);
  const saved = await store.getSettings();
  for (const field of SOURCE_PATH_FIELDS) assert.equal(saved[field], newPaths[field]);
  assert.equal(saved.coordinatorProvider, 'codex');
});

test('Item 319 W2: settings route syncs the thresholds binding into active-profile before success', async () => {
  const store = await tempStore();
  const initial = path.join(store.root, 'thresholds-initial.json');
  const next = path.join(store.root, 'thresholds-next.json');
  await store.saveSettings({ sundayThresholdsPath: initial });
  await store.setActive(defaultProfile('Threshold sync', ['dev']), {
    departments: [{ key: 'dev', label: 'Kept label', botId: null, botName: 'Tuesday' }],
  });
  const base = await start(store);
  const cookie = await setupPassword(base);

  const response = await post(base, '/api/settings', {
    sundayThresholdsPath: `  ${next}  `,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.settings.sundayThresholdsPath, next, 'the trimmed configured path is returned');
  const active = await store.activeProfile();
  assert.equal(active?.sources.sundayThresholdsPath, next, 'active profile exports the new binding');
  const persisted = JSON.parse(await readFile(path.join(store.root, 'active-profile.json'), 'utf8'));
  assert.equal(persisted.sources.sundayThresholdsPath, next);
  assert.equal(persisted.departments.dev.label, 'Kept label', 'department metadata survives the resync');

  // Blank resets to the documented default and publishes the default too.
  const blank = await post(base, '/api/settings', {
    sundayThresholdsPath: '   ',
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(blank.status, 200);
  assert.equal((await store.getSettings()).sundayThresholdsPath, DEFAULT_SUNDAY_THRESHOLDS_PATH);
  assert.equal((await store.activeProfile())?.sources.sundayThresholdsPath, DEFAULT_SUNDAY_THRESHOLDS_PATH);

  // Direct PC state keeps the existing two-field sources projection; remote
  // state and backup export hide every source path including the new field.
  await post(base, '/api/settings', { sundayThresholdsPath: next, currentPassword: PASSWORD }, { cookie });
  const localState = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  assert.deepEqual(Object.keys(localState.active.sources).sort(), ['optionsPath', 'sundayLatestReadingPath']);
  assert.equal(localState.settings.sundayThresholdsPath, next);
  const remoteStateResponse = await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, cookie } });
  const remoteState = await remoteStateResponse.text();
  assert.equal(remoteStateResponse.status, 200, remoteState);
  assert.equal(remoteState.includes(next), false, 'remote state never exposes the thresholds path');
  assert.equal(Object.hasOwn(JSON.parse(remoteState).active, 'sources'), false);
  const remoteBackupResponse = await fetch(`${base}/api/backup/export`, { headers: { ...proxyHeaders, cookie } });
  const remoteBackup = await remoteBackupResponse.text();
  assert.equal(remoteBackupResponse.status, 200, remoteBackup);
  assert.equal(remoteBackup.includes(next), false, 'remote backup export never exposes the thresholds path');
  assert.equal(Object.hasOwn(JSON.parse(remoteBackup).activeProfile, 'sources'), false);
});

test('Item 319 W2: settings route rejects malformed thresholds types and preserves the binding', async () => {
  const store = await tempStore();
  const valid = path.join(store.root, 'thresholds-valid.json');
  await store.saveSettings({ sundayThresholdsPath: valid });
  await store.setActive(defaultProfile('Malformed guard', {}));
  const base = await start(store);
  const cookie = await setupPassword(base);

  for (const value of [42, null, true, { path: valid }, ['x']]) {
    const response = await post(base, '/api/settings', {
      sundayThresholdsPath: value,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(response.status, 400, `malformed thresholds type ${JSON.stringify(value)}`);
    const body = await response.json() as any;
    assert.equal(body.code, 'INVALID_SETTINGS');
  }
  assert.equal((await store.getSettings()).sundayThresholdsPath, valid);
  assert.equal((await store.activeProfile())?.sources.sundayThresholdsPath, valid);

  const remote = await post(base, '/api/settings', { sundayThresholdsPath: 42 }, { ...proxyHeaders, cookie });
  assert.equal(remote.status, 403);
  assert.equal((await remote.json()).code, 'PC_ONLY_SETTINGS');
  assert.equal((await store.getSettings()).sundayThresholdsPath, valid);
});

test('Item 319 W2: Store-to-launcher R01 Activate and thresholds settings updates serialize with the latest binding', async (t) => {
  await withItem319W2StandaloneCase(t, 'R01', async () => {
  const store = await tempStore();
  const thresholds1 = path.join(store.root, 'thresholds-1.json');
  const thresholds2 = path.join(store.root, 'thresholds-2.json');
  await store.saveSettings({ sundayThresholdsPath: thresholds1 });
  const savedA = await saveProfileForFixture(store, defaultProfile('Race A', {}));
  const savedB = await saveProfileForFixture(store, defaultProfile('Race B', {}));
  await store.setActive(savedA);
  const base = await start(store);
  const cookie = await setupPassword(base);

  // Order 1: Activate holds the write barrier while the settings patch queues behind it.
  const activateB = await withSelectionRevision(store, { id: savedB.id });
  const activateFirst = installStoreWriteBarrier(store, (file) => isBasename(file, 'active-profile.json'));
  let activated: Response;
  let settings: Response;
  try {
    const activatedPromise = post(base, '/api/active', activateB, { cookie });
    await waitForStoreBarrier(activateFirst.reached, 'Activate write barrier');
    const settingsPromise = post(base, '/api/settings', { sundayThresholdsPath: thresholds2, currentPassword: PASSWORD }, { cookie });
    await waitForStoreBarrier(activateFirst.secondQueueEntry, 'settings queued behind Activate');
    assert.equal((await store.getSettings()).sundayThresholdsPath, thresholds1,
      'settings has not committed while Activate holds the profile queue');
    activateFirst.release();
    [activated, settings] = await Promise.all([activatedPromise, settingsPromise]);
  } finally {
    activateFirst.release();
    activateFirst.uninstall();
  }
  assert.equal(activated.status, 200);
  assert.equal(settings.status, 200);
  let active = await store.activeProfile();
  assert.equal(active?.id, savedB.id);
  assert.equal(active?.sources.sundayThresholdsPath, thresholds2);

  // Order 2: settings holds the write barrier while Activate queues behind it.
  const activateA = await withSelectionRevision(store, { id: savedA.id });
  const settingsFirst = installStoreWriteBarrier(store, (file) => isBasename(file, 'settings.json'));
  let settings2: Response;
  let activated2: Response;
  try {
    const settingsPromise = post(base, '/api/settings', { sundayThresholdsPath: thresholds1, currentPassword: PASSWORD }, { cookie });
    await waitForStoreBarrier(settingsFirst.reached, 'settings write barrier');
    const activatedPromise = post(base, '/api/active', activateA, { cookie });
    await waitForStoreBarrier(settingsFirst.secondQueueEntry, 'Activate queued behind settings');
    assert.equal((await store.activeProfile())?.id, savedB.id,
      'Activate has not written while settings holds the profile queue');
    settingsFirst.release();
    [settings2, activated2] = await Promise.all([settingsPromise, activatedPromise]);
  } finally {
    settingsFirst.release();
    settingsFirst.uninstall();
  }
  assert.equal(settings2.status, 200);
  assert.equal(activated2.status, 200);
  active = await store.activeProfile();
  assert.equal(active?.id, savedA.id);
  assert.equal(active?.sources.sundayThresholdsPath, thresholds1);
  });
});

// ---------------------------------------------------------------------------
// Item 319 W2 Store-to-launcher acceptance matrix (design §3–§7)
// ---------------------------------------------------------------------------

type W2Choice = typeof ITEM319_W2_CHOICE_A | typeof ITEM319_W2_CHOICE_B;
type W2Reason = 'reserve' | 'stop';

function w2ChoiceLabel(choice: W2Choice): string {
  return `${choice.provider}/${choice.model} (effort ${choice.effort})`;
}

function w2ExpectedCommand(choice: W2Choice): string {
  return `orca orchestration worker-start --agent ${choice.agent} --model ${choice.model} --effort ${choice.effort} --spec <redacted> --json\n`;
}

function w2LauncherArgs(
  fx: Item319W2Fixture,
  options: {
    profilePath?: string;
    thresholdsPath?: string;
    writeResolveName?: string;
    resolvedResult?: string;
  } = {},
): string[] {
  const resolvePath = path.join(fx.capturesDir, options.writeResolveName ?? 'resolve.json');
  const args = [
    '--department', 'systems', '--role', 'worker',
    '--profile', options.profilePath ?? fx.activeProfilePath,
    '--audit-dir', fx.auditDir,
  ];
  if (options.thresholdsPath) args.push('--thresholds', options.thresholdsPath);
  args.push('--dry-run');
  if (options.resolvedResult) args.push('--resolved-result', options.resolvedResult);
  else args.push('--write-resolve', resolvePath);
  args.push('--', '--spec', 'fixture-319');
  return args;
}

function w2ResolverArgs(profilePath: string, thresholdsPath?: string): string[] {
  const args = ['-Department', 'systems', '-Role', 'worker', '-ProfilePath', profilePath];
  if (thresholdsPath) args.push('-ThresholdsPath', thresholdsPath);
  args.push('-Json');
  return args;
}

function w2LatestExpectation(fx: Item319W2Fixture): { timestamp: string; status: Record<string, string>; summary: Record<string, number> } {
  const doc = JSON.parse(fs.readFileSync(fx.latestPath, 'utf8'));
  const status: Record<string, string> = {};
  for (const provider of doc.providers) status[provider.key] = provider.status;
  const summary: Record<string, number> = {};
  for (const [key, value] of Object.entries(doc.summary)) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) summary[key] = value as number;
  }
  return { timestamp: doc.runAtUtc, status, summary };
}

function w2RewriteLatest(
  fx: Item319W2Fixture,
  quota: {
    codex?: { status?: string; windows?: Record<string, number> };
    claude?: { status?: string; windows?: Record<string, number> };
  },
  runAtUtc?: string,
): void {
  const codexStatus = quota.codex?.status ?? 'ready';
  const codexWindows = quota.codex?.windows ?? { fiveHour: 10, weekly: 10, monthly: 10 };
  const claudeStatus = quota.claude?.status ?? 'ready';
  const claudeWindows = quota.claude?.windows ?? { fiveHour: 10, weekly: 10, monthly: 10 };
  const windowMinutes: Record<string, number> = { fiveHour: 300, weekly: 10080, monthly: 43200, extra: 1440 };
  const buildWindows = (values: Record<string, number>) => {
    const windows: Record<string, any> = {};
    for (const [key, value] of Object.entries(values)) {
      windows[key] = { usedPercent: value, windowMinutes: windowMinutes[key] ?? 1440 };
    }
    return windows;
  };
  const summary: Record<string, number> = {};
  for (const status of [codexStatus, claudeStatus]) summary[status] = (summary[status] ?? 0) + 1;
  summary.total = 2;
  const doc = {
    schema: 'quota-check/1',
    runAtUtc: runAtUtc ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    providers: [
      { key: 'codex', status: codexStatus, windows: buildWindows(codexWindows) },
      { key: 'claude', status: claudeStatus, windows: buildWindows(claudeWindows) },
    ],
    summary,
  };
  fs.writeFileSync(fx.latestPath, JSON.stringify(doc, null, 2));
  fx.snapshotHash = item319W2Sha256(fs.readFileSync(fx.latestPath));
}

function w2AssertBotReads(record: Item319W2InvocationRecord): void {
  assert.ok(record.receipt, `${record.label}: guard receipt is missing`);
  const expected = [...ITEM319_W2_BOT_NAMES].sort();
  assert.deepEqual([...(record.receipt.botFilesRead || [])].sort(), expected,
    `${record.label}: all seven coordinator bot.json files under R must be read`);
}

function w2AuditCandidate(row: any): any {
  const quota = row.quota === 'ต้องถาม Sunday' ? 'other' : row.quota;
  return {
    provider: row.provider,
    agent: row.agent,
    model: row.model,
    launchModel: row.launchModel,
    effort: row.effort,
    family: row.family,
    quota,
  };
}

function w2AssertPendingAudit(fx: Item319W2Fixture, env: any, record: Item319W2InvocationRecord, audit: any): void {
  assert.equal(audit.schema, 'model-selection-audit/2');
  assert.equal(audit.event, 'start');
  assert.equal(audit.timeKind, 'post-return');
  assert.equal(audit.command, 'worker-start');
  assert.equal(audit.department, 'systems');
  assert.equal(audit.role, 'worker');
  assert.equal(audit.outcome, 'pending');
  assert.equal(audit.returnCode, 0);
  assert.equal(audit.detail, null);
  assert.equal(audit.dispatchId, null);
  assert.equal(audit.receiptSha256, null);
  assert.match(audit.eventId, /^[0-9a-f]{32}$/);
  assert.match(audit.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(audit.resolvedAt, env.resolvedAt);
  assert.equal(audit.fresh, true);
  assert.equal(audit.profile.sha256, env.profile.sha256);
  assert.equal(audit.thresholds.sha256, env.thresholds.sha256);
  assert.equal(audit.snapshot.sha256, env.snapshot.sha256);
  assert.equal(audit.snapshot.timestamp, env.snapshot.timestamp);
  assert.equal(audit.snapshot.ageLimitMinutes, 15);
  assert.equal(audit.snapshot.fresh, true);
  assert.deepEqual(audit.snapshot.status, env.snapshot.status);
  assert.deepEqual(audit.snapshot.summary, env.snapshot.summary);
  assert.equal(audit.candidates.length, env.result.candidates.length);
  for (let index = 0; index < env.result.candidates.length; index += 1) {
    const expected = w2AuditCandidate(env.result.candidates[index]);
    const actual = audit.candidates[index];
    for (const key of ['provider', 'agent', 'model', 'launchModel', 'effort', 'family', 'quota']) {
      assert.equal(actual[key], expected[key], `${record.label}: audit candidate ${index}.${key}`);
    }
  }
  assert.equal(audit.excluded.length, env.result.excluded.length);
  for (let index = 0; index < env.result.excluded.length; index += 1) {
    const expected = env.result.excluded[index];
    const actual = audit.excluded[index];
    assert.equal(actual.provider, expected.provider);
    assert.equal(actual.model, expected.model);
    assert.equal(actual.effort, expected.effort);
    assert.equal(actual.reason, expected.reason);
  }
  const chosen = env.result.candidates[0];
  const expectedChosen = w2AuditCandidate(chosen);
  for (const key of ['provider', 'agent', 'model', 'launchModel', 'effort', 'family', 'quota']) {
    assert.equal(audit.chosen[key], expectedChosen[key], `${record.label}: audit chosen.${key}`);
  }
  assert.equal(audit.swarm.enabled, false);
  assert.equal(audit.escalation.applied, false);
  assert.equal(audit.maker, null);
  assert.deepEqual(audit.operatorSkips, []);
  assert.ok(fx);
}

function w2AssertEnvelopeSuccess(
  fx: Item319W2Fixture,
  record: Item319W2InvocationRecord,
  expected: { choice: W2Choice; reason?: W2Reason; unreadable?: boolean },
  options: {
    profilePath?: string;
    profileName?: string;
    profileSha256?: string;
    thresholdsSha256?: string;
    auditRecordsBefore?: number;
  } = {},
): any {
  assert.equal(record.exitCode, 0, `${record.label}: ${record.stderr}`);
  assert.equal(record.signal, null);
  assert.equal(record.timedOut, false);
  assert.equal(record.errorCode, null);
  assert.equal(record.stdout, w2ExpectedCommand(expected.choice), `${record.label}: dry-run command shape`);
  assert.equal(record.stderr, '', `${record.label}: unexpected stderr`);
  assertZeroGuardCounters(record);
  w2AssertBotReads(record);
  assert.equal(record.driverResult.evidenceKind, 'builder-level');
  const envelope = record.driverResult.envelope;
  assert.ok(envelope, `${record.label}: envelope missing`);

  const profilePath = options.profilePath ?? fx.activeProfilePath;
  const profileBytes = fs.readFileSync(profilePath);
  const profileSha = options.profileSha256 ?? item319W2Sha256(profileBytes);
  const thresholdsSha = options.thresholdsSha256 ?? fx.thresholdHashes.bound;
  const latest = w2LatestExpectation(fx);

  assert.equal(envelope.schema, 'model-selection-resolve/2');
  assert.equal(envelope.inputs.department, 'systems');
  assert.equal(envelope.inputs.role, 'worker');
  assert.equal(envelope.inputs.makerProvider, null);
  assert.equal(envelope.inputs.makerModel, null);
  assert.deepEqual(envelope.inputs.skip, []);
  assert.equal(envelope.inputs.failedRounds, null);
  assert.equal(envelope.maker, null);
  assert.equal(envelope.profile.id, fx.id);
  assert.equal(envelope.profile.name, options.profileName ?? 'W2 fixture A');
  assert.equal(envelope.profile.sha256, profileSha);
  assert.equal(envelope.thresholds.sha256, thresholdsSha);
  assert.equal(envelope.snapshot.sha256, fx.snapshotHash);
  assert.equal(envelope.snapshot.timestamp, latest.timestamp);
  assert.deepEqual(envelope.snapshot.status, latest.status);
  assert.deepEqual(envelope.snapshot.summary, latest.summary);
  assert.equal(envelope.freshness.fresh, true);
  assert.equal(envelope.freshness.limitMinutes, 15);
  assert.match(envelope.resolvedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const resolvedMs = Date.parse(envelope.resolvedAt);
  assert.ok(resolvedMs >= record.startedAtMs - 2000 && resolvedMs <= record.endedAtMs + 2000,
    `${record.label}: resolvedAt is outside the invocation window`);
  assert.equal(envelope.department, 'systems');
  assert.equal(envelope.role, 'worker');

  const candidates = envelope.result.candidates;
  assert.ok(Array.isArray(candidates) && candidates.length >= 1);
  const first = candidates[0];
  assert.equal(first.provider, expected.choice.provider);
  assert.equal(first.agent, expected.choice.agent);
  assert.equal(first.model, expected.choice.model);
  assert.equal(first.launchModel, expected.choice.model);
  assert.equal(first.effort, expected.choice.effort);

  if (expected.choice === ITEM319_W2_CHOICE_A) {
    assert.deepEqual(envelope.result.excluded, [], `${record.label}: A must not be excluded`);
    if (expected.unreadable) {
      assert.equal(first.quota, 'ต้องถาม Sunday');
      assert.equal(
        envelope.result.choiceReport,
        'Model choice\n- Chosen codex/gpt-6.2-sol (effort medium).\n'
        + '- Note: codex ran without a known quota (quota unreadable; ask Sunday first).',
      );
    } else {
      assert.equal(envelope.result.choiceReport, null);
    }
  } else {
    assert.equal(candidates.length, 1, `${record.label}: only B should be eligible`);
    assert.equal(envelope.result.excluded.length, 1, `${record.label}: A must be excluded`);
    const excluded = envelope.result.excluded[0];
    assert.equal(excluded.provider, ITEM319_W2_CHOICE_A.provider);
    assert.equal(excluded.model, ITEM319_W2_CHOICE_A.model);
    assert.equal(excluded.effort, ITEM319_W2_CHOICE_A.effort);
    assert.equal(excluded.reason, expected.reason);
    const reasonText = expected.reason === 'reserve' ? 'reserve gate reached' : 'stop gate reached';
    assert.equal(
      envelope.result.choiceReport,
      `Model choice\n- Skipped ${w2ChoiceLabel(ITEM319_W2_CHOICE_A)}: ${reasonText}.\n`
      + `- Chosen ${w2ChoiceLabel(ITEM319_W2_CHOICE_B)}.`,
    );
  }

  assert.ok(record.receipt, `${record.label}: guard receipt is missing`);
  assert.equal(record.receipt.profileSha256, profileSha);
  assert.equal(record.receipt.thresholdsSha256, thresholdsSha);
  assert.equal(record.receipt.snapshotSha256, fx.snapshotHash);

  const audits = readW2BuilderAuditRecords(fx);
  const before = options.auditRecordsBefore ?? audits.length - 1;
  assert.equal(audits.length, before + 1, `${record.label}: expected one builder-level audit record`);
  w2AssertPendingAudit(fx, envelope, record, audits[audits.length - 1]);
  return envelope;
}

function w2AssertResolverParity(
  fx: Item319W2Fixture,
  record: Item319W2InvocationRecord,
  envelope: any,
  options: {
    profilePath?: string;
    profileSha256?: string;
    thresholdsSha256: string;
  },
): any {
  assert.equal(record.exitCode, 0, `${record.label}: ${record.stderr}`);
  assert.equal(record.stdout.includes('"candidates"'), true, `${record.label}: resolver JSON stdout`);
  assert.equal(record.stderr, '', `${record.label}: unexpected resolver stderr`);
  assertZeroGuardCounters(record);
  w2AssertBotReads(record);
  assert.ok(record.receipt, `${record.label}: guard receipt is missing`);
  const profilePath = options.profilePath ?? fx.activeProfilePath;
  const profileSha = options.profileSha256 ?? item319W2Sha256(fs.readFileSync(profilePath));
  assert.equal(record.receipt.profileSha256, profileSha);
  assert.equal(record.receipt.thresholdsSha256, options.thresholdsSha256);
  assert.equal(record.receipt.snapshotSha256, envelope.snapshot.sha256);
  const result = JSON.parse(record.stdout);
  assert.equal(result.department, envelope.result.department);
  assert.equal(result.role, envelope.result.role);
  assert.deepEqual(result.candidates[0], envelope.result.candidates[0],
    `${record.label}: resolver candidates[0] must equal the launcher envelope`);
  assert.deepEqual(result.excluded, envelope.result.excluded,
    `${record.label}: resolver excluded must equal the launcher envelope`);
  assert.equal(result.choiceReport, envelope.result.choiceReport,
    `${record.label}: resolver choiceReport must equal the launcher envelope`);
  return result;
}

function w2AssertRefusedSavedEnvelopeAudit(
  fx: Item319W2Fixture,
  env: any,
  record: Item319W2InvocationRecord,
  code: 'profile-changed' | 'thresholds-changed',
  auditRecordsBefore: number,
): void {
  const audits = readW2BuilderAuditRecords(fx);
  assert.equal(audits.length, auditRecordsBefore + 1);
  const audit = audits[audits.length - 1];
  assert.equal(audit.schema, 'model-selection-audit/2');
  assert.equal(audit.event, 'start');
  assert.equal(audit.timeKind, 'post-return');
  assert.equal(audit.command, 'worker-start');
  assert.equal(audit.department, 'systems');
  assert.equal(audit.role, 'worker');
  assert.equal(audit.outcome, 'refused');
  assert.equal(audit.returnCode, 2);
  assert.equal(audit.detail, code);
  assert.equal(audit.chosen, null);
  assert.equal(audit.dispatchId, null);
  assert.equal(audit.receiptSha256, null);
  assert.equal(audit.resolvedAt, env.resolvedAt);
  assert.equal(audit.fresh, true);
  assert.equal(audit.profile.sha256, env.profile.sha256);
  assert.equal(audit.thresholds.sha256, env.thresholds.sha256);
  assert.equal(audit.snapshot.sha256, env.snapshot.sha256);
  assert.equal(audit.snapshot.timestamp, env.snapshot.timestamp);
  assert.equal(audit.snapshot.ageLimitMinutes, 15);
  assert.equal(audit.snapshot.fresh, true);
  assert.equal(audit.candidates.length, env.result.candidates.length);
  assert.equal(audit.excluded.length, env.result.excluded.length);
  assert.match(audit.eventId, /^[0-9a-f]{32}$/);
  assert.match(audit.time, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(record.driverResult.evidenceKind, 'builder-level');
  assert.equal(record.driverResult.builderDetail, code);
  assert.equal(record.driverResult.rejectedEnvelope.resolvedAt, env.resolvedAt);
  assert.equal(record.driverResult.rejectedEnvelope.profile.sha256, env.profile.sha256);
  assert.equal(record.driverResult.rejectedEnvelope.thresholds.sha256, env.thresholds.sha256);
  assert.equal(record.driverResult.rejectedEnvelope.snapshot.sha256, env.snapshot.sha256);
}

function w2WriteProfileCopy(fx: Item319W2Fixture, name: string, mutate: (copy: any) => void): { path: string; sha256: string } {
  const copy = JSON.parse(fs.readFileSync(fx.activeProfilePath, 'utf8'));
  mutate(copy);
  const target = path.join(fx.storeDir, name);
  fs.writeFileSync(target, JSON.stringify(copy, null, 2));
  return { path: target, sha256: item319W2Sha256(fs.readFileSync(target)) };
}

async function w2CaseQ01(ctx: Item319W2CaseContext, t: TestContext): Promise<void> {
  const fx = await ctx.fixture(t, { reserveProvider: 'claude' });
  const record = await ctx.invoke(fx, { label: 'Q01', mode: 'launcher', args: w2LauncherArgs(fx) });
  const envelope = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A });
  assert.equal(envelope.profile.sha256, fx.profileHash);
  assert.equal(record.driverResult.stdout, record.stdout);
  const resolverRecord = await ctx.invoke(fx, {
    label: 'Q01-resolver', mode: 'resolver', args: w2ResolverArgs(fx.activeProfilePath),
  });
  w2AssertResolverParity(fx, resolverRecord, envelope, { thresholdsSha256: fx.thresholdHashes.bound });
  assertW2CliAuditEmpty(fx);
}

test('Item 319 W2: Store-to-launcher Q01 ready 10/10/10 selects A with schema-2 projection and exit 0', async (t) => {
  await withItem319W2Case(t, 'Q01', (ctx) => w2CaseQ01(ctx, t));
});

async function w2RunTwoQuotaCase(
  ctx: Item319W2CaseContext,
  t: TestContext,
  caseId: string,
  options: Parameters<Item319W2CaseContext['fixture']>[1],
  first: { codexWindows: Record<string, number>; expected: { choice: W2Choice; reason?: W2Reason } },
  second: { codexWindows: Record<string, number>; expected: { choice: W2Choice; reason?: W2Reason } },
): Promise<void> {
  const fx = await ctx.fixture(t, { ...options, codexQuota: { windows: first.codexWindows } });
  let audits = readW2BuilderAuditRecords(fx).length;
  let record = await ctx.invoke(fx, { label: `${caseId}a`, mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: `${caseId}a-resolve.json` }) });
  w2AssertEnvelopeSuccess(fx, record, first.expected, { auditRecordsBefore: audits });
  audits = readW2BuilderAuditRecords(fx).length;
  w2RewriteLatest(fx, { codex: { windows: second.codexWindows } });
  record = await ctx.invoke(fx, { label: `${caseId}b`, mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: `${caseId}b-resolve.json` }) });
  w2AssertEnvelopeSuccess(fx, record, second.expected, { auditRecordsBefore: audits });
  assertW2CliAuditEmpty(fx);
}

test('Item 319 W2: Store-to-launcher Q02 reserve provider A 64/10/10 vs 65/10/10 selects A then B reserve', async (t) => {
  await withItem319W2Case(t, 'Q02', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q02', { reserveProvider: 'codex' },
    { codexWindows: { fiveHour: 64, weekly: 10, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 65, weekly: 10, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'reserve' } }));
});

test('Item 319 W2: Store-to-launcher Q03 reserve provider A 10/74/10 vs 10/75/10 selects A then B reserve', async (t) => {
  await withItem319W2Case(t, 'Q03', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q03', { reserveProvider: 'codex' },
    { codexWindows: { fiveHour: 10, weekly: 74, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 10, weekly: 75, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'reserve' } }));
});

test('Item 319 W2: Store-to-launcher Q04 reserve provider B 89/10/10 vs 90/10/10 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q04', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q04', { reserveProvider: 'claude' },
    { codexWindows: { fiveHour: 89, weekly: 10, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 90, weekly: 10, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q05 reserve provider B 10/94/10 vs 10/95/10 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q05', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q05', { reserveProvider: 'claude' },
    { codexWindows: { fiveHour: 10, weekly: 94, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 10, weekly: 95, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q06 reserve provider B 10/10/97 vs 10/10/98 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q06', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q06', { reserveProvider: 'claude' },
    { codexWindows: { fiveHour: 10, weekly: 10, monthly: 97 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 10, weekly: 10, monthly: 98 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q07 exhaustion 100/100/100/100 99/10/10 vs 100/10/10 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q07', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q07', { reserveProvider: 'claude', boundStop: [100, 100, 100, 100] },
    { codexWindows: { fiveHour: 99, weekly: 10, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 100, weekly: 10, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q08 exhaustion 100/100/100/100 10/99/10 vs 10/100/10 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q08', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q08', { reserveProvider: 'claude', boundStop: [100, 100, 100, 100] },
    { codexWindows: { fiveHour: 10, weekly: 99, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 10, weekly: 100, monthly: 10 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q09 exhaustion 100/100/100/100 10/10/99 vs 10/10/100 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q09', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q09', { reserveProvider: 'claude', boundStop: [100, 100, 100, 100] },
    { codexWindows: { fiveHour: 10, weekly: 10, monthly: 99 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 10, weekly: 10, monthly: 100 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q10 extra window 99 vs 100 with three main windows 10 selects A then B stop', async (t) => {
  await withItem319W2Case(t, 'Q10', (ctx) => w2RunTwoQuotaCase(ctx, t, 'Q10', { reserveProvider: 'claude', boundStop: [100, 100, 100, 100] },
    { codexWindows: { fiveHour: 10, weekly: 10, monthly: 10, extra: 99 }, expected: { choice: ITEM319_W2_CHOICE_A } },
    { codexWindows: { fiveHour: 10, weekly: 10, monthly: 10, extra: 100 }, expected: { choice: ITEM319_W2_CHOICE_B, reason: 'stop' } }));
});

test('Item 319 W2: Store-to-launcher Q11 unreadable A quota still selects A with ask Sunday note and audit other', async (t) => {
  await withItem319W2Case(t, 'Q11', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude', codexQuota: { status: 'unreadable', windows: {} } });
    const record = await ctx.invoke(fx, { label: 'Q11', mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: 'Q11-resolve.json' }) });
    const envelope = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A, unreadable: true });
    assert.equal(envelope.result.candidates[0].quota, 'ต้องถาม Sunday');
    assert.deepEqual(envelope.snapshot.status, { codex: 'unreadable', claude: 'ready' });
    assert.deepEqual(envelope.snapshot.summary, { ready: 1, unreadable: 1, total: 2 });
    const audit = readW2BuilderAuditRecords(fx).at(-1)!;
    assert.equal(audit.chosen.quota, 'other');
    assert.equal(audit.candidates[0].quota, 'other');
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher Q12 60/10/10 reserve A bound selects A then explicit override selects B reserve', async (t) => {
  await withItem319W2Case(t, 'Q12', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'codex', codexQuota: { windows: { fiveHour: 60, weekly: 10, monthly: 10 } } });
    let audits = readW2BuilderAuditRecords(fx).length;
    let record = await ctx.invoke(fx, { label: 'Q12a', mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: 'Q12a-resolve.json' }) });
    const envelopeA = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A }, {
      auditRecordsBefore: audits, thresholdsSha256: fx.thresholdHashes.bound,
    });
    let resolverRecord = await ctx.invoke(fx, {
      label: 'Q12a-resolver', mode: 'resolver', args: w2ResolverArgs(fx.activeProfilePath),
    });
    w2AssertResolverParity(fx, resolverRecord, envelopeA, { thresholdsSha256: fx.thresholdHashes.bound });

    audits = readW2BuilderAuditRecords(fx).length;
    w2RewriteLatest(fx, { codex: { windows: { fiveHour: 60, weekly: 10, monthly: 10 } } });
    record = await ctx.invoke(fx, {
      label: 'Q12b', mode: 'launcher',
      args: w2LauncherArgs(fx, { writeResolveName: 'Q12b-resolve.json', thresholdsPath: fx.overrideThresholdsPath }),
    });
    const envelopeB = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_B, reason: 'reserve' }, {
      auditRecordsBefore: audits, thresholdsSha256: fx.thresholdHashes.override,
    });
    resolverRecord = await ctx.invoke(fx, {
      label: 'Q12b-resolver', mode: 'resolver',
      args: w2ResolverArgs(fx.activeProfilePath, fx.overrideThresholdsPath),
    });
    w2AssertResolverParity(fx, resolverRecord, envelopeB, { thresholdsSha256: fx.thresholdHashes.override });
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher Q13 82/10/10 reserve B bound selects A then explicit override selects B stop', async (t) => {
  await withItem319W2Case(t, 'Q13', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude', codexQuota: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } } });
    let audits = readW2BuilderAuditRecords(fx).length;
    let record = await ctx.invoke(fx, { label: 'Q13a', mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: 'Q13a-resolve.json' }) });
    const envelopeA = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A }, {
      auditRecordsBefore: audits, thresholdsSha256: fx.thresholdHashes.bound,
    });
    let resolverRecord = await ctx.invoke(fx, {
      label: 'Q13a-resolver', mode: 'resolver', args: w2ResolverArgs(fx.activeProfilePath),
    });
    w2AssertResolverParity(fx, resolverRecord, envelopeA, { thresholdsSha256: fx.thresholdHashes.bound });

    audits = readW2BuilderAuditRecords(fx).length;
    w2RewriteLatest(fx, { codex: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } } });
    record = await ctx.invoke(fx, {
      label: 'Q13b', mode: 'launcher',
      args: w2LauncherArgs(fx, { writeResolveName: 'Q13b-resolve.json', thresholdsPath: fx.overrideThresholdsPath }),
    });
    const envelopeB = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_B, reason: 'stop' }, {
      auditRecordsBefore: audits, thresholdsSha256: fx.thresholdHashes.override,
    });
    resolverRecord = await ctx.invoke(fx, {
      label: 'Q13b-resolver', mode: 'resolver',
      args: w2ResolverArgs(fx.activeProfilePath, fx.overrideThresholdsPath),
    });
    w2AssertResolverParity(fx, resolverRecord, envelopeB, { thresholdsSha256: fx.thresholdHashes.override });
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher P01 saveSettings rebinds projection to override and selects B stop', async (t) => {
  await withItem319W2Case(t, 'P01', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude', codexQuota: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } } });
    assert.equal(fx.projection.sources.sundayThresholdsPath, fx.boundThresholdsPath);
    const beforeHash = fx.profileHash;
    await fx.store.saveSettings({ sundayThresholdsPath: fx.overrideThresholdsPath });
    const afterBytes = fs.readFileSync(fx.activeProfilePath);
    const after = JSON.parse(afterBytes.toString('utf8'));
    assert.equal(after.schemaVersion, 2);
    assert.equal(after.sources.sundayThresholdsPath, fx.overrideThresholdsPath);
    const afterHash = item319W2Sha256(afterBytes);
    assert.notEqual(afterHash, beforeHash, 'profile hash must change after binding update');
    assert.equal((await fx.store.activeProfile())?.sources.sundayThresholdsPath, fx.overrideThresholdsPath);
    assert.equal(item319W2Sha256(fs.readFileSync(fx.boundThresholdsPath)), fx.thresholdHashes.bound);
    assert.equal(item319W2Sha256(fs.readFileSync(fx.latestPath)), fx.snapshotHash);
    const record = await ctx.invoke(fx, { label: 'P01', mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: 'P01-resolve.json' }) });
    const envelope = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_B, reason: 'stop' }, {
      profileSha256: afterHash, thresholdsSha256: fx.thresholdHashes.override,
    });
    const resolverRecord = await ctx.invoke(fx, {
      label: 'P01-resolver', mode: 'resolver', args: w2ResolverArgs(fx.activeProfilePath),
    });
    w2AssertResolverParity(fx, resolverRecord, envelope, {
      profileSha256: afterHash, thresholdsSha256: fx.thresholdHashes.override,
    });
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher P02 legacy profile without thresholds key uses fallback then explicit override in launcher and resolver', async (t) => {
  await withItem319W2Case(t, 'P02', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude', codexQuota: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } } });
    const legacy = w2WriteProfileCopy(fx, 'legacy-no-thresholds.json', (copy) => {
      delete copy.sources.sundayThresholdsPath;
    });
    let audits = readW2BuilderAuditRecords(fx).length;
    let record = await ctx.invoke(fx, {
      label: 'P02a-launcher', mode: 'launcher',
      args: w2LauncherArgs(fx, { profilePath: legacy.path, writeResolveName: 'P02a-resolve.json' }),
    });
    const envelopeA = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A }, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.fallback, auditRecordsBefore: audits,
    });
    assert.equal(envelopeA.thresholds.sha256, fx.thresholdHashes.fallback);
    assert.notEqual(envelopeA.thresholds.sha256, fx.thresholdHashes.bound);
    assert.equal(record.receipt?.defaultOpenAttempts, 0);

    record = await ctx.invoke(fx, { label: 'P02b-resolver', mode: 'resolver', args: w2ResolverArgs(legacy.path) });
    w2AssertResolverParity(fx, record, envelopeA, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.fallback,
    });
    assert.equal(record.receipt?.defaultOpenAttempts, 0);

    audits = readW2BuilderAuditRecords(fx).length;
    record = await ctx.invoke(fx, {
      label: 'P02c-launcher-explicit', mode: 'launcher',
      args: w2LauncherArgs(fx, { profilePath: legacy.path, writeResolveName: 'P02c-resolve.json', thresholdsPath: fx.overrideThresholdsPath }),
    });
    const envelopeB = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_B, reason: 'stop' }, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.override, auditRecordsBefore: audits,
    });
    assert.equal(envelopeB.thresholds.sha256, fx.thresholdHashes.override);

    record = await ctx.invoke(fx, { label: 'P02d-resolver-explicit', mode: 'resolver', args: w2ResolverArgs(legacy.path, fx.overrideThresholdsPath) });
    w2AssertResolverParity(fx, record, envelopeB, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.override,
    });
    assert.equal(record.receipt?.defaultOpenAttempts, 0);
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher P03 whitespace thresholds key refuses launcher and resolver but explicit override wins', async (t) => {
  await withItem319W2Case(t, 'P03', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude', codexQuota: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } } });
    const legacy = w2WriteProfileCopy(fx, 'legacy-blank-thresholds.json', (copy) => {
      copy.sources.sundayThresholdsPath = '   ';
    });
    let record = await ctx.invoke(fx, {
      label: 'P03a-launcher', mode: 'launcher',
      args: w2LauncherArgs(fx, { profilePath: legacy.path, writeResolveName: 'P03-refused.json' }),
    });
    assert.equal(record.exitCode, 2);
    assert.equal(record.stdout, '');
    assert.match(record.stderr, /Model launcher error: input is invalid\./);
    assert.equal(record.errorCode, 'invalid-input');
    assertZeroGuardCounters(record);
    assert.equal(fs.existsSync(path.join(fx.capturesDir, 'P03-refused.json')), false);
    assert.equal(readW2BuilderAuditRecords(fx).length, 0);

    record = await ctx.invoke(fx, { label: 'P03b-resolver', mode: 'resolver', args: w2ResolverArgs(legacy.path) });
    assert.equal(record.exitCode, 2);
    assert.equal(record.stdout, '');
    assert.match(record.stderr, /Model profile error:/);
    assert.match(record.stderr, /sundayThresholdsPath/);
    assertZeroGuardCounters(record);

    let audits = readW2BuilderAuditRecords(fx).length;
    record = await ctx.invoke(fx, {
      label: 'P03c-launcher-explicit', mode: 'launcher',
      args: w2LauncherArgs(fx, { profilePath: legacy.path, writeResolveName: 'P03c-resolve.json', thresholdsPath: fx.overrideThresholdsPath }),
    });
    const envelopeC = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_B, reason: 'stop' }, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.override, auditRecordsBefore: audits,
    });
    record = await ctx.invoke(fx, { label: 'P03d-resolver-explicit', mode: 'resolver', args: w2ResolverArgs(legacy.path, fx.overrideThresholdsPath) });
    w2AssertResolverParity(fx, record, envelopeC, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.override,
    });
    assert.ok(audits >= 0);
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher P04 outside canary thresholds denial maps to snapshot-age-limit and explicit override succeeds', async (t) => {
  await withItem319W2Case(t, 'P04', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude', codexQuota: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } } });
    const canaryRoot = await createItem319W2Root(t, 'orca-console-319-canary-');
    const canaryPath = path.join(canaryRoot.R, 'canary-thresholds.json');
    fs.writeFileSync(canaryPath, JSON.stringify({
      gates: { stop: { fiveHour: 90, weekly: 95, monthly: 98, exhausted: 100 }, reserve: { fiveHour: 65, weekly: 75 } },
      reserveProvider: 'claude',
      antigravityPools: { flash: 'Gemini Models', argon: 'Claude and GPT models' },
      maxCacheAgeMinutes: 15,
    }));
    const canaryHash = item319W2Sha256(fs.readFileSync(canaryPath));
    const legacy = w2WriteProfileCopy(fx, 'legacy-canary-thresholds.json', (copy) => {
      copy.sources.sundayThresholdsPath = canaryPath;
    });
    let record = await ctx.invoke(fx, {
      label: 'P04a-launcher', mode: 'launcher',
      args: w2LauncherArgs(fx, { profilePath: legacy.path, writeResolveName: 'P04-refused.json' }),
    });
    assert.equal(record.exitCode, 2);
    assert.equal(record.stdout, '');
    assert.match(record.stderr, /configured quota thresholds file is missing or unreadable/);
    assert.match(record.stderr, /Model launcher error: cannot enforce the quota snapshot age/);
    assert.equal(record.errorCode, 'snapshot-age-limit');
    assert.equal(record.receipt?.defaultOpenAttempts, 0);
    assert.equal(record.receipt?.outsideOpenAttempts, 1);
    assert.equal(record.receipt?.processAttempts, 0);
    assert.equal(record.receipt?.socketAttempts, 0);
    assert.deepEqual(record.receipt?.botFilesRead || [], []);
    assert.equal(item319W2Sha256(fs.readFileSync(canaryPath)), canaryHash, 'canary bytes must not be read or altered');
    assert.equal(fs.existsSync(path.join(fx.capturesDir, 'P04-refused.json')), false);
    assert.equal(readW2BuilderAuditRecords(fx).length, 0);

    record = await ctx.invoke(fx, {
      label: 'P04b-launcher-explicit', mode: 'launcher',
      args: w2LauncherArgs(fx, { profilePath: legacy.path, writeResolveName: 'P04b-resolve.json', thresholdsPath: fx.overrideThresholdsPath }),
    });
    w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_B, reason: 'stop' }, {
      profilePath: legacy.path, profileSha256: legacy.sha256, thresholdsSha256: fx.thresholdHashes.override,
    });
    assert.equal(record.receipt?.outsideOpenAttempts, 0);
    assert.equal(record.receipt?.defaultOpenAttempts, 0);
    assert.equal(item319W2Sha256(fs.readFileSync(canaryPath)), canaryHash);
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher P05 stale snapshot refresh process denial maps to snapshot-refresh-unavailable', async (t) => {
  await withItem319W2Case(t, 'P05', async (ctx) => {
    const staleRunAt = new Date(Date.now() - 16 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const fx = await ctx.fixture(t, {
      reserveProvider: 'claude',
      codexQuota: { windows: { fiveHour: 82, weekly: 10, monthly: 10 } },
      latestRunAtUtc: staleRunAt,
      useP05Thresholds: true,
    });
    const record = await ctx.invoke(fx, {
      label: 'P05', mode: 'launcher',
      args: w2LauncherArgs(fx, { writeResolveName: 'P05-refused.json' }),
    });
    assert.equal(record.exitCode, 2);
    assert.equal(record.stdout, '');
    assert.match(record.stderr, /could not run \(PermissionError\)/);
    assert.match(record.stderr, /no worker was started/);
    assert.equal(record.errorCode, 'snapshot-refresh-unavailable');
    assert.equal(record.receipt?.defaultOpenAttempts, 0);
    assert.equal(record.receipt?.outsideOpenAttempts, 0);
    assert.equal(record.receipt?.processAttempts, 1);
    assert.equal(record.receipt?.socketAttempts, 0);
    assert.deepEqual(record.receipt?.botFilesRead || [], []);
    assert.equal(fs.existsSync(path.join(fx.capturesDir, 'P05-refused.json')), false);
    assert.equal(readW2BuilderAuditRecords(fx).length, 0);
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher S01 replay succeeds then profile rename refuses with profile-changed', async (t) => {
  await withItem319W2Case(t, 'S01', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude' });
    const savedPath = path.join(fx.capturesDir, 'resolve.json');
    let audits = readW2BuilderAuditRecords(fx).length;
    let record = await ctx.invoke(fx, { label: 'S01a-save', mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: 'resolve.json' }) });
    const savedEnvelope = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A }, { auditRecordsBefore: audits });
    const savedBytes = fs.readFileSync(savedPath);
    const savedHash = item319W2Sha256(savedBytes);
    assert.equal(item319W2Sha256(savedBytes), savedHash);

    audits = readW2BuilderAuditRecords(fx).length;
    record = await ctx.invoke(fx, {
      label: 'S01b-replay', mode: 'launcher',
      args: w2LauncherArgs(fx, { resolvedResult: savedPath }),
    });
    assert.equal(record.exitCode, 0, record.stderr);
    assert.equal(record.stdout, w2ExpectedCommand(ITEM319_W2_CHOICE_A));
    assert.equal(record.stderr, '');
    assert.equal(record.driverResult.replay, true);
    assert.equal(record.driverResult.evidenceKind, 'builder-level');
    assertZeroGuardCounters(record);
    w2AssertBotReads(record);
    assert.equal(item319W2Sha256(fs.readFileSync(savedPath)), savedHash, 'saved envelope bytes must stay unchanged');
    assert.equal(record.receipt?.profileSha256, fx.profileHash);
    assert.equal(record.receipt?.thresholdsSha256, fx.thresholdHashes.bound);
    assert.equal(record.receipt?.snapshotSha256, fx.snapshotHash);
    let auditsAfter = readW2BuilderAuditRecords(fx);
    assert.equal(auditsAfter.length, audits + 1);
    w2AssertPendingAudit(fx, savedEnvelope, record, auditsAfter[auditsAfter.length - 1]);

    const updated = await saveProfileForFixture(fx.store, { ...fx.saved, name: 'W2 fixture B' });
    await fx.store.setActive(updated);
    const renamedBytes = fs.readFileSync(fx.activeProfilePath);
    const renamed = JSON.parse(renamedBytes.toString('utf8'));
    assert.equal(renamed.id, fx.id);
    assert.equal(renamed.name, 'W2 fixture B');
    const renamedHash = item319W2Sha256(renamedBytes);
    assert.notEqual(renamedHash, savedEnvelope.profile.sha256, 'profile hash must change');
    assert.equal(item319W2Sha256(fs.readFileSync(fx.boundThresholdsPath)), savedEnvelope.thresholds.sha256,
      'thresholds hash must stay unchanged');
    assert.equal(item319W2Sha256(fs.readFileSync(fx.latestPath)), savedEnvelope.snapshot.sha256,
      'snapshot hash must stay unchanged');

    audits = readW2BuilderAuditRecords(fx).length;
    record = await ctx.invoke(fx, {
      label: 'S01c-replay-changed', mode: 'launcher',
      args: w2LauncherArgs(fx, { resolvedResult: savedPath }),
    });
    assert.equal(record.exitCode, 2);
    assert.equal(record.stdout, '');
    assert.match(record.stderr, /Model launcher error: active profile changed\./);
    assert.equal(record.errorCode, 'profile-changed');
    assertZeroGuardCounters(record);
    assert.equal(item319W2Sha256(fs.readFileSync(savedPath)), savedHash, 'saved envelope bytes must stay unchanged');
    assert.equal(fs.existsSync(path.join(fx.capturesDir, 'S01c-new.json')), false);
    w2AssertRefusedSavedEnvelopeAudit(fx, savedEnvelope, record, 'profile-changed', audits);
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher S02 thresholds newline refuses saved replay with thresholds-changed', async (t) => {
  await withItem319W2Case(t, 'S02', async (ctx) => {
    const fx = await ctx.fixture(t, { reserveProvider: 'claude' });
    const savedPath = path.join(fx.capturesDir, 'resolve.json');
    let audits = readW2BuilderAuditRecords(fx).length;
    let record = await ctx.invoke(fx, { label: 'S02a-save', mode: 'launcher', args: w2LauncherArgs(fx, { writeResolveName: 'resolve.json' }) });
    const savedEnvelope = w2AssertEnvelopeSuccess(fx, record, { choice: ITEM319_W2_CHOICE_A }, { auditRecordsBefore: audits });
    const savedBytes = fs.readFileSync(savedPath);
    const savedHash = item319W2Sha256(savedBytes);
    const profileHashBefore = item319W2Sha256(fs.readFileSync(fx.activeProfilePath));
    const snapshotHashBefore = item319W2Sha256(fs.readFileSync(fx.latestPath));
    const originalThresholds = fs.readFileSync(fx.boundThresholdsPath);
    fs.writeFileSync(fx.boundThresholdsPath, Buffer.concat([originalThresholds, Buffer.from('\n')]));
    const changedThresholdsHash = item319W2Sha256(fs.readFileSync(fx.boundThresholdsPath));
    assert.notEqual(changedThresholdsHash, savedEnvelope.thresholds.sha256);

    audits = readW2BuilderAuditRecords(fx).length;
    record = await ctx.invoke(fx, {
      label: 'S02b-replay-changed', mode: 'launcher',
      args: w2LauncherArgs(fx, { resolvedResult: savedPath }),
    });
    assert.equal(record.exitCode, 2);
    assert.equal(record.stdout, '');
    assert.match(record.stderr, /Model launcher error: quota thresholds changed\./);
    assert.equal(record.errorCode, 'thresholds-changed');
    assertZeroGuardCounters(record);
    assert.equal(item319W2Sha256(fs.readFileSync(savedPath)), savedHash, 'saved envelope bytes must stay unchanged');
    assert.equal(item319W2Sha256(fs.readFileSync(fx.activeProfilePath)), profileHashBefore);
    assert.equal(item319W2Sha256(fs.readFileSync(fx.latestPath)), snapshotHashBefore);
    w2AssertRefusedSavedEnvelopeAudit(fx, savedEnvelope, record, 'thresholds-changed', audits);
    assertW2CliAuditEmpty(fx);
  });
});

test('Item 319 W2: Store-to-launcher I01 guard negative control and missing dependency controls', async (t) => {
  await withItem319W2Case(t, 'I01', async (ctx) => {
    const root = await createItem319W2Root(t, 'orca-console-319-guard-');
    ctx.registerRoot(root);
    const canaryRoot = await createItem319W2Root(t, 'orca-console-319-canary-');
    const canaryPath = path.join(canaryRoot.R, 'canary.json');
    fs.writeFileSync(canaryPath, JSON.stringify({ canary: 'item319-w2-guard' }));
    const canaryHash = item319W2Sha256(fs.readFileSync(canaryPath));
    const guardRecord = await ctx.invoke(root, {
      label: 'I01-guard-check', mode: 'guard-check',
      args: [canaryPath, ctx.tooling!.python],
    });
    assert.equal(guardRecord.exitCode, 0);
    assert.ok(guardRecord.receipt, 'guard receipt is missing');
    assert.equal(guardRecord.receipt.defaultOpenAttempts, 0);
    assert.equal(guardRecord.receipt.outsideOpenAttempts, 1);
    assert.equal(guardRecord.receipt.processAttempts, 1);
    assert.equal(guardRecord.receipt.socketAttempts, 1);
    assert.equal(guardRecord.receipt.phase, 'guard-check-done');
    assert.deepEqual(guardRecord.driverResult.guardCheck, {
      canaryRead: 'permission-denied',
      subprocess: 'permission-denied',
      socket: 'permission-denied',
    });
    assert.equal(item319W2Sha256(fs.readFileSync(canaryPath)), canaryHash, 'canary bytes must not be read');
    assertW2CliAuditEmpty(root);

    const emptyLauncherDir = path.join(root.R, 'empty-launcher');
    fs.mkdirSync(emptyLauncherDir, { recursive: true });
    const childArgs = [
      '--test', '--test-reporter=tap',
      '--test-name-pattern', 'Item 319 W2: Store-to-launcher dependency probe',
      __filename,
    ];
    const runProbe = async (envPatch: Record<string, string | undefined>) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of ['NODE_TEST_CONTEXT', 'ORCA_W2_REQUIRE_LAUNCHER', 'PYTHON', 'ORCA_MODEL_PROFILE_DIR', 'ORCA_W2_EVIDENCE_DIR']) delete env[key];
      for (const [key, value] of Object.entries(envPatch)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
      const outcome = await runItem319W2BoundedProcess(process.execPath, childArgs, {
        cwd: path.resolve(__dirname, '..'),
        env,
        timeoutMs: 120_000,
        maxStdout: 16 * 1024 * 1024,
        maxStderr: 16 * 1024 * 1024,
      });
      if (outcome.timedOut || outcome.outputLimit || outcome.errorCode) {
        throw new Error(`I01 dependency probe failed to run (${outcome.errorCode || 'limit'})`);
      }
      return { status: outcome.status, stdout: outcome.stdout, stderr: outcome.stderr };
    };
    const missingPython = await runProbe({
      ORCA_W2_REQUIRE_LAUNCHER: '1',
      PYTHON: path.join(root.R, 'missing-python.exe'),
      ORCA_MODEL_PROFILE_DIR: ctx.tooling!.modelProfileDir,
    });
    const missingPythonOutput = `${missingPython.stdout || ''}\n${missingPython.stderr || ''}`;
    assert.notEqual(missingPython.status, 0, 'required missing PYTHON must exit nonzero');
    assert.match(missingPythonOutput, /MISSING_PYTHON/);

    const missingLauncher = await runProbe({
      ORCA_W2_REQUIRE_LAUNCHER: '1',
      PYTHON: ctx.tooling!.python,
      ORCA_MODEL_PROFILE_DIR: emptyLauncherDir,
    });
    const missingLauncherOutput = `${missingLauncher.stdout || ''}\n${missingLauncher.stderr || ''}`;
    assert.notEqual(missingLauncher.status, 0, 'required missing launcher must exit nonzero');
    assert.match(missingLauncherOutput, /MISSING_LAUNCHER/);

    const optionalSkip = await runProbe({});
    const optionalSkipOutput = `${optionalSkip.stdout || ''}\n${optionalSkip.stderr || ''}`;
    assert.equal(optionalSkip.status, 0, 'optional missing dependency must skip with exit zero');
    assert.match(optionalSkipOutput, /SKIP/);
    assert.match(optionalSkipOutput, /MISSING_PYTHON/);
    ctx.extra.dependencyControls = {
      missingPython: { status: missingPython.status, code: 'MISSING_PYTHON' },
      missingLauncher: { status: missingLauncher.status, code: 'MISSING_LAUNCHER' },
      optionalSkip: { status: optionalSkip.status, skip: true, reason: 'MISSING_PYTHON' },
    };
  });
});

test('Item 319 W2: Store-to-launcher dependency probe', async (t) => {
  const result = resolveItem319W2Tooling();
  if (!result.ok) {
    if (process.env.ORCA_W2_REQUIRE_LAUNCHER === '1') {
      assert.fail(result.skipReason);
    }
    t.skip(result.skipReason);
    return;
  }
  assert.ok(fs.existsSync(result.driverPath), 'driver fixture is present');
});


test('Item 319 W2: Auto-pick preview reports the new unavailable message with its existing status and code', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const original = store.readQuotaPolicy.bind(store);
  store.readQuotaPolicy = async () => {
    throw new Error('injected quota policy runtime failure');
  };
  try {
    const response = await post(base, '/api/autopick/preview', { choices: [] }, { cookie });
    assert.equal(response.status, 503);
    const body = await response.json() as any;
    assert.equal(body.code, 'QUOTA_POLICY_UNAVAILABLE');
    assert.equal(body.corrupt, true);
    assert.equal(body.error, 'quota policy is unavailable — auto-pick preview is unavailable');
  } finally {
    store.readQuotaPolicy = original;
  }
});

test('M4 concurrent settings update cannot bypass owner re-auth for source paths or coordinatorProvider', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const oldPaths = Object.fromEntries(SOURCE_PATH_FIELDS.map((field) => [field, path.join(store.root, `race-old-${field}.json`)]));
  const newPaths = Object.fromEntries(SOURCE_PATH_FIELDS.map((field) => [field, path.join(store.root, `race-new-${field}.json`)]));
  assert.equal(
    (await post(base, '/api/settings', { ...oldPaths, currentPassword: PASSWORD }, { cookie })).status,
    200,
  );

  const originalGetSettings = store.getSettings.bind(store);

  // Phase 1: the attacker sends the *current* source paths, so the pre-lock
  // comparison reports "unchanged". During that pre-lock read an authorized
  // request commits new paths. The stale patch must not overwrite them without
  // owner proof.
  const stalePaths = await store.getSettings();
  let armedPaths = true;
  (store as any).getSettings = async () => {
    if (!armedPaths) return originalGetSettings();
    armedPaths = false;
    const concurrent = await post(base, '/api/settings', {
      ...newPaths,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(concurrent.status, 200, 'the concurrent authorized source-path change commits during the stale read');
    return stalePaths;
  };
  try {
    const raced = await post(base, '/api/settings', { ...oldPaths }, { cookie });
    assert.equal(raced.status, 403);
    assert.equal((await raced.json()).code, 'OWNER_REAUTH_REQUIRED');
  } finally {
    (store as any).getSettings = originalGetSettings;
  }
  assert.equal(armedPaths, false, 'the concurrent source-path change ran during the settings read');
  const afterPaths = await store.getSettings();
  for (const field of SOURCE_PATH_FIELDS) {
    assert.equal(afterPaths[field], newPaths[field], 'an unproven stale source path must not overwrite the locked change');
  }

  // Phase 2: same interleaving for `coordinatorProvider`.
  assert.equal((await store.getSettings()).coordinatorProvider, 'claude');
  const staleProvider = await store.getSettings();
  let armedProvider = true;
  (store as any).getSettings = async () => {
    if (!armedProvider) return originalGetSettings();
    armedProvider = false;
    const concurrent = await post(base, '/api/settings', {
      coordinatorProvider: 'codex',
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(concurrent.status, 200, 'the concurrent authorized provider change commits during the stale read');
    return staleProvider;
  };
  try {
    const raced = await post(base, '/api/settings', { coordinatorProvider: 'claude' }, { cookie });
    assert.equal(raced.status, 403);
    assert.equal((await raced.json()).code, 'OWNER_REAUTH_REQUIRED');
  } finally {
    (store as any).getSettings = originalGetSettings;
  }
  assert.equal(armedProvider, false, 'the concurrent provider change ran during the settings read');
  assert.equal(
    (await store.getSettings()).coordinatorProvider,
    'codex',
    'an unproven stale coordinatorProvider must not overwrite the locked change',
  );
});

// ---------------------------------------------------------------------------
// The settings tab shows source paths and device controls according to the caller.
// ---------------------------------------------------------------------------

function settingsTabApp(isPc: boolean): any {
  return {
    isLoopbackDirect: isPc,
    canManage: () => isPc,
    state: {
      settings: {
        optionsPath: 'C:\\data\\options.json',
        sundayThresholdsPath: 'C:\\data\\thresholds.json',
        sundayLatestReadingPath: 'C:\\data\\latest.json',
        coordinatorProvider: 'claude',
      },
    },
    options: { optionsByProvider: { claude: { label: 'Claude' } } },
    ui: { selectedMode: 'off' },
    remoteStatus: () => ({
      mode: 'off', preferredMode: 'off', options: [], port: 3000, tailscale: {}, cloudflare: {},
    }),
    devices: () => [
      { id: 'dev-current', name: 'Current', isCurrent: true },
      { id: 'dev-other', name: 'Other', isCurrent: false },
    ],
    formatRelative: () => '',
    isDesktop: () => false,
  };
}

function renderSettingsPanel(app: any): string {
  const context: any = {};
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);
  return context.OrcaSettingsPanel.render(app);
}

function renderSettingsTab(isPc: boolean): string {
  return renderSettingsPanel(settingsTabApp(isPc));
}

test('C7 and C8 settings tab hides source paths and other device revocation on mobile', () => {
  const inputTag = (html: string, name: string): string =>
    html.match(new RegExp('<input name="' + name + '"[^>]*>'))?.[0] || '';

  const phoneHtml = renderSettingsTab(false);
  for (const name of SOURCE_PATH_FIELDS) assert.equal(inputTag(phoneHtml, name), '');
  assert.match(phoneHtml, /เปลี่ยนได้เฉพาะบนเครื่องคอมหลัก/);
  assert.match(phoneHtml, /data-coordinator-readonly>Claude</, 'remote coordinator is read-only and labelled');
  assert.doesNotMatch(phoneHtml, /<select name="coordinatorProvider">/, 'remote must not offer the coordinator select');
  assert.match(phoneHtml, /data-quota-policy-readonly/, 'remote quota card is read-only');
  assert.doesNotMatch(phoneHtml, /data-quota-policy-form/, 'remote must not offer the quota edit form');
  assert.match(phoneHtml, /data-revoke-device="dev-current"/);
  assert.doesNotMatch(phoneHtml, /data-revoke-device="dev-other"/);

  const pcHtml = renderSettingsTab(true);
  for (const name of SOURCE_PATH_FIELDS) {
    assert.ok(inputTag(pcHtml, name), `missing input for ${name}`);
    assert.doesNotMatch(inputTag(pcHtml, name), /readonly/, `${name} ต้องแก้ได้บนเครื่องคอมหลัก`);
  }
  assert.match(pcHtml, /data-revoke-device="dev-other"/);
});

test('P3-11 P2c: remote Settings shows a readable provider label, never a raw id', () => {
  const publicApp = settingsTabApp(false);
  publicApp.state.settings.coordinatorProvider = 'codex';
  // Even with no catalog row, the closed public vocabulary wins.
  publicApp.options = { optionsByProvider: {} };
  const publicHtml = renderSettingsPanel(publicApp);
  assert.match(publicHtml, /data-coordinator-readonly>OpenAI Codex</,
    'a public coordinator key is shown with its product name');
  assert.doesNotMatch(publicHtml, /data-coordinator-readonly>codex</,
    'the raw public key is never shown in the read-only row');

  const unknownApp = settingsTabApp(false);
  unknownApp.state.settings.coordinatorProvider = 'provider_d6385c74';
  unknownApp.options = { optionsByProvider: {} };
  const unknownHtml = renderSettingsPanel(unknownApp);
  assert.match(unknownHtml, /data-coordinator-readonly>Provider \(provider_d6385c74\)</,
    'an unknown provider keeps the opaque Provider (provider_<sha8>) label');
  assert.doesNotMatch(unknownHtml, /data-coordinator-readonly>provider_/,
    'the bare opaque id is not shown without its kind label');

  const localApp = settingsTabApp(true);
  localApp.options = { optionsByProvider: {} };
  assert.match(renderSettingsPanel(localApp), /<select name="coordinatorProvider">/,
    'the owner PC keeps the editable select');
});

test('P3-11 F6: the client public provider labels equal the server list', () => {
  const context: any = {};
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);
  const clientLabels = context.OrcaSettingsPanel.publicProviderLabels as Record<string, string>;
  assert.ok(clientLabels, 'the settings panel must expose its label map for the guard');
  const serverLabels = Object.fromEntries(PUBLIC_PROVIDER_LABELS);
  assert.deepEqual(
    Object.entries(clientLabels).sort(),
    Object.entries(serverLabels).sort(),
    'the read-only remote label vocabulary must not drift from PUBLIC_PROVIDER_LABELS',
  );
});

test('P3-11 T-Low-1: remote /api/state and backup export keep profile names opaque', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Marigold Plan', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const opaqueProfileName = `Profile (${opaqueDisplayId(profile.id, 'prof')})`;

  const stateResponse = await fetch(`${base}/api/state`, { headers: remoteHeaders });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const state = JSON.parse(stateText) as any;
  const remoteProfile = state.profiles.find((entry: any) => entry.id === profile.id);
  assert.equal(remoteProfile.name, opaqueProfileName,
    'a remote /api/state profile name is opaque');
  assert.equal(state.active.name, opaqueProfileName,
    'a remote /api/state active profile name is opaque');
  assert.equal(stateText.includes('Marigold Plan'), false,
    'the remote /api/state never relays the real profile name');

  const exportResponse = await fetch(`${base}/api/backup/export`, { headers: remoteHeaders });
  const exportText = await exportResponse.text();
  assert.equal(exportResponse.status, 200, exportText);
  const backup = JSON.parse(exportText) as any;
  // L-C: the export projects the profile UUID too, so find the profile by its
  // opaque label rather than by the raw store id.
  const exportedProfile = backup.profiles.find((entry: any) => entry.name === opaqueProfileName);
  assert.ok(exportedProfile, 'the exported profile is present under its opaque name');
  assert.equal(exportedProfile.name, opaqueProfileName,
    'a remote backup export profile name is opaque');
  assert.match(exportedProfile.id, /^prof_[a-f0-9]{8}$/,
    'a remote backup export profile id is opaque');
  assert.equal(backup.activeProfile.name, opaqueProfileName,
    'a remote backup export active profile name is opaque');
  assert.equal(backup.activeProfile.id, exportedProfile.id,
    'the exported active profile id matches the exported profile id');
  assert.equal(exportText.includes('Marigold Plan'), false,
    'the remote backup export never relays the real profile name');

  // The owner directly on the PC keeps the editable real names in /api/state.
  const localResponse = await fetch(`${base}/api/state`, { headers: { cookie: desktop } });
  const localText = await localResponse.text();
  assert.equal(localResponse.status, 200, localText);
  const localState = JSON.parse(localText) as any;
  assert.equal(localState.profiles.find((entry: any) => entry.id === profile.id).name, 'Marigold Plan',
    'the PC owner still sees the real profile name');
  assert.equal(localState.active.name, 'Marigold Plan');
});

test('P3-11 F2: a remote profile save that echoes the opaque label keeps the stored name', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Marigold Plan', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const opaqueProfileName = `Profile (${opaqueDisplayId(profile.id, 'prof')})`;

  const stateResponse = await fetch(`${base}/api/state`, { headers: remoteHeaders });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const remoteProfile = (JSON.parse(stateText) as any).profiles.find((entry: any) => entry.id === profile.id);
  assert.equal(remoteProfile.name, opaqueProfileName, 'a remote device only receives the opaque label');

  // A remote edit (here: a no-op blocked list change) posts `App.profile` back
  // unchanged. The opaque label must never become the stored name.
  const save = await post(base, '/api/profiles', await withRevision(store, remoteProfile), remoteHeaders);
  const saveText = await save.text();
  assert.equal(save.status, 200, saveText);
  assert.equal((JSON.parse(saveText) as any).profile.name, opaqueProfileName,
    'the remote save response stays opaque');

  const stored = (await store.listProfiles()).find((entry) => entry.id === profile.id)!;
  assert.equal(stored.name, 'Marigold Plan', 'the stored name is not replaced by the opaque label');
  const active = await store.activeProfile();
  assert.equal(active?.name, 'Marigold Plan', 'the active profile name is unchanged');
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.ok(fileNames.some((name) => name.startsWith('Marigold-Plan-')),
    `the profile file keeps its real-name slug: ${fileNames.join(', ')}`);
  assert.equal(fileNames.some((name) => name.startsWith('Profile-')), false,
    'no profile file is renamed after the opaque label');

  const ownerState = await (await fetch(`${base}/api/state`, { headers: { cookie: desktop } })).json() as any;
  assert.equal(ownerState.active.name, 'Marigold Plan', 'the PC owner still sees the real active name');
  assert.equal(ownerState.profiles.find((entry: any) => entry.id === profile.id).name, 'Marigold Plan',
    'the PC owner still sees the real profile name');
});

test('P3-12 L-1a: a remote profile create never persists the opaque label', async () => {
  const store = await tempStore();
  const existing = await saveProfileForFixture(store, defaultProfile('Saffron Harbor', {}));
  await store.setActive(existing);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  const createdResponse = await post(base, '/api/profiles/new', { name: 'New phone profile' }, remoteHeaders);
  const createdText = await createdResponse.text();
  assert.equal(createdResponse.status, 200, createdText);
  const created = (JSON.parse(createdText) as any).profile;
  assert.equal(created.name, 'New phone profile',
    'remote create echoes the client-chosen name instead of a projection');

  const saveResponse = await post(base, '/api/profiles', await withRevision(store, created), remoteHeaders);
  const saveText = await saveResponse.text();
  assert.equal(saveResponse.status, 200, saveText);

  const stored = (await store.listProfiles()).find((entry) => entry.id === created.id);
  assert.ok(stored, 'the created profile was saved');
  assert.equal(stored!.name, 'New phone profile', 'the client-chosen name is stored');
  assert.equal((await store.listProfiles()).some((entry) => /^Profile \(prof_/.test(entry.name)), false,
    'no profile is stored under the opaque label');
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(fileNames.some((name) => name.startsWith('Profile-')), false,
    `no profile file is named after the opaque label: ${fileNames.join(', ')}`);
});

test('P3-12 L-1b: a remote copy or rename cannot write an opaque label of another profile', async () => {
  const store = await tempStore();
  const harbor = await saveProfileForFixture(store, defaultProfile('Saffron Harbor', {}));
  const basil = await saveProfileForFixture(store, defaultProfile('Basil Lantern', {}));
  await store.setActive(harbor);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const foreignLabel = `Profile (${opaqueDisplayId(basil.id, 'prof')})`;

  // A brand-new (duplicate) profile carrying another profile's label has no real
  // name to keep, so the server must refuse the write instead of persisting it.
  const duplicate = defaultProfile('unused', {});
  duplicate.name = foreignLabel;
  const duplicateResponse = await post(base, '/api/profiles', await withRevision(store, duplicate), remoteHeaders);
  assert.equal(duplicateResponse.status, 400, await duplicateResponse.text());

  // A rename of an existing profile onto another profile's label keeps the
  // stored real name, so neither the file nor the active profile changes.
  const stateText = await (await fetch(`${base}/api/state`, { headers: remoteHeaders })).text();
  const remoteHarbor = (JSON.parse(stateText) as any).profiles.find((entry: any) => entry.id === harbor.id);
  remoteHarbor.name = foreignLabel;
  const renameResponse = await post(base, '/api/profiles', await withRevision(store, remoteHarbor), remoteHeaders);
  const renameText = await renameResponse.text();
  assert.equal(renameResponse.status, 200, renameText);

  const storedHarbor = (await store.listProfiles()).find((entry) => entry.id === harbor.id);
  assert.equal(storedHarbor?.name, 'Saffron Harbor', 'the stored real name wins over the foreign label');
  assert.equal((await store.activeProfile())?.name, 'Saffron Harbor', 'the active profile name is unchanged');
  assert.equal((await store.listProfiles()).some((entry) => /^Profile \(prof_/.test(entry.name)), false,
    'no profile is stored under an opaque label');
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(fileNames.some((name) => name.startsWith('Profile-')), false,
    `no profile file is named after an opaque label: ${fileNames.join(', ')}`);
});

test('P3-12 F1 L-2: a remote name conflict and a fresh name get the same success shape', async () => {
  const store = await tempStore();
  await saveProfileForFixture(store, defaultProfile('Saffron Harbor', {}));
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  const duplicate = defaultProfile('Saffron Harbor', {});
  const remoteResponse = await post(base, '/api/profiles', await withRevision(store, duplicate), remoteHeaders);
  const remoteText = await remoteResponse.text();
  assert.equal(remoteResponse.status, 200, remoteText);
  const duplicateBody = JSON.parse(remoteText) as any;
  assert.match(duplicateBody.profile.name, /^Profile \(prof_[a-f0-9]{8}\)$/,
    'the remote response keeps the profile name opaque');
  assert.equal(remoteText.includes('มีชื่อโปรไฟล์นี้แล้ว'), false,
    'the remote response never carries the specific duplicate message');
  assert.equal(Object.prototype.hasOwnProperty.call(duplicateBody, 'error'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(duplicateBody, 'code'), false);
  assert.equal((await store.listProfiles()).some((entry) => entry.name.startsWith('Saffron Harbor (')), true,
    'a remote conflict saves under a unique id-based suffixed name instead of failing');

  // Comparison: a name that does not exist saves directly, with the same
  // status and response shape. The body differs only by the profile the client
  // itself requested; nothing confirms whether a private name exists.
  const fresh = defaultProfile('Fresh Remote Name', {});
  const freshResponse = await post(base, '/api/profiles', await withRevision(store, fresh), remoteHeaders);
  const freshText = await freshResponse.text();
  assert.equal(freshResponse.status, remoteResponse.status, freshText);
  const freshBody = JSON.parse(freshText) as any;
  assert.deepEqual(Object.keys(duplicateBody).sort(), Object.keys(freshBody).sort());
  assert.deepEqual(Object.keys(duplicateBody.profile).sort(), Object.keys(freshBody.profile).sort());
  assert.equal(Object.prototype.hasOwnProperty.call(freshBody, 'error'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(freshBody, 'code'), false);
  assert.equal((await store.listProfiles()).some((entry) => entry.name.startsWith('Saffron Harbor (')), true);

  // The PC owner keeps the specific duplicate-name message.
  const pcResponse = await post(base, '/api/profiles', await withRevision(store, duplicate), { cookie: desktop });
  const pcText = await pcResponse.text();
  assert.equal(pcResponse.status, 400, pcText);
  assert.equal((JSON.parse(pcText) as any).error, 'มีชื่อโปรไฟล์นี้แล้ว',
    'the PC owner keeps the specific duplicate-name message');
});

test('P3-12 F3 L-2: every remote profile-save failure returns one identical generic response', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  // An unrelated save failure: the name is valid but the field type is not.
  const invalid = { ...defaultProfile('Invalid Profile', {}), name: 123 };
  const invalidResponse = await post(base, '/api/profiles', await withRevision(store, invalid), remoteHeaders);
  const invalidText = await invalidResponse.text();
  assert.equal(invalidResponse.status, 400, invalidText);
  const invalidBody = JSON.parse(invalidText) as any;
  assert.equal(invalidBody.code, 'PROFILE_SAVE_FAILED');
  assert.equal(invalidBody.error, 'บันทึกโปรไฟล์ไม่สำเร็จ กรุณาตรวจสอบข้อมูล');

  // Terminal collision path: force every store save to report a duplicate name.
  const originalSave = store.saveProfile;
  store.saveProfile = async () => { throw new Error('มีชื่อโปรไฟล์นี้แล้ว'); };
  let collisionText = '';
  try {
    const collisionResponse = await post(base, '/api/profiles', await withRevision(store, defaultProfile('Exhausted Conflict', {})), remoteHeaders);
    collisionText = await collisionResponse.text();
    assert.equal(collisionResponse.status, invalidResponse.status, collisionText);
  } finally {
    store.saveProfile = originalSave;
  }
  const collisionBody = JSON.parse(collisionText) as any;
  assert.equal(collisionBody.code, 'PROFILE_SAVE_FAILED');
  assert.deepEqual(collisionBody, invalidBody,
    'the collision/exhaustion response has the same status and parsed body as an unrelated save failure');
  assert.equal(collisionText.includes('มีชื่อโปรไฟล์นี้แล้ว'), false,
    'the terminal response never carries the specific duplicate message');
});

test('P3-12 L-3: a new profile cannot overwrite another profile with the same slug and id prefix', async () => {
  const store = await tempStore();
  const harbor = await saveProfileForFixture(store, defaultProfile('Saffron Harbor', {}));
  const collision = defaultProfile('Saffron.Harbor', {});
  collision.id = harbor.id.slice(0, 8) + collision.id.slice(8);
  const saved = await saveProfileForFixture(store, collision);

  const profiles = await store.listProfiles();
  const storedHarbor = profiles.find((entry) => entry.id === harbor.id);
  assert.ok(storedHarbor, 'the original profile file is not overwritten by the slug/id-prefix collision');
  assert.equal(storedHarbor!.name, 'Saffron Harbor', 'the original profile keeps its name');
  assert.ok(profiles.find((entry) => entry.id === saved.id), 'the colliding profile is saved under its own file');
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(fileNames.length, 2, `both profiles keep a file: ${fileNames.join(', ')}`);
  assert.equal(new Set(fileNames).size, fileNames.length, 'the two files are distinct');
});

test('P3-12 F1 L-3 concurrency: two simultaneous colliding saves keep both files', async () => {
  const store = await tempStore();
  const first = defaultProfile('Saffron Harbor', {});
  const second = defaultProfile('Saffron.Harbor', {});
  // Same slug and the same first 8 id characters: the pre-fix code can choose
  // the same absent filename for both and the later rename replaces the first.
  second.id = first.id.slice(0, 8) + second.id.slice(8);
  const [savedFirst, savedSecond] = await Promise.all([
    saveProfileForFixture(store, first),
    saveProfileForFixture(store, second),
  ]);

  const profiles = await store.listProfiles();
  const storedFirst = profiles.find((entry) => entry.id === savedFirst.id);
  const storedSecond = profiles.find((entry) => entry.id === savedSecond.id);
  assert.ok(storedFirst, 'the first concurrent profile file survives');
  assert.ok(storedSecond, 'the second concurrent profile file survives');
  assert.equal(storedFirst!.name, 'Saffron Harbor');
  assert.equal(storedSecond!.name, 'Saffron.Harbor');
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(fileNames.length, 2, `concurrent saves keep two files: ${fileNames.join(', ')}`);
  assert.equal(new Set(fileNames).size, fileNames.length, 'the concurrent files are distinct');
});

test('P3-12 F2 L-3: a backup import racing a save keeps both profile files', async () => {
  const store = await tempStore();
  for (let round = 0; round < 5; round += 1) {
    const imported = defaultProfile(`Import Harbor ${round}`, {});
    const saved = defaultProfile(`Import.Harbor ${round}`, {});
    // Same slug and id prefix: an import outside the save queue can choose the
    // same absent short filename as the concurrent save.
    saved.id = imported.id.slice(0, 8) + saved.id.slice(8);
    const [, savedProfile] = await Promise.all([
      store.importBackup({ profiles: [imported] }),
      saveProfileForFixture(store, saved),
    ]);
    const profiles = await store.listProfiles();
    assert.ok(profiles.find((entry) => entry.id === imported.id),
      `round ${round}: the imported profile file survives`);
    assert.ok(profiles.find((entry) => entry.id === savedProfile.id),
      `round ${round}: the concurrent saved profile file survives`);
  }
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(fileNames.length, 10, `import/save rounds keep ten files: ${fileNames.join(', ')}`);
  assert.equal(new Set(fileNames).size, fileNames.length, 'the import/save files are distinct');
});

test('P3-12 L-4: remote state and backup export redact profile names embedded in owner reasons', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Saffron Harbor', {}));
  await store.setActive(profile);
  const reason = 'pause while Saffron Harbor runs; ask saffron harbor and SAFFRON HARBOR';
  await store.saveSettings({
    globalBlocked: [{
      id: 'reason-profile',
      provider: '*',
      model: '*',
      effort: '*',
      reason,
    }],
  });
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const opaque = `Profile (${opaqueDisplayId(profile.id, 'prof')})`;
  const expectedReason = `pause while ${opaque} runs; ask ${opaque} and ${opaque}`;

  const stateResponse = await fetch(`${base}/api/state`, { headers: remoteHeaders });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const state = JSON.parse(stateText) as any;
  assert.equal(stateText.includes('Saffron Harbor'), false, 'remote state never relays a profile name inside a reason');
  assert.equal(stateText.includes('saffron harbor'), false, 'remote state redacts a lowercase case variant');
  assert.equal(stateText.includes('SAFFRON HARBOR'), false, 'remote state redacts an uppercase case variant');
  assert.equal(state.settings.globalBlocked[0].reason, expectedReason,
    'every case variant of the embedded profile name is replaced with its opaque label');

  const exportResponse = await fetch(`${base}/api/backup/export`, { headers: remoteHeaders });
  const exportText = await exportResponse.text();
  assert.equal(exportResponse.status, 200, exportText);
  const backup = JSON.parse(exportText) as any;
  assert.equal(exportText.includes('Saffron Harbor'), false, 'backup export never relays a profile name inside a reason');
  assert.equal(exportText.includes('saffron harbor'), false, 'backup export redacts a lowercase case variant');
  assert.equal(exportText.includes('SAFFRON HARBOR'), false, 'backup export redacts an uppercase case variant');
  assert.equal(backup.settings.globalBlocked[0].reason, expectedReason,
    'the backup export redacts every case variant too');
});

test('P3-12 L-5: backup export hides profile names from the PC owner too', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Marigold Plan', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'off' });
  const desktop = await setupPassword(base);
  const opaque = `Profile (${opaqueDisplayId(profile.id, 'prof')})`;

  const exportResponse = await fetch(`${base}/api/backup/export`, { headers: { cookie: desktop } });
  const exportText = await exportResponse.text();
  assert.equal(exportResponse.status, 200, exportText);
  const backup = JSON.parse(exportText) as any;
  const exportedProfile = backup.profiles.find((entry: any) => entry.name === opaque);
  assert.ok(exportedProfile, 'the PC-owner export carries the opaque profile label');
  assert.equal(exportedProfile.name, opaque,
    'the PC-owner export keeps the opaque profile label');
  assert.match(exportedProfile.id, /^prof_[a-f0-9]{8}$/,
    'the PC-owner export projects the profile UUID too');
  assert.equal(backup.activeProfile.name, opaque, 'the PC-owner export keeps the active profile label opaque');
  assert.match(backup.activeProfile.id, /^prof_[a-f0-9]{8}$/,
    'the PC-owner export projects the active profile UUID too');
  assert.equal(exportText.includes('Marigold Plan'), false, 'the PC-owner export never carries the real profile name');

  const stateText = await (await fetch(`${base}/api/state`, { headers: { cookie: desktop } })).text();
  const state = JSON.parse(stateText) as any;
  assert.equal(state.profiles.find((entry: any) => entry.id === profile.id).name, 'Marigold Plan',
    'the owner still sees the real profile name on /api/state');
  assert.equal(state.active.name, 'Marigold Plan');
});

test('P3-12 S-F1: a profile-stored bot binding survives save and shows the real name to the PC owner only', async () => {
  const store = await tempStore();
  const profile = defaultProfile('Binding profile', ['night owl']);
  // A profile key that equals the bot name but differs from departmentKey(name).
  (profile.departments['night owl'] as any).botName = 'Night Owl';
  const saved = await saveProfileForFixture(store, profile);

  const reloaded = (await store.listProfiles()).find((entry) => entry.id === saved.id);
  assert.equal((reloaded?.departments['night owl'] as any)?.botName, 'Night Owl',
    'save and migration keep the profile-stored bot binding');

  const baseRunner = createFakeRunner();
  const runner: CliRunner = async (file, args, options) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'bot-owl', name: 'Night Owl', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    return baseRunner(file, args, options);
  };
  const base = await start(store, { remote: 'tailscale-funnel', cliRunner: runner });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');

  const readBots = async (headers: Record<string, string>) => {
    const response = await fetch(`${base}/api/oabc/snapshot`, { headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return { text, snapshot: JSON.parse(text) as any };
  };

  const first = await readBots({ cookie: desktop });
  const owl = first.snapshot.bots.find((bot: any) => bot.name === 'Night Owl' || bot.name === 'Bot (bot_14c06c9a)');
  assert.equal(owl?.name, 'Night Owl', 'the PC owner sees the profile-bound real name');
  assert.equal(first.text.includes('bot-owl'), false, 'the raw bot id never appears on the PC snapshot');

  // Round 11 R1: the binding must still work after /api/state has learned the
  // whole identifier catalog (it must not collapse to the opaque label).
  const stateResponse = await fetch(`${base}/api/state`, { headers: { cookie: desktop } });
  assert.equal(stateResponse.status, 200, await stateResponse.text());
  const afterState = await readBots({ cookie: desktop });
  assert.ok(afterState.snapshot.bots.some((bot: any) => bot.name === 'Night Owl'),
    'the profile-bound real name survives /api/state');

  const remote = await fetch(`${base}/api/oabc/snapshot`, {
    headers: { ...proxyHeaders, authorization: `Bearer ${phone}` },
  });
  const remoteText = await remote.text();
  assert.equal(remote.status, 403, 'M-1: remote sessions cannot read the OABC live snapshot');
  assert.equal((JSON.parse(remoteText) as any).code, 'PC_ONLY_ACTION');
  assert.equal(remoteText.includes('Night Owl'), false, 'remote never shows the real bot name');
  assert.equal(remoteText.includes('bot-owl'), false, 'remote never shows the raw bot id');
});

test('P3-13 M-1: Unicode case folding and NFKC redact profile names and department keys in remote state and export', async () => {
  const store = await tempStore();
  const fixtures = [
    { name: 'ทีม Orchid', variant: 'ทีม ORCHID' },
    { name: 'Équipe Café', variant: 'ÉQUIPE CAFÉ' },
    { name: 'İstanbul Ekibi', variant: 'İSTANBUL EKİBİ' },
    { name: 'Ｆｕｌｌ Ｗｉｄｔｈ ＸＹＺ', variant: 'full width xyz' },
    { name: 'Team 🚀 Rocket', variant: 'TEAM 🚀 ROCKET' },
    { name: 'ΟΔΥΣΣΕΥΣ', variant: 'οδυσσευς' },
    { name: 'Straße', variant: 'STRASSE' },
    { name: 'GROẞE STRASSE', variant: 'grosse strasse' },
    { name: '𐐀eseret', variant: '𐐨ESERET' },
    { name: 'ᾼ', variant: 'ΑΙ' },
    { name: 'ŉ', variant: 'ʼN' },
    { name: 'ǰ', variant: 'J̌' },
  ];
  const savedProfiles: Array<{ id: string; name: string; variant: string }> = [];
  for (const fixture of fixtures) {
    const saved = await saveProfileForFixture(store, defaultProfile(fixture.name, {}));
    savedProfiles.push({ id: saved.id, name: saved.name, variant: fixture.variant });
  }
  // A non-ASCII department key is registered from the profile object itself.
  const deptKey = 'İş Birimi';
  const deptVariant = 'İŞ BİRİMİ';
  const withDepartment = await saveProfileForFixture(store, defaultProfile('แผนกทดสอบ', [deptKey]));
  await store.setActive(withDepartment);

  const reason = fixtures.map((fixture) => fixture.variant).join(' / ') + ' / ' + deptVariant;
  await store.saveSettings({
    globalBlocked: [{ id: 'unicode-reason', provider: '*', model: '*', effort: '*', reason }],
  });

  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  const expected = savedProfiles
    .map((profile) => `Profile (${opaqueDisplayId(profile.id, 'prof')})`)
    .concat(`dept_${crypto.createHash('sha256').update(deptKey).digest('hex').slice(0, 8)}`)
    .join(' / ');

  const stateResponse = await fetch(`${base}/api/state`, { headers: remoteHeaders });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const state = JSON.parse(stateText) as any;
  assert.equal(state.settings.globalBlocked[0].reason, expected,
    'every Unicode variant is replaced with its opaque label in remote state');
  for (const fixture of fixtures) {
    assert.equal(stateText.includes(fixture.variant), false,
      `remote state must redact the Unicode variant ${fixture.variant}`);
  }
  assert.equal(stateText.includes(deptVariant), false,
    'remote state must redact the Unicode department key variant');

  const exportResponse = await fetch(`${base}/api/backup/export`, { headers: remoteHeaders });
  const exportText = await exportResponse.text();
  assert.equal(exportResponse.status, 200, exportText);
  const backup = JSON.parse(exportText) as any;
  assert.equal(backup.settings.globalBlocked[0].reason, expected,
    'every Unicode variant is replaced with its opaque label in the backup export');
  for (const fixture of fixtures) {
    assert.equal(exportText.includes(fixture.variant), false,
      `backup export must redact the Unicode variant ${fixture.variant}`);
  }
  assert.equal(exportText.includes(deptVariant), false,
    'backup export must redact the Unicode department key variant');
});

test('P3-14 A2: foldIdentifierText applies NFKC compatibility normalization', () => {
  assert.equal(foldIdentifierText('Ｆｕｌｌ Ｗｉｄｔｈ ＸＹＺ'), foldIdentifierText('full width xyz'));
  assert.equal(foldIdentifierText('ŉ'), foldIdentifierText('ʼN'));
});

test('P3-13 FIX2 M-1: every Unicode full-case-fold entry matches its lowercase/expanded form', () => {
  const entries = fullCaseFoldEntries();
  assert.ok(entries.length > 100, `the full-fold table is populated (${entries.length})`);
  for (const [codePoint, folded] of entries) {
    const character = String.fromCodePoint(codePoint);
    assert.equal(foldIdentifierText(character), foldIdentifierText(folded),
      `U+${codePoint.toString(16)} matches its full fold`);
    assert.equal(foldIdentifierText(character.toUpperCase()), foldIdentifierText(folded),
      `U+${codePoint.toString(16)} uppercase matches its full fold`);
  }
});

test('P3-13 M-2: a save racing an activate keeps the active snapshot consistent with the stored profile', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('M2 race base', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  const originalSetActive = store.setActive.bind(store);
  for (let round = 0; round < 3; round += 1) {
    const staleName = `M2 round ${round} old`;
    const freshName = `M2 round ${round} new`;
    const storedBefore = (await store.listProfiles()).find((entry) => entry.id === profile.id)!;
    await saveProfileForFixture(store, { ...storedBefore, name: staleName });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    store.setActive = async (incoming, meta) => {
      if (incoming.name === staleName) {
        reached();
        await gate;
      }
      return originalSetActive(incoming, meta);
    };
    try {
      // The activation reads the old profile, then parks before writing active.
      // Both requests prove the same revision: activation only changes the active
      // snapshot, so the queued save can still commit against that same base.
      const baseRevision = await store.profileRevisionFor(profile.id);
      const baseActiveRevision = await store.activeRevision();
      const activate = post(base, '/api/active', {
        id: profile.id,
        expectedRevision: baseRevision,
        expectedActiveRevision: baseActiveRevision,
      }, { cookie });
      await reachedPromise;
      const save = post(base, '/api/profiles', { ...storedBefore, name: freshName, expectedRevision: baseRevision }, { cookie });
      // Before the fix the save completes while the activation is parked. With
      // the activation inside the same queue the save stays queued.
      await Promise.race([
        save.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);
      release();
      const [activateResponse, saveResponse] = await Promise.all([activate, save]);
      assert.equal(activateResponse.status, 200, await activateResponse.text());
      assert.equal(saveResponse.status, 200, await saveResponse.text());
    } finally {
      store.setActive = originalSetActive;
      release();
    }

    const stored = (await store.listProfiles()).find((entry) => entry.id === profile.id)!;
    const active = await store.activeProfile();
    assert.equal(stored.name, freshName, `round ${round}: the save is the durable profile`);
    assert.equal(active?.name, stored.name,
      `round ${round}: the active snapshot matches the stored profile`);
  }
});

test('P3-13 M-2: an active-refresh I/O failure rolls back the profile write', async () => {
  const store = await tempStore();
  const original = await saveProfileForFixture(store, defaultProfile('Rollback old', {}));
  await store.setActive(original);
  const originalSetActive = store.setActive.bind(store);
  store.setActive = async () => { throw new Error('injected active write failure'); };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...original, name: 'Rollback new' }),
      /injected active write failure/);
  } finally {
    store.setActive = originalSetActive;
  }

  const profiles = await store.listProfiles();
  assert.equal(profiles.length, 1, 'the failed save does not create a second file');
  assert.equal(profiles[0].name, 'Rollback old',
    'the failed save does not leave the newly written profile content behind');
  assert.equal((await store.activeProfile())?.name, 'Rollback old',
    'the active snapshot is unchanged');
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  const persisted = JSON.parse(await readFile(path.join(store.root, 'profiles', fileNames[0]), 'utf8')) as any;
  assert.equal(persisted.name, 'Rollback old', 'the profile file on disk is the previous version');
  assert.equal(fileNames.some((name) => name.endsWith('.tmp')), false, 'no temp file is left behind');
});

test('P3-13 FIX1 M-2: an import refreshes the final active profile inside the queue', async () => {
  const store = await tempStore();
  const original = await saveProfileForFixture(store, defaultProfile('Active old', {}));
  await store.setActive(original);

  // No explicit activeProfile in the payload: the refresh must run after the
  // profile write and use the imported content, not the stale pre-import file.
  await store.importBackup({ profiles: [{ ...original, name: 'Active imported' }] });
  const stored = (await store.listProfiles()).find((entry) => entry.id === original.id)!;
  assert.equal(stored.name, 'Active imported');
  assert.equal((await store.activeProfile())?.name, 'Active imported',
    'the active snapshot is refreshed from the imported profile content');

  // A concurrent save and import must settle with the active snapshot matching
  // the last durable profile, never a stale pre-queue snapshot.
  for (let round = 0; round < 3; round += 1) {
    const before = (await store.listProfiles()).find((entry) => entry.id === original.id)!;
    const imported = { ...before, name: `Import round ${round}` };
    const saved = { ...before, name: `Save round ${round}` };
    await Promise.all([
      store.importBackup({ profiles: [imported] }),
      saveProfileForFixture(store, saved),
    ]);
    const finalProfile = (await store.listProfiles()).find((entry) => entry.id === original.id)!;
    assert.equal((await store.activeProfile())?.name, finalProfile.name,
      `round ${round}: active matches the final stored profile`);
  }
});

test('P3-13 FIX2 M-2: a failed second active read cannot skip the active refresh', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Second read old', {}));
  await store.setActive(profile);
  const originalReadActiveRaw = (store as any).readActiveRaw;
  (store as any).readActiveRaw = async () => { throw new Error('injected second read failure'); };
  try {
    await saveProfileForFixture(store, { ...profile, name: 'Second read new' });
  } finally {
    (store as any).readActiveRaw = originalReadActiveRaw;
  }
  assert.equal((await store.activeProfile())?.name, 'Second read new',
    'the captured contained snapshot still drives the refresh');
});

test('P3-13 FIX2 M-2: a same-id rollback snapshot uses the contained reader', async () => {
  const store = await tempStore();
  const existing = await saveProfileForFixture(store, defaultProfile('Contained same id old', {}));
  const oldFile = (await fsp.readdir(path.join(store.root, 'profiles')))[0];
  const originalRead = pathContainment.readContainedFileBuffer;
  (pathContainment as any).readContainedFileBuffer = async (root: string, target: string) => {
    if (String(target).endsWith(oldFile)) throw new PathContainmentError();
    return (originalRead as any)(root, target);
  };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...existing, name: 'Contained same id new' }), PathContainmentError);
  } finally {
    (pathContainment as any).readContainedFileBuffer = originalRead;
  }
});

test('P3-13 FIX3 M-2: a sibling snapshot failure leaves bytes, inventory and active unchanged', async () => {
  const readInventory = async (store: Store) => {
    const dir = path.join(store.root, 'profiles');
    const names = (await fsp.readdir(dir)).sort();
    const bytes = new Map<string, string>();
    for (const name of names) bytes.set(name, await readFile(path.join(dir, name), 'utf8'));
    return { names, bytes, active: await readFile(path.join(store.root, 'active-profile.json'), 'utf8') };
  };

  for (const mode of ['rename', 'in-place'] as const) {
    const store = await tempStore();
    const original = await saveProfileForFixture(store, defaultProfile(`FIX3 ${mode} old`, {}));
    await store.setActive(original);
    let failPath = '';
    if (mode === 'rename') {
      failPath = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
    } else {
      // A duplicate same-id sibling file that the in-place save would clean up.
      const siblingName = `sibling-${original.id.slice(0, 8)}.json`;
      failPath = path.join(store.root, 'profiles', siblingName);
      await fsp.writeFile(failPath, JSON.stringify(original, null, 2));
    }
    const before = await readInventory(store);
    const originalRead = pathContainment.readContainedFileBuffer;
    (pathContainment as any).readContainedFileBuffer = async (root: string, target: string) => {
      if (String(target) === failPath) throw new PathContainmentError();
      return (originalRead as any)(root, target);
    };
    try {
      const updated = mode === 'rename'
        ? { ...original, name: `FIX3 ${mode} new` }
        : { ...original, blocked: [{ id: 'fix3-change', provider: '*', model: '*', effort: '*', reason: 'x' }] };
      await assert.rejects(saveProfileForFixture(store, updated), PathContainmentError);
    } finally {
      (pathContainment as any).readContainedFileBuffer = originalRead;
    }
    const after = await readInventory(store);
    assert.deepEqual(after.names, before.names, `${mode}: file inventory is unchanged`);
    for (const name of before.names) {
      assert.equal(after.bytes.get(name), before.bytes.get(name), `${mode}: ${name} bytes are unchanged`);
    }
    assert.equal(after.active, before.active, `${mode}: active snapshot is unchanged`);
  }
});

test('P3-13 FIX2 M-2: the rollback log carries no path, stack or real profile name', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Log secret profile', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'off' });
  const desktop = await setupPassword(base);
  const originalSetActive = store.setActive.bind(store);
  const originalAtomicWrite = (store as any).atomicWriteBytes.bind(store);
  const logged: string[] = [];
  const originalError = console.error;
  const activeFile = path.join(store.root, 'active-profile.json');
  store.setActive = async () => {
    // Make the active entry genuinely differ from its captured before-image so
    // the rollback must attempt a real restore (an intact entry is left alone).
    const raw = JSON.parse(await readFile(activeFile, 'utf8'));
    await writeFile(activeFile, JSON.stringify({ ...raw, savedAt: '2000-01-01T00:00:00.000Z' }, null, 2));
    const error: any = new Error('failed at C:\\private\\data\\profile.json');
    error.code = 'EACCES';
    throw error;
  };
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file).endsWith('active-profile.json')) {
      const error: any = new Error('restore failed at C:\\private\\data\\active-profile.json');
      error.code = 'EBUSY';
      throw error;
    }
    return originalAtomicWrite(file, data);
  };
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const response = await post(base, '/api/profiles', await withRevision(store, { ...profile, name: 'Log secret new' }), { cookie: desktop });
    assert.equal(response.status, 400, await response.text());
  } finally {
    console.error = originalError;
    store.setActive = originalSetActive;
    (store as any).atomicWriteBytes = originalAtomicWrite;
  }
  const line = logged.join('\n');
  assert.match(line, /profile_save_rollback_failed/);
  assert.match(line, /prof_[a-f0-9]{8}/);
  assert.match(line, /EACCES/);
  assert.equal(line.includes('C:\\private'), false, 'the log never includes a path');
  assert.equal(line.includes('Log secret profile'), false, 'the log never includes the real profile name');
  assert.equal(/\\n\\s*at /.test(line), false, 'the log never includes a stack frame');
});

test('P3-13 FIX1 M-2: a failed rollback step is reported and other steps still run', async () => {
  const store = await tempStore();
  const original = await saveProfileForFixture(store, defaultProfile('Rollback truthful old', {}));
  await store.setActive(original);

  const originalSetActive = store.setActive.bind(store);
  const originalAtomicWrite = (store as any).atomicWriteBytes.bind(store);
  let failedTargetRestore = false;
  let activeRestoreAttempted = false;
  const activeFile = path.join(store.root, 'active-profile.json');
  store.setActive = async () => {
    // Change the active entry before failing so rollback attempts a real
    // restore; an entry still equal to its before-image is intentionally skipped.
    const raw = JSON.parse(await readFile(activeFile, 'utf8'));
    await writeFile(activeFile, JSON.stringify({ ...raw, savedAt: '2000-01-01T00:00:00.000Z' }, null, 2));
    throw new Error('injected active refresh failure');
  };
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file).includes(`${path.sep}profiles${path.sep}`)
      && !String(file).endsWith('.rollback-recovery')
      && String(data).includes('Rollback truthful old')
      && !String(data).includes('rollback-new-rule')) {
      failedTargetRestore = true;
      throw new Error('injected rollback failure');
    }
    if (String(file).endsWith('active-profile.json') && String(data).includes('Rollback truthful old')) {
      activeRestoreAttempted = true;
      return originalAtomicWrite(file, data);
    }
    return originalAtomicWrite(file, data);
  };
  const updated = {
    ...original,
    blocked: [{ id: 'rollback-new-rule', provider: '*', model: '*', effort: '*', reason: 'new' }],
  };
  try {
    await assert.rejects(saveProfileForFixture(store, updated),
      (error: unknown) => error instanceof ProfileRollbackError);
  } finally {
    store.setActive = originalSetActive;
    (store as any).atomicWriteBytes = originalAtomicWrite;
  }

  assert.equal(failedTargetRestore, true, 'the target restore was attempted and failed');
  assert.equal(activeRestoreAttempted, true,
    'the active restore still ran after the target restore failed');
  const stored = (await store.listProfiles()).find((entry) => entry.id === original.id);
  assert.ok(stored, 'profile missing after the partial rollback');
  assert.equal(stored!.blocked[0]?.id, 'rollback-new-rule',
    'the failed target restore leaves the new file in place, so the caller is told the rollback was partial');
});

test('P3-14 R14-M1 FIX4: a later Save cannot replace an unresolved rollback recovery', async () => {
  const rollbackLogs: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { rollbackLogs.push(args.map(String).join(' ')); };
  try {
    for (const actor of ['PC', 'paired'] as const) {
      const store = await tempStore();
      const profile = await saveProfileForFixture(store, defaultProfile('Rollback route old', {}));
      await store.setActive(profile);
      const base = await start(store, { remote: 'tailscale-funnel' });
      const desktop = await setupPassword(base);
      const phone = await pairPhone(base, desktop, 'Remote phone');
      const headers: Record<string, string> = actor === 'PC'
        ? { cookie: desktop }
        : { ...proxyHeaders, authorization: `Bearer ${phone}` };
      const activeFile = path.join(store.root, 'active-profile.json');
      const recoveryFile = `${activeFile}.rollback-recovery`;
      const profilesDir = path.join(store.root, 'profiles');
      const profileFile = path.join(profilesDir, (await fsp.readdir(profilesDir))[0]);
      const originalActive = await readFile(activeFile);
      const originalProfileBytes = await readFile(profileFile);

      const originalSetActive = store.setActive.bind(store);
      const originalAtomicWriteRaw = (store as any).atomicWriteBytes;
      const originalAtomicWrite = originalAtomicWriteRaw.bind(store);
      let setActiveCalls = 0;
      let activeRestoreAttempts = 0;
      const breakSave = () => {
        store.setActive = async () => {
          setActiveCalls += 1;
          const raw = JSON.parse(await readFile(activeFile, 'utf8'));
          await writeFile(activeFile, JSON.stringify({
            ...raw,
            savedAt: `2000-01-0${setActiveCalls}T00:00:00.000Z`,
          }, null, 2));
          throw new Error('injected active refresh failure');
        };
        (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
          if (String(file).endsWith('active-profile.json') && String(data).includes('Rollback route old')) {
            activeRestoreAttempts += 1;
            throw new Error('injected rollback failure');
          }
          return originalAtomicWrite(file, data);
        };
      };
      const restoreSave = () => {
        store.setActive = originalSetActive;
        (store as any).atomicWriteBytes = originalAtomicWriteRaw;
      };
      const send = async () => {
        const response = await post(base, '/api/profiles', await withRevision(store, { ...profile, name: 'Rollback route new' }), headers);
        const text = await response.text();
        return { response, text, body: JSON.parse(text) as any };
      };
      const expectedCode = actor === 'PC' ? 'PROFILE_ROLLBACK_FAILED' : 'PROFILE_SAVE_FAILED';

      try {
        breakSave();
        try {
          const first = await send();
          assert.equal(first.response.status, 400, `${actor}: ${first.text}`);
          assert.equal(first.body.code, expectedCode, `${actor}: first partial rollback keeps its distinct outcome`);
        } finally {
          restoreSave();
        }
        assert.equal(setActiveCalls, 1, `${actor}: the first Save reached the active refresh`);
        assert.equal(activeRestoreAttempts, 1, `${actor}: the first Save reached and failed the active restore`);
        const activeAfterFirst = await readFile(activeFile);
        assert.notEqual(Buffer.compare(activeAfterFirst, originalActive), 0,
          `${actor}: the first failed Save changed the live active bytes`);
        assert.equal(Buffer.compare(await readFile(recoveryFile), originalActive), 0,
          `${actor}: the exact original active before-image is pending`);
        const inventoryAfterFirst = await captureStoreBytes(store);

        // FIX4 medium finding: the second Save would capture the changed live
        // active bytes as a distinct before-image and overwrite the pending
        // recovery. It must instead be refused before any forward publication,
        // leaving the first snapshot and every live byte untouched.
        breakSave();
        try {
          const second = await send();
          assert.equal(second.response.status, 400, `${actor}: ${second.text}`);
          assert.equal(second.body.code, expectedCode,
            `${actor}: the pending recovery keeps the bounded, truthful outcome`);
          assert.equal(second.text.includes(store.root), false, `${actor}: the refusal leaks no path`);
        } finally {
          restoreSave();
        }
        assert.equal(setActiveCalls, 1, `${actor}: the retry was refused before the active refresh`);
        assert.equal(activeRestoreAttempts, 1, `${actor}: the retry never ran a second rollback`);
        assert.equal(Buffer.compare(await readFile(recoveryFile), originalActive), 0,
          `${actor}: the pending exact before-image survives the retry`);
        assert.equal(Buffer.compare(await readFile(activeFile), activeAfterFirst), 0,
          `${actor}: the live active bytes survive the retry`);
        assert.equal(Buffer.compare(await readFile(profileFile), originalProfileBytes), 0,
          `${actor}: the saved target bytes survive the retry`);
        assertSameStoreBytes(inventoryAfterFirst, await captureStoreBytes(store), `${actor}: refused retry`);

        const directError = await saveProfileForFixture(store, { ...profile, name: 'Rollback route direct' })
          .then(() => null, (error: unknown) => error);
        assert.ok(directError instanceof ProfileRollbackError, `${actor}: the pending recovery is reported truthfully`);
        assert.equal((directError as Error).message, 'PROFILE_ROLLBACK_RECOVERY_PENDING',
          `${actor}: the pending recovery diagnostic is fixed and bounded`);
        assert.equal((directError as Error).message.includes(store.root), false, `${actor}: the diagnostic carries no path`);

        const rootEntries = await fsp.readdir(store.root);
        const profileEntries = await fsp.readdir(profilesDir);
        assert.equal([...rootEntries, ...profileEntries].some((name) => name.endsWith('.tmp')), false,
          `${actor}: no retry left a temp file`);
        const readable = await store.activeProfile();
        assert.equal(readable?.id, profile.id, `${actor}: the active revision id stays readable`);
        assert.equal(readable?.name, profile.name, `${actor}: the active revision name stays readable`);

        const actorLogs = rollbackLogs.filter((line) => line.includes('profile_save_rollback_failed'));
        assert.equal(actorLogs.length, 2, `${actor}: the failed attempt and the refusal are both reported`);
        assert.match(actorLogs[0], /profile_save_rollback_failed .* UNKNOWN/, `${actor}: the injected rollback failure is reported`);
        assert.match(actorLogs[1], /profile_save_rollback_failed .* ROLLBACK_PENDING/, `${actor}: the refusal has a bounded fixed code`);
        rollbackLogs.length = 0;

        const afterRefusal = await captureStoreBytes(store);
        assert.equal(Buffer.compare(await readFile(recoveryFile), originalActive), 0,
          `${actor}: the direct refusal also preserves the pending snapshot`);
        assertSameStoreBytes(inventoryAfterFirst, afterRefusal, `${actor}: direct refusal`);
      } finally {
        restoreSave();
      }
    }
  } finally {
    console.error = originalError;
  }
});

test('P3-14 R14-M1 FIX4: a pending recovery on a same-ID sibling blocks the Save', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Sibling recovery old', {}));
  const profilesDir = path.join(store.root, 'profiles');
  const siblingFile = path.join(profilesDir, `Sibling-recovery-extra-${profile.id.slice(0, 8)}.json`);
  await writeFile(siblingFile, JSON.stringify({ ...profile, name: 'Sibling recovery extra' }, null, 2));
  const recoveryFile = `${siblingFile}.rollback-recovery`;
  const pendingBytes = Buffer.from('pending exact sibling before-image', 'utf8');
  await writeFile(recoveryFile, pendingBytes);
  const before = await captureStoreBytes(store);

  const error = await saveProfileForFixture(store, { ...profile, name: 'Sibling recovery new' })
    .then(() => null, (caught: unknown) => caught);
  assert.ok(error instanceof ProfileRollbackError, 'the sibling pending recovery is reported truthfully');
  assert.equal((error as Error).message, 'PROFILE_ROLLBACK_RECOVERY_PENDING', 'the diagnostic is fixed');
  assert.equal(Buffer.compare(await readFile(recoveryFile), pendingBytes), 0,
    'the pending sibling recovery keeps its exact bytes');
  assertSameStoreBytes(before, await captureStoreBytes(store), 'sibling recovery refusal');
});

test('P3-14 R14-M1 FIX5: exact target and active recovery copies exist before the first forward write', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Pre staged save', {}));
  await store.setActive(profile);
  const profilesDir = path.join(store.root, 'profiles');
  const targetFile = path.join(
    profilesDir,
    `${'Pre staged save'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${profile.id.slice(0, 8)}.json`,
  );
  const activeFile = path.join(store.root, 'active-profile.json');
  const targetRecovery = `${targetFile}.rollback-recovery`;
  const activeRecovery = `${activeFile}.rollback-recovery`;
  const targetBefore = await readFile(targetFile);
  const activeBefore = await readFile(activeFile);
  const originalRename = fsp.rename;
  let observed: { target: Buffer; active: Buffer; root: string[]; profiles: string[] } | null = null;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (observed === null && String(to) === targetFile) {
      observed = {
        target: await readFile(targetRecovery),
        active: await readFile(activeRecovery),
        root: (await fsp.readdir(store.root)).sort(),
        profiles: (await fsp.readdir(profilesDir)).sort(),
      };
    }
    return (originalRename as any)(from, to);
  };
  try {
    await saveProfileForFixture(store, {
      ...profile,
      blocked: [{ id: 'pre-stage-rule', provider: '*', model: '*', effort: '*', reason: 'staged' }],
    });
  } finally {
    (fsp as any).rename = originalRename;
  }
  assert.ok(observed !== null, 'the forward target publication was observed');
  const proof = observed as { target: Buffer; active: Buffer; root: string[]; profiles: string[] };
  assert.equal(Buffer.compare(proof.target, targetBefore), 0,
    'the exact target before-image is already readable before the forward write');
  assert.equal(Buffer.compare(proof.active, activeBefore), 0,
    'the exact active before-image is already readable before the forward write');
  assert.equal(proof.profiles.includes(path.basename(targetRecovery)), true,
    'the target sidecar uses the exact original path spelling');
  assert.equal(proof.root.includes(path.basename(activeRecovery)), true,
    'the active sidecar uses the exact original path spelling');

  const rootAfter = (await fsp.readdir(store.root)).sort();
  const profilesAfter = (await fsp.readdir(profilesDir)).sort();
  assert.deepEqual(profilesAfter, [path.basename(targetFile)], 'unfiltered profiles inventory after success');
  assert.deepEqual(rootAfter, ['active-profile.json', 'profiles'].sort(),
    'unfiltered root inventory after success (no key or selection file)');
  assert.equal([...rootAfter, ...profilesAfter].some((name) => name.endsWith('.tmp')), false,
    'a successful staged save leaves no temp file');
  const stored = (await store.listProfiles()).find((entry) => entry.id === profile.id)!;
  assert.equal(stored.blocked[0]?.id, 'pre-stage-rule', 'the forward save is applied');
});

test('P3-14 R14-M1 FIX5: a failed recovery stage aborts before mutation and a clean retry proceeds', async () => {
  for (const entry of ['target', 'active'] as const) {
    for (const phase of ['write', 'publish'] as const) {
      const where = `${entry}/${phase}`;
      const store = await tempStore();
      const profile = await saveProfileForFixture(store, defaultProfile(`Stage fail ${entry} ${phase}`, {}));
      await store.setActive(profile);
      const profilesDir = path.join(store.root, 'profiles');
      const targetFile = path.join(
        profilesDir,
        `${`Stage fail ${entry} ${phase}`.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${profile.id.slice(0, 8)}.json`,
      );
      const activeFile = path.join(store.root, 'active-profile.json');
      const failedRecovery = `${entry === 'target' ? targetFile : activeFile}.rollback-recovery`;
      const before = await captureStoreBytes(store);
      const originalRename = fsp.rename;
      const originalAtomicWriteRaw = (store as any).atomicWriteBytes;
      const originalAtomicWrite = originalAtomicWriteRaw.bind(store);
      if (phase === 'write') {
        (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
          if (String(file) === failedRecovery) {
            throw Object.assign(new Error(`injected ${where} stage write failure`), { code: 'EIO' });
          }
          return originalAtomicWrite(file, data);
        };
      } else {
        (fsp as any).rename = async (from: unknown, to: unknown) => {
          if (String(to) === failedRecovery) {
            throw Object.assign(new Error(`injected ${where} stage publish failure`), { code: 'EIO' });
          }
          return (originalRename as any)(from, to);
        };
      }
      const updated = {
        ...profile,
        blocked: [{ id: 'stage-abort-rule', provider: '*', model: '*', effort: '*', reason: 'staged' }],
      };
      let caught: unknown;
      try {
        await saveProfileForFixture(store, updated);
      } catch (error) {
        caught = error;
      } finally {
        (fsp as any).rename = originalRename;
        (store as any).atomicWriteBytes = originalAtomicWriteRaw;
      }
      assert.ok(caught instanceof ProfileRollbackError, `${where}: the stage failure is reported truthfully`);
      assert.equal((caught as Error).message, 'PROFILE_ROLLBACK_FAILED', `${where}: the report is fixed`);
      assert.equal((caught as Error).message.includes(store.root), false, `${where}: no path is exposed`);
      assertSameStoreBytes(before, await captureStoreBytes(store), `${where}: originals stay intact`);
      const stored = (await store.listProfiles()).find((item) => item.id === profile.id)!;
      assert.equal(stored.blocked[0]?.id, undefined, `${where}: the forward save never ran`);

      const retried = await saveProfileForFixture(store, updated);
      assert.equal(retried.id, profile.id, `${where}: a clean retry proceeds`);
      const afterRetry = await captureStoreBytes(store);
      assert.equal([...afterRetry.keys()].some((name) => name.endsWith('.rollback-recovery')), false,
        `${where}: the retry removes its staged copies`);
      assert.equal([...afterRetry.keys()].some((name) => name.endsWith('.tmp')), false,
        `${where}: the retry leaves no temp file`);
      const finalStored = (await store.listProfiles()).find((item) => item.id === profile.id)!;
      assert.equal(finalStored.blocked[0]?.id, 'stage-abort-rule', `${where}: the retry is applied`);
    }
  }
});

test('P3-14 R14-M1 FIX5: a stage-abort cleanup failure keeps the exact copy and blocks the retry', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Stage cleanup fail', {}));
  await store.setActive(profile);
  const profilesDir = path.join(store.root, 'profiles');
  const targetFile = path.join(
    profilesDir,
    `${'Stage cleanup fail'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${profile.id.slice(0, 8)}.json`,
  );
  const activeFile = path.join(store.root, 'active-profile.json');
  const targetRecovery = `${targetFile}.rollback-recovery`;
  const activeRecovery = `${activeFile}.rollback-recovery`;
  const targetBefore = await readFile(targetFile);
  const originalAtomicWriteRaw = (store as any).atomicWriteBytes;
  const originalAtomicWrite = originalAtomicWriteRaw.bind(store);
  const originalRm = fsp.rm;
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file) === activeRecovery) throw new Error('injected active stage failure');
    return originalAtomicWrite(file, data);
  };
  (fsp as any).rm = async (target: unknown, options?: unknown) => {
    if (String(target) === targetRecovery) {
      throw Object.assign(new Error('injected recovery cleanup failure'), { code: 'EACCES' });
    }
    return (originalRm as any)(target, options);
  };
  let caught: unknown;
  try {
    await saveProfileForFixture(store, {
      ...profile,
      blocked: [{ id: 'cleanup-abort-rule', provider: '*', model: '*', effort: '*', reason: 'staged' }],
    });
  } catch (error) {
    caught = error;
  } finally {
    (fsp as any).rm = originalRm;
    (store as any).atomicWriteBytes = originalAtomicWriteRaw;
  }
  assert.ok(caught instanceof ProfileRollbackError, 'the stage abort is reported truthfully');
  assert.equal((caught as Error).message, 'PROFILE_ROLLBACK_FAILED', 'the abort report is fixed');
  assert.equal(Buffer.compare(await readFile(targetRecovery), targetBefore), 0,
    'the exact target before-image remains readable after the failed cleanup');
  assert.equal(Buffer.compare(await readFile(targetFile), targetBefore), 0,
    'the original target entry was never mutated');
  const afterAbort = await captureStoreBytes(store);
  assert.equal([...afterAbort.keys()].some((name) => name.endsWith('.tmp')), false,
    'the aborted stage leaves no temp file');

  const retryError = await saveProfileForFixture(store, {
    ...profile,
    blocked: [{ id: 'cleanup-abort-rule', provider: '*', model: '*', effort: '*', reason: 'retry' }],
  }).then(() => null, (error: unknown) => error);
  assert.ok(retryError instanceof ProfileRollbackError, 'the retry is refused truthfully');
  assert.equal((retryError as Error).message, 'PROFILE_ROLLBACK_RECOVERY_PENDING',
    'the pending recovery uses the fixed diagnostic');
  assertSameStoreBytes(afterAbort, await captureStoreBytes(store), 'blocked retry');
});

test('P3-14 R14-M1 FIX5: an ambiguous sidecar publication is cleaned and a retry proceeds', async () => {
  for (const entry of ['target', 'active'] as const) {
    const store = await tempStore();
    const profile = await saveProfileForFixture(store, defaultProfile(`Ambiguous stage ${entry}`, {}));
    await store.setActive(profile);
    const profilesDir = path.join(store.root, 'profiles');
    const targetFile = path.join(
      profilesDir,
      `${`Ambiguous stage ${entry}`.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${profile.id.slice(0, 8)}.json`,
    );
    const activeFile = path.join(store.root, 'active-profile.json');
    const recoveryFile = `${entry === 'target' ? targetFile : activeFile}.rollback-recovery`;
    const before = await captureStoreBytes(store);
    const targetBefore = await readFile(targetFile);
    const activeBefore = await readFile(activeFile);
    const rootBefore = (await fsp.readdir(store.root)).sort();
    const profilesBefore = (await fsp.readdir(profilesDir)).sort();
    const originalRename = fsp.rename;
    let published = 0;
    (fsp as any).rename = async (from: unknown, to: unknown) => {
      if (String(to) === recoveryFile) {
        // The real publication takes effect; only the reported result fails.
        await (originalRename as any)(from, to);
        published += 1;
        throw Object.assign(new Error(`injected ${entry} ambiguous publication`), { code: 'EIO' });
      }
      return (originalRename as any)(from, to);
    };
    const updated = {
      ...profile,
      blocked: [{ id: 'ambiguous-stage-rule', provider: '*', model: '*', effort: '*', reason: 'staged' }],
    };
    let caught: unknown;
    try {
      await saveProfileForFixture(store, updated);
    } catch (error) {
      caught = error;
    } finally {
      (fsp as any).rename = originalRename;
    }
    assert.equal(published, 1, `${entry}: the sidecar rename really ran before it reported EIO`);
    assert.ok(caught instanceof ProfileRollbackError, `${entry}: the ambiguous publication is reported truthfully`);
    assert.equal((caught as Error).message, 'PROFILE_ROLLBACK_FAILED', `${entry}: the abort report is fixed`);
    assert.equal(Buffer.compare(await readFile(targetFile), targetBefore), 0,
      `${entry}: the target entry keeps its exact live bytes`);
    assert.equal(Buffer.compare(await readFile(activeFile), activeBefore), 0,
      `${entry}: the active entry keeps its exact live bytes`);
    assert.deepEqual((await fsp.readdir(profilesDir)).sort(), profilesBefore,
      `${entry}: the profiles inventory and spellings are unchanged`);
    assert.deepEqual((await fsp.readdir(store.root)).sort(), rootBefore,
      `${entry}: the store-root inventory and spellings are unchanged`);
    assertSameStoreBytes(before, await captureStoreBytes(store), `${entry}: ambiguous publish abort`);
    assert.equal([...before.keys()].some((name) => name.endsWith('.tmp')), false,
      `${entry}: the abort leaves no temp file`);
    assert.equal([...before.keys()].some((name) => name.endsWith('.rollback-recovery')), false,
      `${entry}: no sidecar stays pending after the exact published copy is removed`);

    const retried = await saveProfileForFixture(store, updated);
    assert.equal(retried.id, profile.id, `${entry}: a clean retry proceeds`);
    const afterRetry = await captureStoreBytes(store);
    assert.equal([...afterRetry.keys()].some((name) => name.endsWith('.rollback-recovery')), false,
      `${entry}: the retry removes its staged copies`);
    assert.equal([...afterRetry.keys()].some((name) => name.endsWith('.tmp')), false,
      `${entry}: the retry leaves no temp file`);
    const finalStored = (await store.listProfiles()).find((item) => item.id === profile.id)!;
    assert.equal(finalStored.blocked[0]?.id, 'ambiguous-stage-rule', `${entry}: the retry is applied`);
  }
});

test('P3-14 R14-M1 FIX5: an ambiguous sidecar publication whose cleanup fails stays pending', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Ambiguous cleanup fail', {}));
  await store.setActive(profile);
  const profilesDir = path.join(store.root, 'profiles');
  const targetFile = path.join(
    profilesDir,
    `${'Ambiguous cleanup fail'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${profile.id.slice(0, 8)}.json`,
  );
  const activeFile = path.join(store.root, 'active-profile.json');
  const targetRecovery = `${targetFile}.rollback-recovery`;
  const targetBefore = await readFile(targetFile);
  const activeBefore = await readFile(activeFile);
  const rootBefore = (await fsp.readdir(store.root)).sort();
  const profilesBefore = (await fsp.readdir(profilesDir)).sort();
  const originalRename = fsp.rename;
  const originalRm = fsp.rm;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (String(to) === targetRecovery) {
      await (originalRename as any)(from, to);
      throw Object.assign(new Error('injected ambiguous target publication'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  (fsp as any).rm = async (target: unknown, options?: unknown) => {
    if (String(target) === targetRecovery) {
      throw Object.assign(new Error('injected recovery cleanup failure'), { code: 'EACCES' });
    }
    return (originalRm as any)(target, options);
  };
  const updated = {
    ...profile,
    blocked: [{ id: 'ambiguous-cleanup-rule', provider: '*', model: '*', effort: '*', reason: 'staged' }],
  };
  let caught: unknown;
  try {
    await saveProfileForFixture(store, updated);
  } catch (error) {
    caught = error;
  } finally {
    (fsp as any).rename = originalRename;
    (fsp as any).rm = originalRm;
  }
  assert.ok(caught instanceof ProfileRollbackError, 'the stage abort is reported truthfully');
  assert.equal((caught as Error).message, 'PROFILE_ROLLBACK_FAILED', 'the abort report is fixed');
  assert.equal(Buffer.compare(await readFile(targetRecovery), targetBefore), 0,
    'the exact published sidecar remains readable after the failed cleanup');
  assert.equal(Buffer.compare(await readFile(targetFile), targetBefore), 0,
    'the target entry was never mutated');
  assert.equal(Buffer.compare(await readFile(activeFile), activeBefore), 0,
    'the active entry was never mutated');
  assert.deepEqual((await fsp.readdir(store.root)).sort(), rootBefore,
    'the store-root inventory and spellings are unchanged');
  assert.deepEqual((await fsp.readdir(profilesDir)).sort(),
    [...profilesBefore, path.basename(targetRecovery)].sort(),
    'only the exact sidecar is added to the profiles inventory');
  const afterAbort = await captureStoreBytes(store);
  assert.equal([...afterAbort.keys()].some((name) => name.endsWith('.tmp')), false,
    'the aborted ambiguous publication leaves no temp file');

  const retryError = await saveProfileForFixture(store, {
    ...profile,
    blocked: [{ id: 'ambiguous-cleanup-rule', provider: '*', model: '*', effort: '*', reason: 'retry' }],
  }).then(() => null, (error: unknown) => error);
  assert.ok(retryError instanceof ProfileRollbackError, 'the retry is refused truthfully');
  assert.equal((retryError as Error).message, 'PROFILE_ROLLBACK_RECOVERY_PENDING',
    'the pending recovery uses the fixed diagnostic');
  assert.equal(Buffer.compare(await readFile(targetRecovery), targetBefore), 0,
    'the refused retry preserves the exact sidecar');
  assertSameStoreBytes(afterAbort, await captureStoreBytes(store), 'blocked retry');

  await (originalRm as any)(targetRecovery, { force: true });
  const resolved = await saveProfileForFixture(store, updated);
  assert.equal(resolved.id, profile.id, 'manual resolution lets the Save proceed');
  const afterResolve = await captureStoreBytes(store);
  assert.equal([...afterResolve.keys()].some((name) => name.endsWith('.rollback-recovery')), false,
    'the resolved save leaves no sidecar');
  const stored = (await store.listProfiles()).find((item) => item.id === profile.id)!;
  assert.equal(stored.blocked[0]?.id, 'ambiguous-cleanup-rule', 'the resolved save is applied');
});

test('P3-13 FIX1 M-2: a containment failure while snapshotting fails the save closed', async () => {
  const store = await tempStore();
  const originalRead = pathContainment.readContainedFileBuffer;
  (pathContainment as any).readContainedFileBuffer = async () => { throw new PathContainmentError(); };
  try {
    await assert.rejects(saveProfileForFixture(store, defaultProfile('Contained snapshot', {})), PathContainmentError);
  } finally {
    (pathContainment as any).readContainedFileBuffer = originalRead;
  }
  assert.equal((await store.listProfiles()).length, 0, 'nothing is written when snapshots cannot be contained');
});

test('P3-13 L-A: import trims a projected name before the opaque check', async () => {
  const store = await tempStore();
  const profile = defaultProfile('Trim guard', {});
  profile.name = `   Profile (${opaqueDisplayId(profile.id, 'prof')})   `;
  await assert.rejects(store.importBackup({ profiles: [profile] }), /ป้ายกำกับภายใน/);
  assert.equal((await store.listProfiles()).length, 0, 'the padded projected name is rejected');
});

test('P3-13 L-A: a same-id cleanup failure is reported instead of counting the import clean', async () => {
  const store = await tempStore();
  const existing = await saveProfileForFixture(store, defaultProfile('Cleanup existing', {}));
  const oldFile = (await fsp.readdir(path.join(store.root, 'profiles')))[0];
  const originalRm = fsp.rm;
  (fsp as any).rm = async (target: unknown, options?: unknown) => {
    if (String(target).endsWith(oldFile)) throw new Error('injected unlink failure');
    return (originalRm as any)(target, options);
  };
  try {
    await assert.rejects(
      store.importBackup({ profiles: [{ ...existing, name: 'Cleanup imported' }] }),
      /ลบไฟล์โปรไฟล์เดิม/,
    );
  } finally {
    (fsp as any).rm = originalRm;
  }
});

test('P3-13 L-A: import rejects opaque profile names', async () => {
  const store = await tempStore();
  const profile = defaultProfile('Imported source', {});
  profile.name = `Profile (${opaqueDisplayId(profile.id, 'prof')})`;
  await assert.rejects(store.importBackup({ profiles: [profile] }), /ป้ายกำกับภายใน/);
  assert.equal((await store.listProfiles()).length, 0, 'nothing is written from a projected name');
});

test('P3-13 L-A: import rejects duplicate profile ids', async () => {
  const store = await tempStore();
  const first = defaultProfile('Import one', {});
  const second = defaultProfile('Import two', {});
  second.id = first.id;
  await assert.rejects(store.importBackup({ profiles: [first, second] }), /รหัสโปรไฟล์ซ้ำ/);
  assert.equal((await store.listProfiles()).length, 0, 'nothing is written from a duplicate-id payload');
});

test('P3-13 L-A: import of one id keeps exactly one profile file', async () => {
  const store = await tempStore();
  const existing = await saveProfileForFixture(store, defaultProfile('Existing name', {}));
  await store.importBackup({ profiles: [{ ...existing, name: 'Imported name' }] });
  const fileNames = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(fileNames.length, 1, `one id owns one file: ${fileNames.join(', ')}`);
  const profiles = await store.listProfiles();
  assert.equal(profiles.length, 1, 'the import does not leave two files for one id');
  assert.equal(profiles[0].id, existing.id);
  assert.equal(profiles[0].name, 'Imported name');
});

test('P3-13 L-B: a paired save cannot change the internal bot binding', async () => {
  const store = await tempStore();
  const profile = defaultProfile('Binding guard', ['ops']);
  (profile.departments.ops as any).bot = 'bot-owl';
  (profile.departments.ops as any).botName = 'Night Owl';
  const saved = await saveProfileForFixture(store, profile);
  await store.setActive(saved);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  const state = await (await fetch(`${base}/api/state`, { headers: remoteHeaders })).json() as any;
  const remoteProfile = state.profiles.find((entry: any) => entry.id === saved.id);
  assert.ok(remoteProfile, 'the remote state carries the profile');
  const remoteKey = Object.keys(remoteProfile.departments)[0];
  remoteProfile.departments[remoteKey].bot = 'bot-evil';
  remoteProfile.departments[remoteKey].botName = 'Evil Owl';
  const remoteSave = await post(base, '/api/profiles', await withRevision(store, remoteProfile), remoteHeaders);
  assert.equal(remoteSave.status, 200, await remoteSave.text());

  let stored = (await store.listProfiles()).find((entry) => entry.id === saved.id)!;
  assert.equal((stored.departments.ops as any).bot, 'bot-owl',
    'the paired save does not replace the stored raw binding');
  assert.equal((stored.departments.ops as any).botName, 'Night Owl',
    'the paired save does not replace the stored binding name');
  assert.notEqual(((await store.activeProfile())!.departments.ops as any).botName, 'Evil Owl',
    'the active snapshot never takes the paired client binding');

  // The direct PC owner keeps the ability to write an internal binding.
  const ownerState = await (await fetch(`${base}/api/state`, { headers: { cookie: desktop } })).json() as any;
  const ownerProfile = ownerState.profiles.find((entry: any) => entry.id === saved.id);
  const ownerKey = Object.keys(ownerProfile.departments)[0];
  ownerProfile.departments[ownerKey].bot = 'bot-new';
  ownerProfile.departments[ownerKey].botName = 'New Owl';
  const ownerSave = await post(base, '/api/profiles', await withRevision(store, ownerProfile), { cookie: desktop });
  assert.equal(ownerSave.status, 200, await ownerSave.text());
  stored = (await store.listProfiles()).find((entry) => entry.id === saved.id)!;
  assert.equal((stored.departments.ops as any).botName, 'New Owl',
    'the PC owner can still set the binding');
});

test('P3-13 L-C: backup export profile ids are opaque on every path', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Opaque id export', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const opaqueId = `prof_${crypto.createHash('sha256').update(profile.id).digest('hex').slice(0, 8)}`;

  for (const [where, headers] of [
    ['PC', { cookie: desktop }],
    ['remote', remoteHeaders],
  ] as const) {
    const response = await fetch(`${base}/api/backup/export`, { headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const backup = JSON.parse(text) as any;
    const exported = backup.profiles.find((entry: any) => entry.name === `Profile (${opaqueId})`);
    assert.ok(exported, `${where} export carries the opaque profile label`);
    assert.equal(exported.id, opaqueId, `${where} export projects the saved profile UUID`);
    assert.equal(backup.activeProfile.id, opaqueId, `${where} export projects the active profile UUID`);
    assert.equal(text.includes(profile.id), false, `${where} export never carries the raw profile UUID`);
  }
});

async function captureStoreBytes(store: Store): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(dir, entry.name), relative);
      else files.set(relative, await readFile(path.join(dir, entry.name)));
    }
  };
  await walk(store.root, '');
  return files;
}

function assertSameStoreBytes(before: Map<string, Buffer>, after: Map<string, Buffer>, where: string): void {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), `${where}: file inventory is unchanged`);
  for (const [name, bytes] of before) {
    assert.equal(Buffer.compare(after.get(name)!, bytes), 0, `${where}: ${name} bytes are unchanged`);
  }
}

test('P3-14 M-2a: an import failure at any write step leaves every file byte-identical', async () => {
  const originalRename = fsp.rename;
  const originalRm = fsp.rm;
  for (const step of ['settings', 'profile-one', 'profile-two', 'cleanup', 'active', 'departments'] as const) {
    const store = await tempStore();
    await store.setupPasswordAtomic(PASSWORD);
    const first = await saveProfileForFixture(store, defaultProfile('Fault matrix one', {}));
    const second = await saveProfileForFixture(store, defaultProfile('Fault matrix two', {}));
    await store.setActive(first);
    await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({ hidden: [] }, null, 2));
    const settings = await store.getSettings();
    const backup = {
      profiles: [
        { ...first, name: 'Fault matrix imported one' },
        { ...second, name: 'Fault matrix imported two' },
      ],
      activeProfile: { ...(await store.activeProfile()), name: 'Fault matrix imported one' },
      settings: { ...settings, coordinatorProvider: 'opencode' },
      departmentsConfig: { hidden: ['fault-matrix'] },
    };
    const profilesDir = path.join(store.root, 'profiles');
    const oldFirstFile = path.join(
      profilesDir,
      `${'Fault matrix one'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${first.id.slice(0, 8)}.json`,
    );
    const before = await captureStoreBytes(store);
    const beforeProfiles = await store.listProfiles();
    const beforeActive = await store.activeProfile();

    let profileRenames = 0;
    const failRename = (destination: string): boolean => {
      if (step === 'settings') return destination === path.join(store.root, 'settings.json');
      if (step === 'profile-one' || step === 'profile-two') {
        if (!destination.startsWith(profilesDir + path.sep) || !destination.endsWith('.json')) return false;
        profileRenames += 1;
        return profileRenames === (step === 'profile-one' ? 1 : 2);
      }
      if (step === 'active') return destination === path.join(store.root, 'active-profile.json');
      if (step === 'departments') return destination === path.join(store.root, 'departments-config.json');
      return false;
    };
    let renameFaultFired = false;
    (fsp as any).rename = async (from: unknown, to: unknown) => {
      if (!renameFaultFired && failRename(String(to))) {
        renameFaultFired = true;
        throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
      }
      return (originalRename as any)(from, to);
    };
    let rmFaultFired = false;
    (fsp as any).rm = async (target: unknown, options?: unknown) => {
      if (step === 'cleanup' && !rmFaultFired && String(target) === oldFirstFile) {
        rmFaultFired = true;
        throw Object.assign(new Error('injected cleanup failure'), { code: 'EIO' });
      }
      return (originalRm as any)(target, options);
    };
    try {
      await assert.rejects(store.importBackup(backup), `${step}: the import fails`);
    } finally {
      (fsp as any).rename = originalRename;
      (fsp as any).rm = originalRm;
    }
    assert.equal(renameFaultFired || rmFaultFired, true, `${step}: the injected fault fired`);
    const after = await captureStoreBytes(store);
    assertSameStoreBytes(before, after, step);
    assert.deepEqual(await store.listProfiles(), beforeProfiles, `${step}: profile inventory is unchanged`);
    assert.deepEqual(await store.activeProfile(), beforeActive, `${step}: active profile is unchanged`);
  }
});

test('P3-14 M-2a: an import whose active revision differs from the saved profile is rejected with nothing written', async () => {
  const store = await tempStore();
  const saved = await saveProfileForFixture(store, defaultProfile('Active revision saved', {}));
  await store.setActive(saved);
  const before = await captureStoreBytes(store);
  const active = (await store.activeProfile())!;
  const payload = {
    profiles: [{ ...saved, name: 'Active revision saved copy' }],
    activeProfile: {
      ...active,
      name: 'Active revision other copy',
      savedAt: '2001-02-03T04:05:06.000Z',
    },
  };
  await assert.rejects(store.importBackup(payload), /revision|เวอร์ชัน|active/i);
  assertSameStoreBytes(before, await captureStoreBytes(store), 'revision mismatch');
  assert.equal((await store.listProfiles()).length, 1);

  // A normal export round-trip keeps the same revision and must still import.
  const backup = await store.exportBackup();
  await store.importBackup(JSON.parse(JSON.stringify(backup)));
  assert.equal((await store.listProfiles()).length, 1, 'the normal export round-trip still imports');
});

test('P3-14 A2: the same name and stamp with different content is a different revision', async () => {
  const store = await tempStore();
  const saved = await saveProfileForFixture(store, defaultProfile('Revision content saved', {}));
  await store.setActive(saved);
  const before = await captureStoreBytes(store);
  const stored = (await store.listProfiles())[0];
  const payload = {
    profiles: [{
      ...stored,
      blocked: [{ id: 'blk-diff', provider: '*', model: '*', effort: '*', reason: 'different' }],
    }],
    activeProfile: await store.activeProfile(),
  };
  await assert.rejects(store.importBackup(payload), /revision|เวอร์ชัน|active/i);
  assertSameStoreBytes(before, await captureStoreBytes(store), 'content mismatch');
});

test('P3-14 A2: two missing timestamps are not equal revisions', async () => {
  const store = await tempStore();
  const unstamped = defaultProfile('Revision no stamp', {});
  const unstampedActive = {
    ...unstamped,
    activatedAt: '2002-03-04T05:06:07.000Z',
    coordinatorProvider: 'claude',
    sources: {},
    globalBlocked: [],
  };
  const before = await captureStoreBytes(store);
  await assert.rejects(
    store.importBackup({ profiles: [unstamped], activeProfile: unstampedActive }),
    /revision|เวอร์ชัน|active/i,
  );
  assertSameStoreBytes(before, await captureStoreBytes(store), 'missing stamps');
});

test('P3-14 A2: a failed reversal is reported as ImportRollbackError', async () => {
  const store = await tempStore();
  await store.setupPasswordAtomic(PASSWORD);
  const first = await saveProfileForFixture(store, defaultProfile('Report reversal one', {}));
  const second = await saveProfileForFixture(store, defaultProfile('Report reversal two', {}));
  await store.setActive(first);
  const settings = await store.getSettings();
  const backup = {
    profiles: [
      { ...first, name: 'Report reversal one imported' },
      { ...second, name: 'Report reversal two imported' },
    ],
    settings: { ...settings, coordinatorProvider: 'opencode' },
  };
  const settingsFile = path.join(store.root, 'settings.json');
  const originalRename = fsp.rename;
  const originalAtomicWriteBytes = (store as any).atomicWriteBytes.bind(store);
  let forwardFailed = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!forwardFailed && String(to).includes(`${second.id.slice(0, 8)}.json`)) {
      forwardFailed = true;
      throw Object.assign(new Error('injected forward failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file) === settingsFile && !String(data).includes('"coordinatorProvider": "opencode"')) {
      throw new Error('injected restore write failure');
    }
    return originalAtomicWriteBytes(file, data);
  };
  try {
    await assert.rejects(
      store.importBackup(backup),
      (error: unknown) => (error as Error | null)?.name === 'ImportRollbackError',
    );
  } finally {
    (fsp as any).rename = originalRename;
    (store as any).atomicWriteBytes = originalAtomicWriteBytes;
  }
});

test('P3-14 A2: every reversal still runs after an earlier reversal failure', async () => {
  const store = await tempStore();
  await store.setupPasswordAtomic(PASSWORD);
  const first = await saveProfileForFixture(store, defaultProfile('Independent reversal one', {}));
  const second = await saveProfileForFixture(store, defaultProfile('Independent reversal two', {}));
  await store.setActive(first);
  const profilesDir = path.join(store.root, 'profiles');
  const secondNewFile = path.join(
    profilesDir,
    `${'Independent reversal two imported'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${second.id.slice(0, 8)}.json`,
  );
  const firstOldFile = path.join(
    profilesDir,
    `${'Independent reversal one'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${first.id.slice(0, 8)}.json`,
  );
  const originalRename = fsp.rename;
  const originalRm = fsp.rm;
  let forwardFailed = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!forwardFailed && String(to).endsWith('departments-config.json')) {
      forwardFailed = true;
      throw Object.assign(new Error('injected forward failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  (fsp as any).rm = async (target: unknown, options?: unknown) => {
    if (String(target) === secondNewFile) throw new Error('injected first reversal failure');
    return (originalRm as any)(target, options);
  };
  try {
    await assert.rejects(
      store.importBackup({
        profiles: [
          { ...first, name: 'Independent reversal one imported' },
          { ...second, name: 'Independent reversal two imported' },
        ],
        departmentsConfig: { hidden: ['independent'] },
      }),
      (error: unknown) => (error as Error | null)?.name === 'ImportRollbackError',
    );
  } finally {
    (fsp as any).rename = originalRename;
    (fsp as any).rm = originalRm;
  }
  assert.equal(await fsp.readFile(firstOldFile, 'utf8').then(() => true, () => false), true,
    'the reversal after the failed first entry still restored the original file');
});

test('P3-14 A2: an unreadable strict snapshot fails with ImportRollbackError and writes nothing', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Strict listing profile', {}));
  const before = await captureStoreBytes(store);
  const originalListStrict = (pathContainment as any).listContainedDirectoryStrict;
  (pathContainment as any).listContainedDirectoryStrict = async () => { throw new PathContainmentError(); };
  try {
    await assert.rejects(
      store.importBackup({ profiles: [{ ...profile, name: 'Strict listing imported' }] }),
      (error: unknown) => (error as Error | null)?.name === 'ImportRollbackError',
    );
  } finally {
    (pathContainment as any).listContainedDirectoryStrict = originalListStrict;
  }
  assertSameStoreBytes(before, await captureStoreBytes(store), 'strict listing failure');
});

test('P3-14 M-2b: a rename failure leaves no temp file and exact original bytes', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Save temp cleanup', {}));
  await store.setActive(profile);
  const targetFile = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
  const before = await captureStoreBytes(store);
  const originalRename = fsp.rename;
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to) === targetFile) {
      fired = true;
      throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...profile, name: profile.name }), /injected rename failure/);
  } finally {
    (fsp as any).rename = originalRename;
  }
  assert.equal(fired, true, 'the rename fault fired');
  assertSameStoreBytes(before, await captureStoreBytes(store), 'save rename failure');
  assert.equal([...before.keys()].some((name) => name.endsWith('.tmp')), false, 'no temp file was left by the save');
});

test('P3-14 A2: a transient unlink failure is retried', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Unlink retry transient', {}));
  await store.setActive(profile);
  const targetFile = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
  const before = await captureStoreBytes(store);
  const originalRename = fsp.rename;
  const originalUnlink = fsp.unlink;
  let firedRename = false;
  let unlinkCalls = 0;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!firedRename && String(to) === targetFile) {
      firedRename = true;
      throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  (fsp as any).unlink = async (target: unknown) => {
    if (String(target).endsWith('.tmp')) {
      unlinkCalls += 1;
      if (unlinkCalls === 1) throw Object.assign(new Error('injected unlink failure'), { code: 'EBUSY' });
    }
    return (originalUnlink as any)(target);
  };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...profile, name: profile.name }), /injected rename failure/);
  } finally {
    (fsp as any).rename = originalRename;
    (fsp as any).unlink = originalUnlink;
  }
  assert.equal(unlinkCalls >= 2, true, 'the transient unlink was retried');
  assertSameStoreBytes(before, await captureStoreBytes(store), 'transient unlink retry');
});

test('P3-14 A2: a permanent unlink failure is surfaced separately from the write failure', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Unlink retry permanent', {}));
  await store.setActive(profile);
  const targetFile = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
  const originalRename = fsp.rename;
  const originalUnlink = fsp.unlink;
  let firedRename = false;
  let unlinkCalls = 0;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!firedRename && String(to) === targetFile) {
      firedRename = true;
      throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  (fsp as any).unlink = async (target: unknown) => {
    if (String(target).endsWith('.tmp')) {
      unlinkCalls += 1;
      throw Object.assign(new Error('injected unlink failure'), { code: 'EBUSY' });
    }
    return (originalUnlink as any)(target);
  };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...profile, name: profile.name }),
      (error: unknown) => (error as Error | null)?.name === 'TempFileCleanupError');
  } finally {
    (fsp as any).rename = originalRename;
    (fsp as any).unlink = originalUnlink;
  }
  assert.equal(unlinkCalls >= 2, true, 'the permanent unlink was attempted more than once');
  assert.equal([...await captureStoreBytes(store).then((files) => files.keys())].some((name) => name.endsWith('.tmp')), true,
    'the incomplete cleanup is visible on disk and reported');
});

test('P3-14 M-2b: rollback restores a hand-formatted legacy snapshot byte for byte', async () => {
  const store = await tempStore();
  const legacy = defaultProfile('Legacy formatting', {});
  legacy.id = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
  const legacyFile = path.join(store.root, 'profiles', 'legacy-hand-formatted.json');
  const text = JSON.stringify(legacy, null, 2);
  const insertion = Buffer.from('Legacy formatting', 'utf8');
  const textBuffer = Buffer.from(text, 'utf8');
  const index = textBuffer.indexOf(insertion);
  assert.ok(index > 0);
  const rawLegacy = Buffer.concat([
    textBuffer.subarray(0, index + 'Legacy '.length),
    Buffer.from([0xff]),
    textBuffer.subarray(index + 'Legacy '.length),
  ]);
  await fsp.mkdir(path.join(store.root, 'profiles'), { recursive: true });
  await writeFile(legacyFile, rawLegacy);

  const parsed = (await store.listProfiles()).find((entry) => entry.id === legacy.id);
  assert.ok(parsed, 'the legacy file is readable');
  await store.setActive(parsed!);
  const before = await captureStoreBytes(store);
  const originalSetActive = store.setActive.bind(store);
  store.setActive = async () => { throw new Error('injected active refresh failure'); };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...parsed!, name: 'Legacy formatting new' }), /injected active refresh failure/);
  } finally {
    store.setActive = originalSetActive;
  }
  const after = await captureStoreBytes(store);
  assertSameStoreBytes(before, after, 'legacy rollback');
  assert.equal(Buffer.compare(await readFile(legacyFile), rawLegacy), 0,
    'the legacy file is restored from the captured bytes, not re-encoded');
});

test('P3-14 L-Aa: a case-only filename rename on Windows keeps the imported profile', async () => {
  if (process.platform !== 'win32') return;
  const store = await tempStore();
  const existing = await saveProfileForFixture(store, defaultProfile('CaseAlias Team', {}));
  const beforeName = (await fsp.readdir(path.join(store.root, 'profiles')))[0];
  assert.match(beforeName, /^CaseAlias/);
  const restored = await store.importBackup({
    profiles: [{ ...existing, name: 'casealias team' }],
  });
  assert.equal(restored, 1, 'the import reports the profile it wrote');
  const profileFiles = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(profileFiles.length, 1, `one profile file survives: ${profileFiles.join(', ')}`);
  const profiles = await store.listProfiles();
  assert.equal(profiles.length, 1, 'the imported profile still exists');
  assert.equal(profiles[0].name, 'casealias team');
});

test('P3-14 L-Ab: profile UUIDs are normalised to one lower-case canonical form', async () => {
  const store = await tempStore();
  const first = defaultProfile('UUID import one', {});
  first.id = 'abc123de-4567-489a-8bcd-ef0123456789';
  const second = defaultProfile('UUID import two', {});
  second.id = first.id.toUpperCase();
  await assert.rejects(store.importBackup({ profiles: [first, second] }), /รหัสโปรไฟล์ซ้ำ/);
  assert.equal((await store.listProfiles()).length, 0, 'nothing is written for the case-variant duplicate');

  const saved = defaultProfile('UUID case save', {});
  saved.id = 'abc123de-4567-489a-8bcd-ef0123456789'.toUpperCase();
  const stored = await saveProfileForFixture(store, saved);
  assert.equal(stored.id, saved.id.toLowerCase(), 'a save stores the canonical lower-case id');
  const files = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(files.length, 1);
  assert.equal(files[0].includes(saved.id.slice(0, 8)), false, 'the file name uses the canonical lower-case id');
  assert.equal(files[0].includes(saved.id.slice(0, 8).toLowerCase()), true);
});

test('P3-14 L-Ab: a legacy upper-case id file survives a case-only save alias and can be deleted', async () => {
  if (process.platform !== 'win32') return;
  const store = await tempStore();
  const profile = defaultProfile('Legacy Alpha', {});
  profile.id = 'ABC123DE-4567-489A-8BCD-EF0123456789';
  const legacyFile = path.join(store.root, 'profiles', `Legacy-Alpha-${profile.id.slice(0, 8)}.json`);
  await fsp.mkdir(path.join(store.root, 'profiles'), { recursive: true });
  await writeFile(legacyFile, JSON.stringify(profile, null, 2));

  const listed = await store.listProfiles();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, profile.id.toLowerCase(), 'list exposes the canonical id for a legacy file');

  await saveProfileForFixture(store, {
    ...listed[0],
    name: 'Legacy Alpha',
    blocked: [{ id: 'blk-legacy', provider: '*', model: '*', effort: '*', reason: 'new' }],
  });
  const afterIdSave = await store.listProfiles();
  assert.equal(afterIdSave.length, 1, 'the legacy upper-case id file is not deleted through the alias');
  assert.equal(afterIdSave[0].blocked[0]?.id, 'blk-legacy');

  await saveProfileForFixture(store, { ...afterIdSave[0], name: 'legacy alpha' });
  const afterNameSave = await store.listProfiles();
  assert.equal(afterNameSave.length, 1, 'a case-only name save keeps the profile');
  assert.equal(afterNameSave[0].name, 'legacy alpha');

  await deleteProfileForFixture(store, afterNameSave[0].id);
  assert.equal((await store.listProfiles()).length, 0, 'delete of the id returned by list removes the file');
  assert.equal((await fsp.readdir(path.join(store.root, 'profiles'))).length, 0);
});

test('P3-14 L-Ab: an import without activeProfile refreshes a legacy upper-case active id', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Legacy active old', {}));
  await store.setActive(profile);
  const activeFile = path.join(store.root, 'active-profile.json');
  const active = JSON.parse(await readFile(activeFile, 'utf8'));
  active.id = profile.id.toUpperCase();
  await writeFile(activeFile, JSON.stringify(active, null, 2));

  await store.importBackup({ profiles: [{ ...profile, name: 'Legacy active new' }] });
  const stored = (await store.listProfiles()).find((entry) => entry.id === profile.id)!;
  assert.equal(stored.name, 'Legacy active new');
  assert.equal((await store.activeProfile())?.name, 'Legacy active new',
    'the canonical active id still refreshes after the profile is replaced');
});

test('P3-14 A2: same-id cleanup uses the pre-import snapshot', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Snapshot decision old', {}));
  await store.setActive(profile);
  const oldFile = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
  const originalReadFile = fsp.readFile;
  (fsp as any).readFile = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === oldFile) throw new Error('injected sibling reread failure');
    return (originalReadFile as any)(target, ...rest);
  };
  try {
    const restored = await store.importBackup({ profiles: [{ ...profile, name: 'Snapshot decision new' }] });
    assert.equal(restored, 1);
  } finally {
    (fsp as any).readFile = originalReadFile;
  }
  const files = await fsp.readdir(path.join(store.root, 'profiles'));
  assert.equal(files.length, 1, `the snapshot-driven cleanup removed the old file: ${files.join(', ')}`);
  assert.equal((await store.listProfiles())[0].name, 'Snapshot decision new');
});

test('P3-14 A2: active refresh uses the pre-import snapshot and planned inventory', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Snapshot active old', {}));
  await store.setActive(profile);
  const originalReadActiveRaw = (store as any).readActiveRaw;
  const originalListProfiles = store.listProfiles.bind(store);
  (store as any).readActiveRaw = async () => { throw new Error('injected second active read failure'); };
  store.listProfiles = async () => { throw new Error('injected best-effort list read'); };
  try {
    await store.importBackup({ profiles: [{ ...profile, name: 'Snapshot active new' }] });
  } finally {
    (store as any).readActiveRaw = originalReadActiveRaw;
    store.listProfiles = originalListProfiles;
  }
  assert.equal((await store.activeProfile())?.name, 'Snapshot active new',
    'the pre-import active snapshot and planned inventory still drive the refresh');
});

test('P3-14 A2: reverse-order journal restores a file whose alias is rewritten later', async () => {
  if (process.platform !== 'win32') return;
  const store = await tempStore();
  const first = defaultProfile('Old Alias', {});
  first.id = 'abc123de-1111-4abc-8def-111111111111';
  const second = defaultProfile('old alias', {});
  second.id = 'ABC123DE-2222-4abc-8def-222222222222';
  const oldFile = path.join(store.root, 'profiles', 'Old-Alias-abc123de.json');
  const firstTarget = path.join(store.root, 'profiles', 'Alias-Suite-abc123de.json');
  await fsp.mkdir(path.join(store.root, 'profiles'), { recursive: true });
  const oldBytes = Buffer.from(JSON.stringify(first, null, 2), 'utf8');
  await writeFile(oldFile, oldBytes);
  const originalRename = fsp.rename;
  let departmentsFailed = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!departmentsFailed && String(to).endsWith('departments-config.json')) {
      departmentsFailed = true;
      throw Object.assign(new Error('injected departments failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  try {
    await assert.rejects(store.importBackup({
      profiles: [{ ...first, name: 'Alias Suite' }, second],
      departmentsConfig: { hidden: ['alias'] },
    }));
  } finally {
    (fsp as any).rename = originalRename;
  }
  assert.equal(await fsp.readFile(oldFile).then((bytes) => Buffer.compare(bytes, oldBytes) === 0, () => false), true,
    'the original file is restored with exact bytes after its alias was rewritten');
  assert.equal(await fsp.readFile(firstTarget).then(() => true, () => false), false);
  assert.equal((await fsp.readdir(path.join(store.root, 'profiles'))).length, 1);
});

test('P3-14 A2: getProfile and the HTTP save lookup compare canonical ids', async () => {
  const store = await tempStore();
  const profile = defaultProfile('Upper id lookup', ['ops']);
  (profile.departments.ops as any).bot = 'bot-owl';
  (profile.departments.ops as any).botName = 'Night Owl';
  const saved = await saveProfileForFixture(store, profile);

  assert.equal((await store.getProfile(saved.id.toUpperCase()))?.id, saved.id,
    'getProfile finds a profile from an upper-case id');
  assert.equal(await store.getProfile('not-a-uuid'), null, 'an invalid id never matches a profile');

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const body: any = { ...saved, id: saved.id.toUpperCase(), name: 'Upper id lookup renamed' };
  delete body.departments.ops.bot;
  delete body.departments.ops.botName;
  const response = await post(base, '/api/profiles', await withRevision(store, body), { cookie });
  assert.equal(response.status, 200, await response.text());
  const stored = (await store.listProfiles()).find((entry) => entry.id === saved.id)!;
  assert.equal((stored.departments.ops as any).bot, 'bot-owl',
    'the canonical lookup keeps the stored hidden bot binding');
  assert.equal((stored.departments.ops as any).botName, 'Night Owl');
});

test('P3-14 A2: delete rejects an invalid id before touching files', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Delete invalid guard', {}));
  const before = await captureStoreBytes(store);
  await assert.rejects(deleteProfileForFixture(store, 'abcdefabcdefabcdefabcdefabcdefabcdef'));
  assertSameStoreBytes(before, await captureStoreBytes(store), 'invalid delete id');
  await deleteProfileForFixture(store, profile.id.toUpperCase());
  assert.equal((await store.listProfiles()).length, 0, 'a valid upper-case id still deletes');
});

test('P3-14 A2: a transient identity lookup error fails the save closed', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Identity error old', {}));
  const oldFile = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
  const siblingFile = path.join(store.root, 'profiles', `identity-sibling-${profile.id.slice(0, 8)}.json`);
  await writeFile(siblingFile, JSON.stringify(profile, null, 2));
  const originalRealpath = fsp.realpath;
  (fsp as any).realpath = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === siblingFile) throw Object.assign(new Error('injected identity failure'), { code: 'EACCES' });
    return (originalRealpath as any)(target, ...rest);
  };
  try {
    await assert.rejects(
      (store as any).sameFileIdentity(oldFile, siblingFile),
      /injected identity failure/,
    );
  } finally {
    (fsp as any).realpath = originalRealpath;
  }
  (fsp as any).realpath = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === siblingFile) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return (originalRealpath as any)(target, ...rest);
  };
  try {
    assert.equal(await (store as any).sameFileIdentity(oldFile, siblingFile), false,
      'a genuinely missing path is not an identity failure');
  } finally {
    (fsp as any).realpath = originalRealpath;
  }
});

test('P3-14 A2: only the import uses strict listing; ordinary readers skip a vanished entry', async () => {
  const store = await tempStore();
  const first = await saveProfileForFixture(store, defaultProfile('Listing reader one', {}));
  const second = await saveProfileForFixture(store, defaultProfile('Listing reader two', {}));
  const profilesDir = path.join(store.root, 'profiles');
  const firstFile = path.join(profilesDir, (await fsp.readdir(profilesDir)).find((name) => name.includes(first.id.slice(0, 8)))!);
  const originalLstat = fsp.lstat;
  (fsp as any).lstat = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === firstFile) throw Object.assign(new Error('injected vanished entry'), { code: 'ENOENT' });
    return (originalLstat as any)(target, ...rest);
  };
  let listed: string[];
  try {
    listed = await pathContainment.listContainedDirectory(store.root, profilesDir);
  } finally {
    (fsp as any).lstat = originalLstat;
  }
  assert.equal(listed.length, 1, 'the vanished entry is skipped and the rest of the inventory is kept');
  assert.match(listed[0], new RegExp(second.id.slice(0, 8)));

  const before = await captureStoreBytes(store);
  (fsp as any).lstat = async (target: unknown, ...rest: unknown[]) => {
    if (String(target) === firstFile) throw Object.assign(new Error('injected listing I/O error'), { code: 'EACCES' });
    return (originalLstat as any)(target, ...rest);
  };
  try {
    await assert.rejects(
      store.importBackup({ profiles: [{ ...second, name: 'Listing import blocked' }] }),
      (error: unknown) => (error as Error | null)?.name === 'ImportRollbackError',
    );
  } finally {
    (fsp as any).lstat = originalLstat;
  }
  assertSameStoreBytes(before, await captureStoreBytes(store), 'strict listing I/O failure');
});

test('P3-14 A2: an unpublished write is not journaled and its failure stays the original error', async () => {
  const store = await tempStore();
  await store.setupPasswordAtomic(PASSWORD);
  const settings = await store.getSettings();
  const settingsFile = path.join(store.root, 'settings.json');
  const before = await captureStoreBytes(store);
  const originalRename = fsp.rename;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (String(to) === settingsFile) {
      throw Object.assign(new Error('injected settings failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  try {
    await assert.rejects(
      store.importBackup({ settings: { ...settings, coordinatorProvider: 'opencode' } }),
      (error: unknown) => (error as Error | null)?.message === 'injected settings failure',
    );
  } finally {
    (fsp as any).rename = originalRename;
  }
  assertSameStoreBytes(before, await captureStoreBytes(store), 'unpublished settings write');
});

test('P3-14 A3: a target excluded by strict listing counts as occupied', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Excluded target', {}));
  const before = await captureStoreBytes(store);
  const originalListStrict = (pathContainment as any).listContainedDirectoryStrict;
  (pathContainment as any).listContainedDirectoryStrict = async () => [];
  try {
    await assert.rejects(
      store.importBackup({ profiles: [{ ...profile, name: profile.name }] }),
      /กีดกัน|occupied/i,
    );
  } finally {
    (pathContainment as any).listContainedDirectoryStrict = originalListStrict;
  }
  assertSameStoreBytes(before, await captureStoreBytes(store), 'excluded target');
});

test('P3-14 A3: a listed profile that vanishes during the contained snapshot fails the import', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Vanish snapshot', {}));
  const profileFile = path.join(store.root, 'profiles', (await fsp.readdir(path.join(store.root, 'profiles')))[0]);
  const before = await captureStoreBytes(store);
  const originalRead = pathContainment.readContainedFileBuffer;
  (pathContainment as any).readContainedFileBuffer = async (root: string, target: string) => {
    if (String(target) === profileFile) throw Object.assign(new Error('vanished'), { code: 'ENOENT' });
    return (originalRead as any)(root, target);
  };
  try {
    await assert.rejects(
      store.importBackup({ profiles: [{ ...profile, name: 'Vanish snapshot new' }] }),
      (error: unknown) => (error as Error | null)?.name === 'ImportRollbackError',
    );
  } finally {
    (pathContainment as any).readContainedFileBuffer = originalRead;
  }
  assertSameStoreBytes(before, await captureStoreBytes(store), 'vanished snapshot');
});

test('P3-14 A3: an in-place overwrite through a case alias restores the original spelling', async () => {
  if (process.platform !== 'win32') return;
  const store = await tempStore();
  const profile = defaultProfile('Case Overwrite', {});
  profile.id = 'abc123de-3333-4abc-8def-333333333333';
  const originalFile = path.join(store.root, 'profiles', 'Case-Overwrite-abc123de.json');
  await fsp.mkdir(path.join(store.root, 'profiles'), { recursive: true });
  const originalBytes = Buffer.from(JSON.stringify(profile, null, 2), 'utf8');
  await writeFile(originalFile, originalBytes);
  const originalRename = fsp.rename;
  let failed = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!failed && String(to).endsWith('departments-config.json')) {
      failed = true;
      throw Object.assign(new Error('injected departments failure'), { code: 'EIO' });
    }
    return (originalRename as any)(from, to);
  };
  try {
    await assert.rejects(store.importBackup({
      profiles: [{ ...profile, name: 'case overwrite' }],
      departmentsConfig: { hidden: ['case'] },
    }));
  } finally {
    (fsp as any).rename = originalRename;
  }
  const names = (await fsp.readdir(path.join(store.root, 'profiles'))).sort();
  assert.deepEqual(names, ['Case-Overwrite-abc123de.json'], 'the original directory-entry spelling is restored');
  assert.equal(Buffer.compare(await readFile(originalFile), originalBytes), 0);
});

test('P3-14 A4: non-canonical profile ids are rejected at the persistence boundary', async () => {
  const store = await tempStore();
  const invalid = defaultProfile('Invalid layout', {});
  invalid.id = 'abcdefabcdefabcdefabcdefabcdefabcdef';
  await assert.rejects(saveProfileForFixture(store, invalid), /รหัสโปรไฟล์ไม่ถูกต้อง/);
  await assert.rejects(store.importBackup({ profiles: [invalid] }), /รหัสโปรไฟล์ไม่ถูกต้อง/);
  assert.equal((await store.listProfiles()).length, 0, 'no invalid-id profile is written');
});

test('P3-14 A4: an existing invalid-layout profile file is ignored and left untouched', async () => {
  const store = await tempStore();
  const invalid = defaultProfile('Invalid layout legacy', {});
  invalid.id = 'abcdefabcdefabcdefabcdefabcdefabcdef';
  const file = path.join(store.root, 'profiles', 'invalid-layout.json');
  const text = JSON.stringify(invalid, null, 2);
  await writeFile(file, text);
  assert.equal((await store.listProfiles()).length, 0, 'an existing invalid-id file is ignored');
  assert.equal(await readFile(file, 'utf8'), text, 'the existing file is left untouched');
});

test('P3-14 A3: mark stripping covers non-Latin combining marks', () => {
  assert.equal(foldIdentifierText('ก\u0E31'), foldIdentifierText('ก'));
});

test('P3-14 A3: NFKC recomposes compatibility decompositions', () => {
  assert.equal(foldIdentifierText('\uAC00'), '\uAC00');
});

test('P3-14 A3: filename ownership reads through the contained reader', async () => {
  const store = await tempStore();
  const profile = defaultProfile('Owned Strict', {});
  const shortName = `Owned-Strict-${profile.id.slice(0, 8)}.json`;
  const originalRead = pathContainment.readContainedFile;
  (pathContainment as any).readContainedFile = async (root: string, target: string) => {
    if (String(target).endsWith(shortName)) throw new PathContainmentError();
    return (originalRead as any)(root, target);
  };
  try {
    const chosen = await (store as any).profileWriteFileName(profile);
    assert.equal(chosen, `Owned-Strict-${profile.id}.json`,
      'an unreadable short target is treated as occupied and the full-id name is used');
  } finally {
    (pathContainment as any).readContainedFile = originalRead;
  }
});

test('P3-14 A4: startup migration skips malformed legacy ids and leaves them untouched', async () => {
  const dir = await createSuiteTempDir('orca-console-a4-');
  dirs.push(dir);
  const legacyGoodId = 'abc123de-4444-4abc-8def-444444444444';
  const badProfile = JSON.stringify({ name: 'Bad Legacy', id: 'bad-profile-id', departments: {} }, null, 2);
  const goodProfile = JSON.stringify({ name: 'Good Legacy', id: legacyGoodId, departments: {} }, null, 2);
  const badActive = JSON.stringify({ name: 'Bad Active', id: 'bad-active-id', departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'bad.json'), badProfile);
  await writeFile(path.join(dir, 'profiles', 'good.json'), goodProfile);
  await writeFile(path.join(dir, 'active-profile.json'), badActive);

  const nativeStager = await createNativeStagerConfig();
  const store = new Store(dir, { nativeStager });
  await store.init();
  assert.equal(await readFile(path.join(dir, 'profiles', 'bad.json'), 'utf8'), badProfile,
    'the malformed legacy profile is byte-identical');
  assert.equal(await readFile(path.join(dir, 'active-profile.json'), 'utf8'), badActive,
    'the malformed legacy active snapshot is byte-identical');
  const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
  assert.equal(migrated.schemaVersion, 2, 'the valid legacy profile still migrates');
  assert.equal(migrated.id, legacyGoodId);
  assert.equal((await store.listProfiles()).length, 1);
  assert.equal(await store.activeProfile(), null, 'a malformed legacy active snapshot is not returned');

  const base = await start(store, { remote: 'off' });
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200, 'the server starts after a skipped malformed legacy id');
  await health.text();
});

test('P3-14 A4: a malformed v2 active id is treated as no active profile', async () => {
  const store = await tempStore();
  await writeFile(path.join(store.root, 'active-profile.json'), JSON.stringify({
    schemaVersion: 2,
    id: 'bad-active-id',
    name: 'Bad Active',
    coordinatorProvider: 'claude',
    globalBlocked: [],
    departments: {},
  }, null, 2));
  assert.equal(await store.activeProfile(), null);
});

test('P3-14 A4: import rollback restores the original spelling of settings and departments', async () => {
  if (process.platform !== 'win32') return;
  for (const target of ['settings', 'departments'] as const) {
    const store = await tempStore();
    const profile = await saveProfileForFixture(store, defaultProfile(`Spelling ${target}`, {}));
    await store.setActive(profile);
    await store.saveSettings({});
    const source = path.join(store.root, 'departments-config.json');
    await writeFile(source, JSON.stringify({ hidden: [] }, null, 2));
    const cases: Record<string, { original: string; alternate: string }> = {
      settings: { original: 'settings.json', alternate: 'Settings.json' },
      departments: { original: 'departments-config.json', alternate: 'Departments-Config.json' },
    };
    const { original, alternate } = cases[target];
    await fsp.rename(path.join(store.root, original), path.join(store.root, alternate));
    const beforeBytes = await readFile(path.join(store.root, alternate));
    const originalRename = fsp.rename;
    const originalSetActive = store.setActive.bind(store);
    if (target === 'departments') {
      store.setActive = async () => { throw new Error('injected active failure'); };
    } else {
      (fsp as any).rename = async (from: unknown, to: unknown) => {
        if (String(to).endsWith('departments-config.json')) {
          throw Object.assign(new Error('injected departments failure'), { code: 'EIO' });
        }
        return (originalRename as any)(from, to);
      };
    }
    try {
      await assert.rejects(store.importBackup({
        ...(target === 'settings' ? { settings: { ...(await store.getSettings()), coordinatorProvider: 'opencode' } } : {}),
        departmentsConfig: { hidden: ['spelling'] },
        ...(target === 'departments' ? { activeProfile: profile } : {}),
      }));
    } finally {
      (fsp as any).rename = originalRename;
      store.setActive = originalSetActive;
    }
    const names = await fsp.readdir(store.root);
    assert.equal(names.includes(alternate), true, `${target}: the original directory-entry spelling is restored`);
    assert.equal(Buffer.compare(await readFile(path.join(store.root, alternate)), beforeBytes), 0,
      `${target}: exact bytes are restored`);
  }
});

test('P3-14 A4: active rollback restores the original active spelling', async () => {
  if (process.platform !== 'win32') return;
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Active spelling', {}));
  await store.setActive(profile);
  const alternate = path.join(store.root, 'Active-Profile.json');
  await fsp.rename(path.join(store.root, 'active-profile.json'), alternate);
  const bytes = await readFile(alternate);
  const restored = await (store as any).rollbackProfileWrite({
    targetFile: alternate,
    targetOriginalFile: alternate,
    targetSnapshot: bytes,
    removed: [],
    activeFile: path.join(store.root, 'active-profile.json'),
    activeOriginalFile: alternate,
    activeSnapshot: bytes,
  });
  assert.equal(restored, true);
  const names = await fsp.readdir(store.root);
  assert.equal(names.includes('Active-Profile.json'), true, 'the original active spelling is restored');
  assert.equal(Buffer.compare(await readFile(alternate), bytes), 0);
});

test('P3-14 A1-R5a: import rollback restores the original active entry after a failed active publish', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Active rollback original', {}));
  await store.setActive(profile);
  const originalName = process.platform === 'win32' ? 'Active-Profile.json' : 'active-profile.json';
  if (originalName !== 'active-profile.json') {
    await fsp.rename(path.join(store.root, 'active-profile.json'), path.join(store.root, originalName));
  }
  const originalBytes = await readFile(path.join(store.root, originalName));
  const originalEntries = (await fsp.readdir(store.root))
    .filter((name) => name.toLowerCase() === 'active-profile.json');
  assert.deepEqual(originalEntries, [originalName], 'the fixture has one active entry in the original spelling');

  const replacement = { ...profile, name: 'Active rollback replacement' };
  const activeBefore = await store.activeProfile();
  const payload = {
    profiles: [replacement],
    activeProfile: { ...activeBefore!, name: replacement.name, savedAt: replacement.savedAt },
  };
  const activeFile = path.join(store.root, 'active-profile.json');
  const originalRename = fsp.rename;
  let activeFaultFired = false;
  let publishedBytes: Buffer | null = null;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    await (originalRename as any)(from, to);
    if (!activeFaultFired && String(to) === activeFile) {
      activeFaultFired = true;
      const publishedName = (await fsp.readdir(store.root))
        .find((name) => name.toLowerCase() === 'active-profile.json');
      assert.ok(publishedName, 'the active entry exists after the publish rename');
      publishedBytes = await readFile(path.join(store.root, publishedName));
      throw Object.assign(new Error('injected failure after the active publish rename'), { code: 'EIO' });
    }
  };
  try {
    await assert.rejects(
      store.importBackup(payload),
      /injected failure after the active publish rename/,
    );
  } finally {
    (fsp as any).rename = originalRename;
  }
  assert.equal(activeFaultFired, true, 'the active publish step reported failure after affecting its entry');
  assert.ok(publishedBytes, 'the replacement active profile was published before the failure');
  assert.notEqual(Buffer.compare(publishedBytes!, originalBytes), 0,
    'the forward active publication replaced the original bytes');
  assert.equal(JSON.parse((publishedBytes as Buffer).toString('utf8')).name, replacement.name,
    'the forward active publication carried the replacement revision');
  const entries = (await fsp.readdir(store.root))
    .filter((name) => name.toLowerCase() === 'active-profile.json');
  assert.deepEqual(entries, [originalName], 'the original directory-entry spelling is restored');
  assert.equal(Buffer.compare(await readFile(path.join(store.root, originalName)), originalBytes), 0,
    'the original active entry bytes are restored');
  assert.equal((await store.activeProfile())?.name, profile.name,
    'the active profile read after rollback is the original revision');
});

test('P3-14 A1-R6a: a persistent pre-replacement active EIO preserves the intact original entry', async () => {
  for (const branch of ['explicit', 'implicit'] as const) {
    const store = await tempStore();
    const profile = await saveProfileForFixture(store, defaultProfile(`Pre replacement ${branch}`, {}));
    await store.setActive(profile);
    const originalName = process.platform === 'win32' ? 'Active-Profile.json' : 'active-profile.json';
    if (originalName !== 'active-profile.json') {
      await fsp.rename(path.join(store.root, 'active-profile.json'), path.join(store.root, originalName));
    }
    const originalBytes = await readFile(path.join(store.root, originalName));
    const originalEntries = (await fsp.readdir(store.root))
      .filter((name) => name.toLowerCase() === 'active-profile.json');
    assert.deepEqual(originalEntries, [originalName], `${branch}: the fixture has one active entry`);

    const replacement = { ...profile, name: `Pre replacement ${branch} replacement` };
    const activeBefore = await store.activeProfile();
    const payload = branch === 'explicit'
      ? {
        profiles: [replacement],
        activeProfile: { ...activeBefore!, name: replacement.name, savedAt: replacement.savedAt },
      }
      : { profiles: [replacement] };
    const before = await captureStoreBytes(store);
    const activeFile = path.join(store.root, 'active-profile.json');
    const originalRename = fsp.rename;
    let activeRenameAttempts = 0;
    (fsp as any).rename = async (from: unknown, to: unknown) => {
      if (String(to).toLowerCase() === activeFile.toLowerCase()) {
        activeRenameAttempts += 1;
        throw Object.assign(
          new Error(`injected persistent EIO before the ${branch} active replace`),
          { code: 'EIO' },
        );
      }
      return (originalRename as any)(from, to);
    };
    try {
      await assert.rejects(store.importBackup(payload), (error: unknown) => {
        assert.equal(error instanceof ImportRollbackError, false,
          `${branch}: nothing changed, so rollback reports no spurious failure`);
        assert.match((error as Error).message, new RegExp(`persistent EIO before the ${branch} active replace`));
        return true;
      });
    } finally {
      (fsp as any).rename = originalRename;
    }
    assert.equal(activeRenameAttempts, 1,
      `${branch}: activation was attempted once and rollback did not try to rewrite the intact entry`);
    const entries = (await fsp.readdir(store.root))
      .filter((name) => name.toLowerCase() === 'active-profile.json');
    assert.deepEqual(entries, [originalName], `${branch}: the original directory-entry spelling remains`);
    assert.equal(Buffer.compare(await readFile(path.join(store.root, originalName)), originalBytes), 0,
      `${branch}: the exact original active bytes remain`);
    assertSameStoreBytes(before, await captureStoreBytes(store), branch);
    assert.equal((await store.activeProfile())?.name, profile.name,
      `${branch}: the original active revision is still readable`);
  }
});

test('P3-14 A4: save rollback restores a case-alias overwrite under the original spelling', async () => {
  if (process.platform !== 'win32') return;
  const store = await tempStore();
  const profile = defaultProfile('Case Save', {});
  profile.id = 'abc123de-5555-4abc-8def-555555555555';
  const originalFile = path.join(store.root, 'profiles', 'Case-Save-abc123de.json');
  await fsp.mkdir(path.join(store.root, 'profiles'), { recursive: true });
  const originalBytes = Buffer.from(JSON.stringify(profile, null, 2), 'utf8');
  await writeFile(originalFile, originalBytes);
  await store.setActive(profile);
  const originalSetActive = store.setActive.bind(store);
  store.setActive = async () => { throw new Error('injected active refresh failure'); };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...profile, name: 'case save' }), /injected active refresh failure/);
  } finally {
    store.setActive = originalSetActive;
  }
  const names = (await fsp.readdir(path.join(store.root, 'profiles'))).sort();
  assert.deepEqual(names, ['Case-Save-abc123de.json'], 'the original profile filename spelling is restored');
  assert.equal(Buffer.compare(await readFile(originalFile), originalBytes), 0);
});

test('P3-14 R14-M1: a persistent pre-replacement EIO on a case-alias save target preserves both before-images', async () => {
  if (process.platform !== 'win32') return;
  for (const branch of ['target', 'active'] as const) {
    const store = await tempStore();
    const profile = defaultProfile(`Case Alias ${branch}`, {});
    profile.id = branch === 'target'
      ? 'def45678-6666-4abc-8def-666666666666'
      : 'def45678-7777-4abc-8def-777777777777';
    const profilesDir = path.join(store.root, 'profiles');
    await fsp.mkdir(profilesDir, { recursive: true });
    const originalProfileFile = path.join(profilesDir, `Case-Alias-${branch}-${profile.id.slice(0, 8)}.json`);
    const originalProfileBytes = Buffer.from(JSON.stringify(profile, null, 2), 'utf8');
    await writeFile(originalProfileFile, originalProfileBytes);
    await store.setActive(profile);
    const originalActiveFile = path.join(store.root, 'Active-Profile.json');
    await fsp.rename(path.join(store.root, 'active-profile.json'), originalActiveFile);
    const originalActiveBytes = await readFile(originalActiveFile);
    const originalEntries = (await fsp.readdir(store.root))
      .filter((name) => name.toLowerCase() === 'active-profile.json');
    assert.deepEqual(originalEntries, ['Active-Profile.json'], `${branch}: the fixture has one active entry`);

    const before = await captureStoreBytes(store);
    const replacement = { ...profile, name: `case alias ${branch}` };
    const faultDest = branch === 'target'
      ? path.join(profilesDir, `case-alias-${branch}-${profile.id.slice(0, 8)}.json`)
      : path.join(store.root, 'active-profile.json');
    const originalRename = fsp.rename;
    let faultAttempts = 0;
    (fsp as any).rename = async (from: unknown, to: unknown) => {
      if (String(to).toLowerCase() === faultDest.toLowerCase()) {
        faultAttempts += 1;
        throw Object.assign(
          new Error(`injected persistent EIO before the ${branch} replace`),
          { code: 'EIO' },
        );
      }
      return (originalRename as any)(from, to);
    };
    try {
      await assert.rejects(saveProfileForFixture(store, replacement), (error: unknown) => {
        assert.equal(error instanceof ProfileRollbackError, false,
          `${branch}: every before-image is intact, so rollback reports no spurious failure`);
        assert.match((error as Error).message, new RegExp(`persistent EIO before the ${branch} replace`));
        return true;
      });
    } finally {
      (fsp as any).rename = originalRename;
    }
    assert.equal(faultAttempts, 1,
      `${branch}: the forward replace was attempted once and rollback did not rewrite an intact entry`);
    const entries = (await fsp.readdir(store.root))
      .filter((name) => name.toLowerCase() === 'active-profile.json');
    assert.deepEqual(entries, ['Active-Profile.json'], `${branch}: the original active spelling remains`);
    const profileNames = (await fsp.readdir(profilesDir))
      .filter((name) => name.toLowerCase().endsWith('.json'));
    assert.deepEqual(profileNames, [path.basename(originalProfileFile)],
      `${branch}: the original profile entry spelling remains`);
    assert.equal(Buffer.compare(await readFile(originalProfileFile), originalProfileBytes), 0,
      `${branch}: the exact original profile bytes remain`);
    assert.equal(Buffer.compare(await readFile(originalActiveFile), originalActiveBytes), 0,
      `${branch}: the exact original active bytes remain`);
    assertSameStoreBytes(before, await captureStoreBytes(store), branch);
    assert.equal((await store.activeProfile())?.name, profile.name,
      `${branch}: the original active revision is still readable`);
  }
});

test('P3-14 R14-M1 FIX3: either alias restore phase keeps an exact readable recovery copy', async () => {
  if (process.platform !== 'win32') return;
  for (const branch of ['target', 'active'] as const) {
    for (const phase of ['publish', 'spelling'] as const) {
      const store = await tempStore();
      const profile = defaultProfile(`Case Alias ${branch}`, {});
      profile.id = branch === 'target'
        ? 'def45678-9999-4abc-8def-999999999999'
        : 'def45678-aaaa-4abc-8def-aaaaaaaaaaaa';
      const profilesDir = path.join(store.root, 'profiles');
      await fsp.mkdir(profilesDir, { recursive: true });
      const originalProfileFile = path.join(profilesDir, `Case-Alias-${branch}-${profile.id.slice(0, 8)}.json`);
      const targetAliasFile = path.join(profilesDir, `case-alias-${branch}-${profile.id.slice(0, 8)}.json`);
      const originalActiveFile = path.join(store.root, 'Active-Profile.json');
      const activeAliasFile = path.join(store.root, 'active-profile.json');
      const targetRecovery = `${originalProfileFile}.rollback-recovery`;
      const activeRecovery = `${originalActiveFile}.rollback-recovery`;
      const originalProfileBytes = Buffer.from(JSON.stringify(profile, null, 2), 'utf8');
      await writeFile(originalProfileFile, originalProfileBytes);
      // FIX4 low finding: a removable same-ID sibling proves the independent
      // sibling restore write is reached after a target failure.
      const siblingFile = path.join(profilesDir, `Sibling-${branch}-${profile.id.slice(0, 8)}.json`);
      const siblingBytes = Buffer.from(JSON.stringify({ ...profile, name: `Sibling ${branch}` }, null, 2), 'utf8');
      await writeFile(siblingFile, siblingBytes);
      await store.setActive(profile);
      await fsp.rename(activeAliasFile, originalActiveFile);
      const originalActiveBytes = await readFile(originalActiveFile);
      const rootBaseline = (await fsp.readdir(store.root)).sort();
      const profilesBaseline = (await fsp.readdir(profilesDir)).sort();
      const where = `${branch}/${phase}`;

      // The forward save publishes the changed target under the case alias,
      // removes the same-ID sibling, changes the active entry and then fails on
      // the active refresh.
      const originalSetActive = store.setActive.bind(store);
      const originalAtomicWriteRaw = (store as any).atomicWriteBytes;
      const originalAtomicWrite = originalAtomicWriteRaw.bind(store);
      const originalRename = fsp.rename;
      let targetRestoreWrites = 0;
      let activeRestoreWrites = 0;
      let siblingRestoreWrites = 0;
      (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
        const target = String(file);
        if (target === targetAliasFile && Buffer.compare(data, originalProfileBytes) === 0) targetRestoreWrites += 1;
        if (target === activeAliasFile && Buffer.compare(data, originalActiveBytes) === 0) activeRestoreWrites += 1;
        if (target === siblingFile && Buffer.compare(data, siblingBytes) === 0) siblingRestoreWrites += 1;
        return originalAtomicWrite(file, data);
      };
      let faultArmed = false;
      let faultAttempts = 0;
      const faultDest = branch === 'target'
        ? (phase === 'publish' ? targetAliasFile : originalProfileFile)
        : (phase === 'publish' ? activeAliasFile : originalActiveFile);
      (fsp as any).rename = async (from: unknown, to: unknown) => {
        if (faultArmed && String(to) === faultDest) {
          faultAttempts += 1;
          throw Object.assign(new Error(`injected ${branch} ${phase} failure`), { code: 'EIO' });
        }
        return (originalRename as any)(from, to);
      };
      store.setActive = async () => {
        // FIX4 low finding: change active bytes in every case, including a
        // target failure, so the independent active restore cannot pass
        // through the already-original shortcut.
        const raw = JSON.parse(await readFile(activeAliasFile, 'utf8'));
        await originalAtomicWrite(activeAliasFile, Buffer.from(JSON.stringify({
          ...raw,
          savedAt: branch === 'target' ? '2000-02-01T00:00:00.000Z' : '2000-02-02T00:00:00.000Z',
        }, null, 2)));
        faultArmed = true;
        throw new Error('injected active refresh failure');
      };
      try {
        await assert.rejects(saveProfileForFixture(store, { ...profile, name: `case alias ${branch}` }), (error: unknown) => {
          assert.ok(error instanceof ProfileRollbackError, `${where}: the partial rollback is reported truthfully`);
          assert.equal((error as Error).message, 'PROFILE_ROLLBACK_FAILED', `${where}: the report is bounded`);
          assert.equal((error as Error).message.includes(profilesDir), false, `${where}: the report carries no path`);
          return true;
        });
      } finally {
        (fsp as any).rename = originalRename;
        store.setActive = originalSetActive;
        (store as any).atomicWriteBytes = originalAtomicWriteRaw;
      }
      assert.equal(faultAttempts, 1, `${where}: exactly one restore phase was injected`);
      assert.equal(targetRestoreWrites, 1, `${where}: the target restore write was reached`);
      assert.equal(activeRestoreWrites, 1, `${where}: the active restore write was reached independently`);
      assert.equal(siblingRestoreWrites, 1, `${where}: the removed same-ID sibling restore write was reached`);

      // Unfiltered inventories: no hidden temp file and no deleted before-image.
      const rootEntries = (await fsp.readdir(store.root)).sort();
      const profileEntries = (await fsp.readdir(profilesDir)).sort();
      const expectedRoot = [...rootBaseline];
      const expectedProfiles = [...profilesBaseline];
      const targetFailed = branch === 'target';
      const activeFailed = branch === 'active';
      if (targetFailed) {
        expectedProfiles.splice(expectedProfiles.indexOf(path.basename(originalProfileFile)), 1,
          path.basename(targetAliasFile), path.basename(targetRecovery));
        expectedProfiles.sort();
      }
      if (activeFailed) {
        expectedRoot.splice(expectedRoot.indexOf(path.basename(originalActiveFile)), 1,
          path.basename(activeAliasFile), path.basename(activeRecovery));
        expectedRoot.sort();
      }
      assert.deepEqual(profileEntries, expectedProfiles, `${where}: unfiltered profiles inventory`);
      assert.deepEqual(rootEntries, expectedRoot, `${where}: unfiltered store-root inventory`);
      assert.equal([...rootEntries, ...profileEntries].some((name) => name.endsWith('.tmp')), false,
        `${where}: no unexpected temp file survived`);
      assert.equal(profileEntries.includes(path.basename(siblingFile)), true,
        `${where}: the removed same-ID sibling keeps its exact directory-entry spelling`);
      assert.equal(Buffer.compare(await readFile(siblingFile), siblingBytes), 0,
        `${where}: the removed same-ID sibling keeps its exact before-image`);

      // The exact recovery copy is readable across either failed phase.
      if (targetFailed) {
        assert.equal(Buffer.compare(await readFile(targetRecovery), originalProfileBytes), 0,
          `${where}: the exact profile before-image is readable in the recovery copy`);
      } else {
        assert.equal(profileEntries.includes(path.basename(targetRecovery)), false,
          `${where}: a completed restore removes its recovery copy`);
      }
      if (activeFailed) {
        assert.equal(Buffer.compare(await readFile(activeRecovery), originalActiveBytes), 0,
          `${where}: the exact active before-image is readable in the recovery copy`);
      } else {
        assert.equal(rootEntries.includes(path.basename(activeRecovery)), false,
          `${where}: a completed restore removes its recovery copy`);
      }

      // Exact live bytes for the injected entry and an exact readable revision.
      if (targetFailed) {
        const live = await readFile(targetAliasFile);
        assert.equal(profileEntries.includes(path.basename(targetAliasFile)), true,
          `${where}: the live target keeps the exact alias basename`);
        if (phase === 'spelling') {
          assert.equal(Buffer.compare(live, originalProfileBytes), 0,
            `${where}: the failed spelling phase keeps the exact before-image under the alias`);
        } else {
          assert.notEqual(Buffer.compare(live, originalProfileBytes), 0,
            `${where}: the failed publication phase leaves the forward bytes in place`);
          assert.equal((JSON.parse(live.toString('utf8')) as any).name, `case alias ${branch}`,
            `${where}: the forward bytes are the changed save`);
        }
      } else {
        assert.equal(Buffer.compare(await readFile(originalProfileFile), originalProfileBytes), 0,
          `${where}: an independent completed target restore keeps the exact before-image`);
      }
      if (activeFailed) {
        const live = await readFile(activeAliasFile);
        assert.equal(rootEntries.includes(path.basename(activeAliasFile)), true,
          `${where}: the live active keeps the exact alias basename`);
        if (phase === 'spelling') {
          assert.equal(Buffer.compare(live, originalActiveBytes), 0,
            `${where}: the failed spelling phase keeps the exact active before-image under the alias`);
        } else {
          assert.equal((JSON.parse(live.toString('utf8')) as any).savedAt, '2000-02-02T00:00:00.000Z',
            `${where}: the failed publication phase leaves the changed active bytes in place`);
        }
      } else {
        assert.equal(Buffer.compare(await readFile(originalActiveFile), originalActiveBytes), 0,
          `${where}: an independent completed active restore keeps the exact before-image`);
      }
      const readable = await store.activeProfile();
      assert.equal(readable?.id, profile.id, `${where}: the active revision id stays readable`);
      assert.equal(readable?.name, profile.name, `${where}: the active revision name stays readable`);
      const listed = await store.listProfiles();
      assert.equal(listed.length, 2, `${where}: the published revision and the restored same-ID sibling are readable`);
      assert.equal(listed.every((entry) => entry.id === profile.id), true,
        `${where}: every readable revision still belongs to the same profile id`);
    }
  }
});

test('P3-14 R14-M1 FIX5: a long Unicode fallback keeps every recovery temp name within 255 UTF-8 bytes', async () => {
  const store = await tempStore();
  const id = 'fedcba98-7654-4321-8abc-def012345678';
  // 64 three-byte BMP letters fill the 64 UTF-16-unit slug with 192 UTF-8
  // bytes. The full-ID fallback name is 234 bytes and its recovery sidecar is
  // 252 bytes, so `<sidecar>.<hex>.tmp` would be 269 bytes without a bounded
  // temp-name fallback.
  const longName = 'あ'.repeat(64);
  const shortName = `${longName}-${id.slice(0, 8)}.json`;
  const fullName = `${longName}-${id}.json`;
  assert.equal(Buffer.byteLength(longName, 'utf8'), 192);
  assert.equal(Buffer.byteLength(fullName, 'utf8'), 234);
  const profilesDir = path.join(store.root, 'profiles');
  const profileFile = path.join(profilesDir, fullName);
  const recoveryFile = `${profileFile}.rollback-recovery`;
  assert.equal(Buffer.byteLength(path.basename(recoveryFile), 'utf8'), 252);
  const activeRecovery = `${path.join(store.root, 'active-profile.json')}.rollback-recovery`;

  // A foreign profile owns the short slug name, forcing the full-ID fallback.
  const foreign = defaultProfile('Foreign short owner', {});
  foreign.id = '11111111-2222-4333-8444-555555555555';
  await writeFile(path.join(profilesDir, shortName), JSON.stringify(foreign, null, 2));
  const profile = defaultProfile(longName, {});
  profile.id = id;
  const saved = await saveProfileForFixture(store, profile);
  await store.setActive(saved);
  assert.equal((await fsp.readdir(profilesDir)).includes(fullName), true, 'the save used the full-ID fallback name');
  const originalProfileBytes = await readFile(profileFile);
  const activeFile = path.join(store.root, 'active-profile.json');
  const originalActiveBytes = await readFile(activeFile);
  const changedActive = Buffer.from(JSON.stringify({
    ...JSON.parse(originalActiveBytes.toString('utf8')),
    savedAt: '2000-06-01T00:00:00.000Z',
  }, null, 2), 'utf8');

  const tempNames: string[] = [];
  const originalWriteFile = fsp.writeFile;
  (fsp as any).writeFile = async (target: unknown, ...rest: any[]) => {
    if ((rest[1] as { flag?: string } | undefined)?.flag === 'wx' && String(target).endsWith('.tmp')) {
      tempNames.push(String(target));
    }
    return (originalWriteFile as any)(target, ...rest);
  };
  const originalSetActive = store.setActive.bind(store);
  const originalAtomicWriteRaw = (store as any).atomicWriteBytes;
  const originalAtomicWrite = originalAtomicWriteRaw.bind(store);
  store.setActive = async () => {
    await originalAtomicWrite(activeFile, changedActive);
    throw new Error('injected active refresh failure');
  };
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file) === activeFile && Buffer.compare(data, originalActiveBytes) === 0) {
      throw new Error('injected active restore failure');
    }
    return originalAtomicWrite(file, data);
  };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...saved, name: longName }), (error: unknown) => {
      assert.ok(error instanceof ProfileRollbackError, 'the partial rollback is reported truthfully');
      assert.equal((error as Error).message, 'PROFILE_ROLLBACK_FAILED', 'the report is bounded');
      return true;
    });
  } finally {
    store.setActive = originalSetActive;
    (store as any).atomicWriteBytes = originalAtomicWriteRaw;
  }

  // The target restore finished byte-exactly and the failed active restore
  // keeps the exact active before-image in the readable recovery sidecar.
  assert.equal(Buffer.compare(await readFile(profileFile), originalProfileBytes), 0,
    'the target keeps its exact before-image');
  assert.equal(Buffer.compare(await readFile(activeRecovery), originalActiveBytes), 0,
    'the recovery sidecar keeps the exact active before-image');
  assert.equal([...(await fsp.readdir(profilesDir))].includes(path.basename(recoveryFile)), false,
    'the completed target restore removed its recovery sidecar');
  assert.equal(tempNames.length > 0, true, 'the save staged through atomic temp files');
  for (const name of tempNames) {
    assert.equal(Buffer.byteLength(path.basename(name), 'utf8') <= 255, true,
      `temp basename exceeds 255 UTF-8 bytes: ${path.basename(name)}`);
    assert.equal([profilesDir, store.root].includes(path.dirname(name)), true,
      'every temp stays in the directory of the file it replaces');
  }
  assert.equal(tempNames.some((name) => Buffer.byteLength(path.basename(name), 'utf8') === 255), true,
    'the long recovery sidecar used the bounded fallback temp name');
  assert.equal([...(await fsp.readdir(profilesDir)), ...(await fsp.readdir(store.root))]
    .some((name) => name.endsWith('.tmp')), false, 'the failed save left no temp file');

  // Cleanup/retry semantics: the pending exact copy refuses the next save and
  // is consumed only when an operator removes it; the retry then succeeds.
  await assert.rejects(saveProfileForFixture(store, { ...saved, name: longName }), (error: unknown) => {
    assert.ok(error instanceof ProfileRollbackError, 'the pending recovery is reported truthfully');
    assert.equal((error as Error).message, 'PROFILE_ROLLBACK_RECOVERY_PENDING', 'the refusal is bounded');
    return true;
  });
  assert.equal(Buffer.compare(await readFile(activeRecovery), originalActiveBytes), 0,
    'the refused retry preserves the exact active before-image');
  await fsp.rm(activeRecovery, { force: true });
  const retried = await saveProfileForFixture(store, { ...saved, name: longName });
  assert.equal(retried.id, id, 'the operator-resolved retry saves the profile');
  assert.equal([...(await fsp.readdir(profilesDir)), ...(await fsp.readdir(store.root))]
    .some((name) => name.endsWith('.tmp')), false, 'the successful retry left no temp file');

  // Temp-name collision: the exclusive create reports EEXIST, so the writer
  // chooses a fresh bounded name instead of publishing the failure or reusing
  // another writer's temp.
  const collisionTemps: string[] = [];
  let collisionInjected = false;
  (fsp as any).writeFile = async (target: unknown, ...rest: any[]) => {
    const isTemp = (rest[1] as { flag?: string } | undefined)?.flag === 'wx' && String(target).endsWith('.tmp');
    if (isTemp) collisionTemps.push(String(target));
    if (isTemp && !collisionInjected) {
      collisionInjected = true;
      throw Object.assign(new Error('injected temp-name collision'), { code: 'EEXIST' });
    }
    return (originalWriteFile as any)(target, ...rest);
  };
  try {
    const collided = await saveProfileForFixture(store, { ...saved, name: longName });
    assert.equal(collided.id, id, 'the save succeeds after a temp-name collision');
  } finally {
    (fsp as any).writeFile = originalWriteFile;
  }
  assert.equal(collisionInjected, true, 'the collision was injected');
  assert.equal(collisionTemps.length >= 2, true, 'a fresh temp name was attempted after EEXIST');
  assert.notEqual(collisionTemps[0], collisionTemps[1], 'the retry used a different temp name');
  for (const name of collisionTemps) {
    assert.equal(Buffer.byteLength(path.basename(name), 'utf8') <= 255, true,
      `collision temp basename exceeds 255 UTF-8 bytes: ${path.basename(name)}`);
  }
  assert.equal([...(await fsp.readdir(profilesDir)), ...(await fsp.readdir(store.root))]
    .some((name) => name.endsWith('.tmp')), false, 'the collision fallback left no temp file');
});

test('P3-14 A1: sibling snapshots are captured before the first write', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Sibling snapshot old', {}));
  const targetFile = path.join(
    store.root,
    'profiles',
    `${'Sibling snapshot new'.replace(/[^\p{L}\p{N}_-]+/gu, '-')}-${profile.id.slice(0, 8)}.json`,
  );
  const siblingFile = path.join(store.root, 'profiles', `sibling-${profile.id.slice(0, 8)}.json`);
  await writeFile(siblingFile, JSON.stringify(profile, null, 2));
  const before = await captureStoreBytes(store);
  const originalRead = pathContainment.readContainedFileBuffer;
  const originalRm = fsp.rm;
  (pathContainment as any).readContainedFileBuffer = async (root: string, target: string) => {
    if (String(target) === siblingFile) throw new PathContainmentError();
    return (originalRead as any)(root, target);
  };
  (fsp as any).rm = async (target: unknown, options?: unknown) => {
    // A pre-write snapshot failure never reaches the rollback that removes the
    // newly published target; a post-write capture does and cannot restore it.
    if (String(target) === targetFile) throw new Error('injected rollback failure');
    return (originalRm as any)(target, options);
  };
  try {
    await assert.rejects(saveProfileForFixture(store, { ...profile, name: 'Sibling snapshot new' }), PathContainmentError);
  } finally {
    (pathContainment as any).readContainedFileBuffer = originalRead;
    (fsp as any).rm = originalRm;
  }
  assertSameStoreBytes(before, await captureStoreBytes(store), 'sibling snapshot before write');
});

test('P3-14 L-C: backup export redacts a profile UUID embedded in a stored blocklist reason', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Reason uuid profile', {}));
  await store.setActive(profile);
  const opaqueId = `prof_${crypto.createHash('sha256').update(profile.id).digest('hex').slice(0, 8)}`;
  const mixedCaseId = profile.id.toUpperCase();
  const settings = await store.getSettings();
  await store.saveSettings({
    ...settings,
    globalBlocked: [{
      id: 'blk-reason-uuid',
      provider: 'x',
      model: '*',
      effort: '*',
      reason: `owner typed ${mixedCaseId} in the reason`,
    }],
  });
  // Keep the active snapshot's own globalBlocked copy carrying the same UUID.
  await store.setActive(profile);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  for (const [where, headers] of [
    ['PC', { cookie: desktop }],
    ['remote', remoteHeaders],
  ] as const) {
    const response = await fetch(`${base}/api/backup/export`, { headers });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const backup = JSON.parse(text) as any;
    assert.equal(text.toLowerCase().includes(profile.id.toLowerCase()), false,
      `${where} export never carries the profile UUID in free text`);
    assert.equal(backup.settings.globalBlocked[0].reason.includes(profile.id), false);
    assert.equal(backup.settings.globalBlocked[0].reason.includes(opaqueId), true,
      `${where} export uses the same opaque projection in the reason`);
    assert.equal(backup.activeProfile.globalBlocked[0].reason.includes(opaqueId), true,
      `${where} export redacts the active snapshot reason too`);
  }
});

test('P3-11 T-Low-2: any proxy marker header on loopback fails closed', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const port = portOf(base);
  // Every header the gate knows, pinned. The test iterates the exported list and
  // also asserts it equals this fixed set, so dropping one from `PROXY_HEADERS`
  // turns the guard red instead of passing with a smaller list.
  const expected: Record<string, string> = {
    'x-forwarded-for': '198.51.100.9',
    'x-forwarded-proto': 'https',
    'x-forwarded-host': 'node.invalid-tailnet.ts.net',
    'x-forwarded-server': 'proxy.internal',
    'x-original-forwarded-for': '198.51.100.9',
    'forwarded': 'for=198.51.100.9',
    'via': '1.1 proxy',
    'x-real-ip': '198.51.100.9',
    'true-client-ip': '198.51.100.9',
    'tailscale-user-login': 'owner@example.invalid',
    'tailscale-user-name': 'owner@example.invalid',
    'tailscale-user-profile-pic': 'https://example.invalid/pic',
    'tailscale-headers-info': 'profile',
    'tailscale-funnel-request': 'true',
    'cf-connecting-ip': '198.51.100.9',
    'cf-ray': '8f00000000000000-SIN',
    'cf-access-jwt-assertion': 'header.payload.signature',
  };
  assert.deepEqual([...PROXY_HEADERS].sort(), Object.keys(expected).sort(),
    'every proxied header the gate knows is pinned by this guard');
  for (const name of PROXY_HEADERS) {
    const value = expected[name];
    assert.ok(value, `the guard needs a sample value for ${name}`);
    const response = await rawRequest(port, 'GET', '/api/auth-state', { [name]: value });
    assert.equal(response.status, 403, `${name} must not be treated as the PC owner`);
    assert.equal((JSON.parse(response.body) as any).code, 'PROXY_FORBIDDEN', name);
  }
  const clean = await rawRequest(port, 'GET', '/api/auth-state', {});
  assert.equal(clean.status, 200, clean.body);
  assert.equal((JSON.parse(clean.body) as any).isLoopbackDirect, true,
    'a loopback request without any proxy marker is still the PC owner');
});

test('C7 remote state, settings saves and backup export omit all local source paths', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const desktop = { cookie };
  const phone = { ...proxyHeaders, cookie };
  const paths = Object.fromEntries(SOURCE_PATH_FIELDS.map((field) => [field, path.join(store.root, `${field}.json`)]));
  assert.equal((await post(base, '/api/settings', { ...paths, currentPassword: PASSWORD }, desktop)).status, 200);

  const created = await post(base, '/api/profiles/new', { name: 'Path test' }, desktop);
  assert.equal(created.status, 200);
  const { profile } = await created.json();
  assert.equal((await post(base, '/api/profiles', await withRevision(store, profile), desktop)).status, 200);
  assert.equal((await post(base, '/api/active', await withSelectionRevision(store, { id: profile.id }), desktop)).status, 200);

  const get = async (route: string, headers: Record<string, string>) => {
    const response = await fetch(`${base}${route}`, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const pcState = await get('/api/state', desktop);
  const pcBackup = await get('/api/backup/export', desktop);
  const state = await get('/api/state', phone);
  const backup = await get('/api/backup/export', phone);
  const saved = await post(base, '/api/settings', {}, phone);
  assert.equal(saved.status, 200);

  for (const settings of [state.settings, backup.settings, (await saved.json()).settings]) {
    for (const field of SOURCE_PATH_FIELDS) assert.equal(Object.hasOwn(settings, field), false);
    assert.equal(Object.hasOwn(settings, 'backup'), false, 'off-machine replies omit the whole backup section');
  }
  assert.equal(Object.hasOwn(pcState.settings, 'backup'), true);
  assert.equal(Object.hasOwn(pcBackup.settings, 'backup'), false, 'portable backup export omits the whole backup section');
  assert.equal(Object.hasOwn(state, 'dataDir'), false);
  assert.equal(Object.hasOwn(state.active, 'sources'), false);
  assert.equal(Object.hasOwn(backup.activeProfile, 'sources'), false);
  assert.ok(!JSON.stringify({ state, backup }).includes(JSON.stringify(store.root).slice(1, -1)));
  for (const field of SOURCE_PATH_FIELDS) {
    assert.equal(pcState.settings[field], paths[field]);
    assert.equal(pcBackup.settings[field], paths[field]);
  }
  assert.equal(pcState.active.sources.optionsPath, paths.optionsPath);
  assert.equal(pcBackup.activeProfile.sources.sundayLatestReadingPath, paths.sundayLatestReadingPath);

  const importResponse = await post(base, '/api/backup/import', backup, desktop);
  assert.equal(importResponse.status, 409);
  assert.equal((await importResponse.json()).code, 'RESTORE_DISABLED');
  const restored = await store.getSettings();
  for (const field of SOURCE_PATH_FIELDS) assert.equal(restored[field], paths[field]);
});
// ---------------------------------------------------------------------------
// Reviewer fix · backup export never carries credential material
// ---------------------------------------------------------------------------

test('GET /api/backup/export ไม่ส่ง passwordHash/passwordSalt', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const backup = await (await fetch(`${base}/api/backup/export`, { headers: { cookie } })).json();
  assert.equal('passwordHash' in (backup.settings || {}), false);
  assert.equal('passwordSalt' in (backup.settings || {}), false);
  assert.equal('devices' in backup, false);
  assert.equal('sessions' in backup, false);
});

// ---------------------------------------------------------------------------
// Part B r2 Fix #1 · import ของ backup ที่ export เองต้องไม่เปิด /api/setup กลับมา
// ---------------------------------------------------------------------------

test('restore ปิด: export → import ถูกปฏิเสธและไม่แตะรหัสผ่านเดิม (/api/setup ยังปิด)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const backup = await (await fetch(`${base}/api/backup/export`, { headers: { cookie } })).json();
  const imported = await post(base, '/api/backup/import', backup, { cookie });
  assert.equal(imported.status, 409);
  assert.equal((await imported.json()).code, 'RESTORE_DISABLED');

  const state = await (await fetch(`${base}/api/auth-state`)).json();
  assert.equal(state.needsSetup, false, '/api/setup ต้องไม่กลับมาเปิดหลัง import');
  assert.equal((await post(base, '/api/setup', { password: 'another-password-1' })).status, 409);
  assert.equal((await login(base, PASSWORD)).status, 200);
  assert.equal((await login(base, 'another-password-1')).status, 401);
});

// ---------------------------------------------------------------------------
// Later item 3 · malformed percent-encoding ต้องไม่กลายเป็น 500
// ---------------------------------------------------------------------------

test('cookie/URL param ที่ percent-encoding ผิดต้องไม่ทำให้เกิด 500', async () => {
  const store = await tempStore();
  const base = await start(store);
  const port = Number(new URL(base).port);
  await setupPassword(base);

  const authState = await rawRequest(port, 'GET', '/api/auth-state', { cookie: 'orca_session=%E0%A4%A' });
  assert.equal(authState.status, 200);
  assert.equal(JSON.parse(authState.body).authenticated, false);

  const badParam = await rawRequest(port, 'DELETE', '/api/devices/%E0%A4%A');
  assert.equal(badParam.status, 401, 'malformed path param ต้องถูกปฏิเสธด้วย 401 ก่อนถึง handler');
});

// ---------------------------------------------------------------------------
// H3-12 · Optional PC Password state matrix S1–S5 & remote never bypassed
// ---------------------------------------------------------------------------

test('H3-12 optional PC password S1-S5: PC loopback-bypass works only when OFF and healthy; remote is never bypassed', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });

  // S1: fresh install (hasPassword=false, requirePasswordOnPc=true)
  const s1Pc = await (await fetch(`${base}/api/auth-state`)).json();
  assert.equal(s1Pc.authenticated, false);
  assert.equal(s1Pc.needsSetup, true);
  assert.equal(s1Pc.hasPassword, false);
  assert.equal(s1Pc.requirePasswordOnPc, true);
  assert.equal(s1Pc.setupRequiredOnPc, true);

  // S2 -> S3: setup with requirePasswordOnPc: false
  const setupRes = await post(base, '/api/setup', { password: PASSWORD, requirePasswordOnPc: false });
  assert.equal(setupRes.status, 200);
  const setupBody = await setupRes.json();
  assert.equal(setupBody.requirePasswordOnPc, false);
  const pcCookie = (setupRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(pcCookie);

  // S3 on PC without cookie -> loopback-bypass
  const s3PcAuth = await (await fetch(`${base}/api/auth-state`)).json();
  assert.equal(s3PcAuth.authenticated, true);
  assert.equal(s3PcAuth.authMethod, 'loopback-bypass');
  assert.equal(s3PcAuth.requirePasswordOnPc, false);
  assert.equal(s3PcAuth.hasPassword, true);
  assert.equal((await fetch(`${base}/api/state`)).status, 200);

  // S3 via proxy without cookie -> NEVER bypassed, /api/auth-state returns only 4 minimal fields
  const s3RemoteAuth = await (await fetch(`${base}/api/auth-state`, { headers: proxyHeaders })).json();
  assert.deepEqual(Object.keys(s3RemoteAuth).sort(), ['authenticated', 'isLoopbackDirect', 'needsSetup', 'settingsError']);
  assert.equal(s3RemoteAuth.authenticated, false);
  assert.equal((await fetch(`${base}/api/state`, { headers: proxyHeaders })).status, 401);

  // S4: no password + requirePasswordOnPc=false + paired phone
  const phoneToken = await pairPhone(base, pcCookie, 'มือถือ S4');
  const rawSettings = JSON.parse(await readFile(path.join(store.root, 'settings.json'), 'utf8'));
  delete rawSettings.passwordHash;
  delete rawSettings.passwordSalt;
  rawSettings.auth = { requirePasswordOnPc: false };
  await writeFile(path.join(store.root, 'settings.json'), JSON.stringify(rawSettings, null, 2), 'utf8');

  const s4PcAuth = await (await fetch(`${base}/api/auth-state`)).json();
  assert.equal(s4PcAuth.authenticated, true);
  assert.equal(s4PcAuth.authMethod, 'loopback-bypass');
  assert.equal(s4PcAuth.hasPassword, false);
  assert.equal(s4PcAuth.needsSetup, false);
  assert.equal((await fetch(`${base}/api/state`)).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, authorization: `Bearer ${phoneToken}` } })).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers: proxyHeaders })).status, 401);
  assert.equal((await post(base, '/api/login', { password: PASSWORD }, proxyHeaders)).status, 401);

  // S5: corrupt settings.json after OFF -> fail-closed, NEVER loopback-bypass
  await writeFile(path.join(store.root, 'settings.json'), '{broken', 'utf8');
  const s5PcAuth = await (await fetch(`${base}/api/auth-state`)).json();
  assert.equal(s5PcAuth.authenticated, false);
  assert.equal(s5PcAuth.settingsError, true);
  assert.equal(s5PcAuth.needsSetup, false);
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await post(base, '/api/setup', { password: PASSWORD })).status, 503);
});

// ---------------------------------------------------------------------------
// H3-13 · PC Password OFF still enforces Gate 0–3 (anti-CSRF & anti-DNS-rebinding)
// ---------------------------------------------------------------------------

test('H3-13 requirePasswordOnPc=false still enforces Gate 0-3 (Host, Origin, Sec-Fetch-Site, Content-Type)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const port = Number(new URL(base).port);
  assert.equal((await post(base, '/api/setup', { password: PASSWORD, requirePasswordOnPc: false })).status, 200);

  // Confirm legitimate loopback-bypass works first
  assert.equal((await fetch(`${base}/api/state`)).status, 200);

  // (ก) Cross-origin POST /api/settings & /api/profiles
  const csrfPost = await rawRequest(port, 'POST', '/api/settings', {
    host: `127.0.0.1:${port}`,
    origin: 'https://evil.example',
    'sec-fetch-site': 'cross-site',
    'content-type': 'application/json',
  }, JSON.stringify({ coordinatorProvider: 'codex' }));
  assert.equal(csrfPost.status, 403);

  // (ข) Cross-origin GET /api/state (evil origin, null origin, same-site)
  const crossOriginHeaders: Array<Record<string, string>> = [
    { host: `127.0.0.1:${port}`, origin: 'https://evil.example' },
    { host: `127.0.0.1:${port}`, origin: 'null' },
    { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'same-site' },
  ];
  for (const headers of crossOriginHeaders) {
    const res = await rawRequest(port, 'GET', '/api/state', headers);
    assert.equal(res.status, 403, JSON.stringify(headers));
  }

  // (ค) DNS rebinding Host: evil.example:<port>
  for (const [method, route] of [
    ['GET', '/api/state'],
    ['POST', '/api/settings'],
    ['POST', '/api/pairing/create'],
    ['GET', '/'],
  ] as const) {
    const res = await rawRequest(port, method, route, {
      host: `evil.example:${port}`,
      'content-type': 'application/json',
    }, method === 'POST' ? '{}' : '');
    assert.equal(res.status, 403, `${method} ${route}`);
  }

  // (ง) Cross-host loopback (Host 127.0.0.1 vs Origin localhost)
  const crossLoopback = await rawRequest(port, 'GET', '/api/state', {
    host: `127.0.0.1:${port}`,
    origin: `http://localhost:${port}`,
  });
  assert.equal(crossLoopback.status, 403);

  // (จ) Local non-browser text/plain POST -> 415 at Gate 3
  const plainPost = await rawRequest(port, 'POST', '/api/settings', {
    host: `127.0.0.1:${port}`,
    'content-type': 'text/plain',
  }, JSON.stringify({ coordinatorProvider: 'codex' }));
  assert.equal(plainPost.status, 415);
});

// ---------------------------------------------------------------------------
// H3-14 · PC-only POST /api/auth/pc-policy, password confirmation & PC logout
// ---------------------------------------------------------------------------

test('H3-14 POST /api/auth/pc-policy is PC-only, rate-limited on OFF, and ON from bypass requires login', async () => {
  const store = await tempStore();
  const delays: number[] = [];
  const base = await start(store, { delay: async (ms) => { delays.push(ms); } });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'มือถือ H3-14');
  const remotePasswordLogin = await login(base, PASSWORD, proxyHeaders);
  assert.equal(remotePasswordLogin.status, 200);
  const remotePasswordCookie = (remotePasswordLogin.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(remotePasswordCookie);
  const phoneHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };

  // (ก) Remote paired phone -> 403 for both /api/auth/pc-policy and /api/settings { auth }
  assert.equal((await post(base, '/api/auth/pc-policy', { requirePasswordOnPc: false, currentPassword: PASSWORD }, phoneHeaders)).status, 403);
  assert.equal((await post(base, '/api/settings', { auth: { requirePasswordOnPc: false } }, phoneHeaders)).status, 403);

  // (ข) PC trying to change auth.requirePasswordOnPc via /api/settings -> 400
  assert.equal((await post(base, '/api/settings', { auth: { requirePasswordOnPc: false } }, { cookie: desktop })).status, 400);

  // (ค) Wrong currentPassword 5 times -> delays 1000/3000 + 429 Retry-After: 900
  const wrongStatuses: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    const res = await post(base, '/api/auth/pc-policy', {
      requirePasswordOnPc: false,
      currentPassword: 'wrong-password-1',
    }, { cookie: desktop });
    wrongStatuses.push(res.status);
    if (i === 4) assert.equal(Number(res.headers.get('retry-after')), 900);
  }
  assert.deepEqual(wrongStatuses, [400, 400, 400, 400, 429]);
  assert.deepEqual(delays, [1000, 3000]);

  // (ง) Fresh server: turn OFF with correct password -> logout allPasswordSessions revokes remote password session, returns pcAutoLoginActive: true
  const store2 = await tempStore();
  const base2 = await start(store2, { delay: async () => undefined });
  const pc2 = await setupPassword(base2);
  const remoteLogin2 = await login(base2, PASSWORD, proxyHeaders);
  assert.equal(remoteLogin2.status, 200);
  const remotePass2 = (remoteLogin2.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(remotePass2);
  const turnOff = await post(base2, '/api/auth/pc-policy', {
    requirePasswordOnPc: false,
    currentPassword: PASSWORD,
  }, { cookie: pc2 });
  assert.equal(turnOff.status, 200);
  assert.equal((await store2.getSettings()).auth.requirePasswordOnPc, false);

  const logoutAll = await post(base2, '/api/logout', { allPasswordSessions: true, currentPassword: PASSWORD }, { cookie: pc2 });
  assert.equal(logoutAll.status, 200);
  assert.equal((await logoutAll.json()).pcAutoLoginActive, true);
  assert.equal((await fetch(`${base2}/api/state`, { headers: { ...proxyHeaders, cookie: remotePass2 } })).status, 401);
  assert.equal((await fetch(`${base2}/api/state`)).status, 200, 'PC still enters via loopback-bypass');

  // (จ) Turn ON from loopback-bypass -> requiresLogin: true, no Set-Cookie, next PC /api/state is 401
  const turnOn = await post(base2, '/api/auth/pc-policy', { requirePasswordOnPc: true });
  assert.equal(turnOn.status, 200);
  assert.equal(turnOn.headers.get('set-cookie'), null, 'must not issue a session cookie');
  const turnOnBody = await turnOn.json();
  assert.equal(turnOnBody.requiresLogin, true);
  assert.equal((await fetch(`${base2}/api/state`)).status, 401);
  assert.equal((await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, cookie: remotePasswordCookie } })).status, 200);
});

test('Blocker 1: POST /api/auth/pc-policy rejects ON->OFF when no password exists (e.g. post-reset retained local device pass)', async () => {
  const store = await tempStore();
  const base = await start(store, { delay: async () => undefined });
  const desktop = await setupPassword(base);
  const localDeviceToken = await pairPhone(base, desktop, 'เครื่องนี้');

  // Reset password: passwordHash removed, requirePasswordOnPc restored to true, paired device retained
  const reset = await store.resetPassword({ trigger: 'tray-dialog', nowMs: 1_000_000 });
  assert.equal(reset.ok, true);
  assert.equal((await store.getSettings()).passwordHash, undefined);
  assert.equal((await store.getSettings()).auth.requirePasswordOnPc, true);

  // Retained device token can still authenticate on loopback, but MUST NOT turn PC password OFF without a password
  const attempt = await post(
    base,
    '/api/auth/pc-policy',
    { requirePasswordOnPc: false },
    { authorization: `Bearer ${localDeviceToken}` },
  );
  assert.equal(attempt.status, 400);
  const body = await attempt.json();
  assert.equal(body.code, 'PASSWORD_NOT_SET');
  assert.equal((await store.getSettings()).auth.requirePasswordOnPc, true);
});

// ---------------------------------------------------------------------------
// H3-15 · Zero HTTP Password Reset Surface
// ---------------------------------------------------------------------------

test('H3-15 no HTTP endpoint exists to reset the password (401 unauth remote, 404 auth/PC)', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'มือถือ H3-15');
  const hashBefore = (await store.getSettings()).passwordHash;

  const routes: Array<[string, string]> = [
    ['POST', '/api/reset-password'],
    ['POST', '/api/auth/reset'],
    ['DELETE', '/api/password'],
  ];
  for (const [method, route] of routes) {
    // (ก) Unauthenticated remote -> 401
    const remoteUnauth = await fetch(`${base}${route}`, {
      method,
      headers: { ...proxyHeaders, 'content-type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(remoteUnauth.status, 401, `remote unauth ${method} ${route}`);

    // (ข) Paired phone -> 404
    const phoneRes = await fetch(`${base}${route}`, {
      method,
      headers: { ...proxyHeaders, authorization: `Bearer ${phone}`, 'content-type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(phoneRes.status, 404, `phone ${method} ${route}`);

    // (ค) Authenticated PC -> 404
    const pcRes = await fetch(`${base}${route}`, {
      method,
      headers: { cookie: desktop, 'content-type': 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
    });
    assert.equal(pcRes.status, 404, `pc ${method} ${route}`);
  }

  // Also test under loopback-bypass -> 404
  assert.equal((await post(base, '/api/auth/pc-policy', { requirePasswordOnPc: false, currentPassword: PASSWORD }, { cookie: desktop })).status, 200);
  const bypassRes = await post(base, '/api/reset-password', {});
  assert.equal(bypassRes.status, 404);
  assert.equal((await store.getSettings()).passwordHash, hashBefore, 'passwordHash must remain untouched');
});

// ---------------------------------------------------------------------------
// Owner order + H4-6/H4-7 · Remote-access radio reflects active mode + PC policy UI
// ---------------------------------------------------------------------------

function renderSettingsTabWith(overrides: Record<string, any>): string {
  const context: any = { OrcaQR: { toSvg: () => '<svg></svg>' } };
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);
  const app = Object.assign(settingsTabApp(true), overrides);
  return context.OrcaSettingsPanel.render(app);
}

test('remote-access radio selects the active server mode on open, not preferredMode', () => {
  const checkedMode = (html: string): string | null => {
    const match = html.match(/<input type="radio" name="remoteMode" value="([^"]+)"[^>]*checked[^>]*>/);
    return match ? match[1] : null;
  };

  // Server mode is `off` while preferredMode is `tailscale-funnel`: `off` MUST be selected
  const offHtml = renderSettingsTabWith({
    ui: { selectedMode: null },
    remoteStatus: () => ({
      mode: 'off',
      preferredMode: 'tailscale-funnel',
      options: [
        { mode: 'tailscale-funnel', available: true, active: false },
        { mode: 'tailscale-serve', available: true, active: false },
        { mode: 'cloudflare-tunnel', available: false, active: false },
        { mode: 'off', available: true, active: true },
      ],
      port: 3000,
      tailscale: {},
      cloudflare: {},
    }),
  });
  assert.equal(checkedMode(offHtml), 'off', 'must select active mode off, not recommended tailscale-funnel');

  // Server mode is `tailscale-serve` while preferredMode is `tailscale-funnel`: `tailscale-serve` MUST be selected
  const serveHtml = renderSettingsTabWith({
    ui: { selectedMode: null },
    remoteStatus: () => ({
      mode: 'tailscale-serve',
      preferredMode: 'tailscale-funnel',
      activeUrl: 'https://test-node.example.ts.net',
      options: [
        { mode: 'tailscale-funnel', available: true, active: false },
        { mode: 'tailscale-serve', available: true, active: true },
        { mode: 'cloudflare-tunnel', available: false, active: false },
        { mode: 'off', available: true, active: false },
      ],
      port: 3000,
      tailscale: { installed: true, loggedIn: true },
      cloudflare: {},
    }),
  });
  assert.equal(checkedMode(serveHtml), 'tailscale-serve');
});

test('quota-policy advanced mode keeps unsaved draft values across the change re-render', () => {
  const context: any = { OrcaQR: { toSvg: () => '' } };
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);
  let html = '';
  const baseApp = settingsTabApp(true);
  const app: any = Object.assign(baseApp, {
    state: {
      settings: { ...baseApp.state.settings },
      quotaPolicy: {
        revision: 5,
        policy: {
          ...DEFAULT_QUOTA_POLICY,
          reserveFor: { mode: 'main', bots: [] },
        },
      },
      quota: {},
    },
    renderView: () => { html = context.OrcaSettingsPanel.render(app); },
  });

  const elements: any = {
    reserveFiveHour: { value: '55' },
    reserveWeekly: { value: '76' },
    stopFiveHour: { value: '91' },
    stopWeekly: { value: '96' },
    stopMonthly: { value: '99' },
    highFiveHour: { value: '51' },
    maxCacheAgeMinutes: { value: '20' },
    allowActive: { checked: false },
    allowMismatch: { checked: true },
    allowCoordinatorForWorkers: { checked: true },
    quotaMode: { value: 'main' },
    quotaCustomBots: { value: 'bot-a,bot-b' },
  };
  const form = { elements };
  const root: any = {};
  context.OrcaSettingsPanel.bind(root, app);
  const change = (mode: string) => {
    elements.quotaMode.value = mode;
    root.onchange({
      target: {
        value: mode,
        matches: (selector: string) => selector === '[data-quota-mode]',
        closest: () => form,
      },
    });
  };

  change('custom');
  assert.match(html, /<option value="custom" selected>/, 'the selected mode survives the re-render');
  assert.match(html, /name="quotaCustomBots"[^>]*value="bot-a,bot-b"/, 'the custom bot input renders its draft value');
  assert.match(html, /name="reserveFiveHour"[^>]*value="55"/, 'unsaved thresholds are preserved');
  assert.doesNotMatch(html, /name="allowActive"[^>]*checked/, 'unsaved toggles are preserved');

  change('allCoordinators');
  assert.match(html, /<option value="allCoordinators" selected>/);
  assert.doesNotMatch(html, /name="quotaCustomBots"/);
  assert.match(html, /name="reserveFiveHour"[^>]*value="55"/);
});

test('H4-6/H4-7 settings panel renders PC-only password policy toggle, S4 banner, reset guidance, and uses no secure-context-only APIs', () => {
  const pcHtml = renderSettingsTabWith({
    auth: { hasPassword: false, requirePasswordOnPc: false },
    state: {
      settings: {
        ...settingsTabApp(true).state.settings,
        auth: { requirePasswordOnPc: false },
      },
    },
  });
  assert.match(pcHtml, /data-pc-password-policy/);
  assert.doesNotMatch(pcHtml, /data-pc-password-policy[^>]*disabled/);
  assert.match(pcHtml, /data-setup-backup-password/);
  assert.match(pcHtml, /หยุดเซิร์ฟเวอร์ก่อน.*npm run reset-password/);
  assert.match(fs.readFileSync(path.resolve('public/app.js'), 'utf8'), /หยุดเซิร์ฟเวอร์ Orca Console ก่อน.*npm run reset-password/);

  const mobileHtml = renderSettingsTabWith({
    isLoopbackDirect: false,
    canManage: () => false,
    auth: { hasPassword: true, requirePasswordOnPc: true },
    state: {
      settings: {
        ...settingsTabApp(false).state.settings,
        auth: { requirePasswordOnPc: true },
      },
    },
  });
  assert.match(mobileHtml, /data-pc-password-policy[^>]*disabled/);
  assert.doesNotMatch(mobileHtml, /data-setup-backup-password/);

  // UI files must not reference secure-context-only browser APIs (plain HTTP loopback must work without them)
  for (const rel of [
    'public/app.js',
    'public/components/profile-editor-state.js',
    'public/components/settings-panel.js',
    'public/components/pairing-modal.js',
    'public/components/qr-svg.js',
    'public/index.html',
  ]) {
    const content = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.equal(content.includes('randomUUID'), false, `${rel} must not use crypto.randomUUID()`);
    assert.equal(content.includes('navigator.clipboard'), false, `${rel} must not use navigator.clipboard`);
    assert.equal(content.includes('crypto.subtle'), false, `${rel} must not use crypto.subtle`);
  }
});

test('Blocker 2 E2E: CLI refuses while startServerV2 is live (exit 6), succeeds after shutdown, and invalidates old session & pending pairing while keeping paired device', async () => {
  const store = await tempStore();
  await setRemoteMode(store, 'tailscale-funnel');
  const started = await startServerV2(store, {
    port: 0,
    publicDir: path.resolve('public'),
    cliRunner: createFakeRunner(),
    delay: async () => undefined,
  });
  // Register immediately: the offline reset CLI assertions below (and any setup
  // failure before the explicit shutdown) must not leave the first server
  // listening, because a live listener keeps this file process alive and the
  // runner never prints its summary.
  servers.push(started.server);
  const base = `http://127.0.0.1:${started.port}`;

  const desktopCookie = await setupPassword(base);
  const pairedPhoneToken = await pairPhone(base, desktopCookie, 'มือถือที่ต้องอยู่ต่อ');
  const pendingRes = await post(base, '/api/pairing/create', {}, { cookie: desktopCookie });
  assert.equal(pendingRes.status, 200);
  const { code: pendingCode } = await pendingRes.json();

  const cliPath = path.resolve('dist/reset-password-cli.js');
  const runCli = async () => {
    try {
      const out = await execFileAsync(process.execPath, [cliPath, '--yes-physical-confirm', '--json'], {
        env: { ...process.env, DATA_DIR: store.root, ORCA_CONSOLE_DATA_DIR: store.root },
        // A CLI that never returns must fail this test instead of holding the
        // test-file process open forever.
        timeout: 60_000,
      });
      return { code: 0, stdout: out.stdout };
    } catch (error: any) {
      // A timeout or signal is not an exit code. Collapsing it to 1 would hide
      // the hang behind the expected refusal assertion. The message is fixed
      // text: the signal, killed flag and command path never reach the output.
      if (error.killed || error.signal) {
        assert.fail('offline reset CLI timed out before its 60000 ms deadline');
      }
      if (typeof error.code !== 'number') {
        assert.fail(`offline reset CLI failed without an exit code: ${diagnosticErrorCode(error)}`);
      }
      return { code: error.code, stdout: String(error.stdout || '') };
    }
  };

  // While live server holds server.lock -> CLI refuses with exit 6
  const blocked = await runCli();
  assert.equal(blocked.code, 6);
  assert.equal(JSON.parse(blocked.stdout).code, 'BACKEND_RUNNING');

  // Stop server -> server.lock released -> CLI reset succeeds with exit 0
  await new Promise<void>((resolve) => started.server.close(() => resolve()));
  const reset = await runCli();
  assert.equal(reset.code, 0);

  // Restart server -> old password session is 401, old pending pairing is 401, paired phone is still 200
  const restarted = await startServerV2(store, {
    port: 0,
    publicDir: path.resolve('public'),
    cliRunner: createFakeRunner(),
    delay: async () => undefined,
  });
  servers.push(restarted.server);
  const base2 = `http://127.0.0.1:${restarted.port}`;

  assert.equal((await fetch(`${base2}/api/state`, { headers: { cookie: desktopCookie } })).status, 401);
  assert.equal((await post(base2, '/api/pairing/redeem', { code: pendingCode, deviceName: 'late' }, proxyHeaders)).status, 401);
  assert.equal(
    (await fetch(`${base2}/api/state`, { headers: { ...proxyHeaders, authorization: `Bearer ${pairedPhoneToken}` } })).status,
    200,
  );
});

test('Blocker 2 routes: DELETE /api/pairing/pending and POST /api/pairing/redeem fail closed with 500 when pairing deletion fails', async () => {
  const store = await tempStore();
  await setRemoteMode(store, 'tailscale-funnel');
  const started = await startServerV2(store, {
    port: 0,
    publicDir: path.resolve('public'),
    cliRunner: createFakeRunner(),
    delay: async () => undefined,
  });
  servers.push(started.server);
  const base = `http://127.0.0.1:${started.port}`;
  const desktopCookie = await setupPassword(base);
  const createRes = await post(base, '/api/pairing/create', {}, { cookie: desktopCookie });
  assert.equal(createRes.status, 200);
  const { code } = await createRes.json();

  const origUnlinkSync = (fs as any).unlinkSync;
  (fs as any).unlinkSync = (file: unknown) => {
    if (String(file).includes('pending-pairing.json')) {
      throw Object.assign(new Error('cannot remove pending pairing'), { code: 'EACCES' });
    }
    return origUnlinkSync(file);
  };
  try {
    const delRes = await fetch(`${base}/api/pairing/pending`, {
      method: 'DELETE',
      headers: { cookie: desktopCookie, origin: base },
    });
    assert.equal(delRes.status, 500, 'DELETE /api/pairing/pending must not report 200 when deletion fails');

    const redeemRes = await post(base, '/api/pairing/redeem', { code, deviceName: 'blocked-phone' }, proxyHeaders);
    assert.equal(redeemRes.status, 500, 'POST /api/pairing/redeem must fail closed when invalidation fails');
    assert.equal(redeemRes.headers.get('set-cookie'), null, 'no device cookie may be issued on failed invalidation');
    assert.equal(store.listPairedDevices().length, 0, 'no device pass may be saved when invalidation fails');
  } finally {
    (fs as any).unlinkSync = origUnlinkSync;
  }
});

test('narrow-screen CSS lets the department card header wrap instead of squeezing the title', () => {
  const css = fs.readFileSync(path.resolve('public/style.css'), 'utf8');
  const media = css.slice(css.indexOf('@media (max-width: 700px)'));
  assert.match(media, /\.dept-head\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(media, /\.dept-head \.dept-main\s*\{[^}]*flex:\s*1 1 100%/);
});

test('settings sections are numbered by visible order: web 1..4 without a gap, desktop keeps 1..5', () => {
  const nums = (html: string): string[] => [...html.matchAll(/<h2[^>]*>(\d+)\. ([^<]*)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(nums(renderSettingsTabWith({ isDesktop: () => false })), ['1', '2', '3', '4']);
  const desktopHtml = renderSettingsTabWith({
    isDesktop: () => true,
    desktopSettings: () => ({ autoStart: false }),
    desktopVersion: () => '2.0.0',
  });
  assert.deepEqual(nums(desktopHtml), ['1', '2', '3', '4', '5']);
  assert.match(desktopHtml, /<h2 id="winTitle">4\. โปรแกรม Windows/);
  assert.match(desktopHtml, /<h2 id="secTitle">5\. /);
  assert.match(renderSettingsTabWith({ isDesktop: () => false }), /<h2 id="secTitle">4\. /);
});

test('disable-PC-password dialog stays open on a rejected password, shows the error inline, clears and focuses the field', async () => {
  const context: any = { OrcaQR: { toSvg: () => '' } };
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);

  const input: any = { value: '', focused: 0, focus() { this.focused += 1; } };
  const classes = new Set<string>(['hidden']);
  const error: any = {
    textContent: '',
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) },
  };
  const dialog: any = {
    querySelector: (sel: string) => (sel === '[data-pc-policy-password]' ? input : sel === '[data-pc-policy-error]' ? error : null),
    querySelectorAll: () => [],
    setAttribute: () => {},
  };

  let modalOptions: any = null;
  let closed: any = null;
  let resolveModal: (v: any) => void = () => {};
  const policyCalls: Array<{ on: boolean; pw: string }> = [];
  let nextError: string | null = 'รหัสผ่านปัจจุบันไม่ถูกต้อง';
  const toasts: string[] = [];
  let renders = 0;
  const app: any = Object.assign(settingsTabApp(true), {
    modal: (options: any) => {
      modalOptions = options;
      return new Promise((resolve) => {
        resolveModal = resolve;
        options.onMount(dialog, { close: (v: any) => { closed = v; resolve(v); }, attempt: () => {} });
      });
    },
    setPcPasswordPolicy: async (on: boolean, pw: string, onError?: (m: string) => void) => {
      policyCalls.push({ on, pw });
      if (nextError) { onError!(nextError); return false; }
      return true;
    },
    toast: (m: string) => toasts.push(m),
    renderView: () => { renders += 1; },
  });

  const root: any = {};
  context.OrcaSettingsPanel.bind(root, app);
  const checkbox: any = { checked: false, matches: (sel: string) => sel === '[data-pc-password-policy]' };
  root.onchange({ target: checkbox });
  assert.ok(modalOptions, 'turning the policy off opens the confirm dialog');
  const flush = () => new Promise((r) => setImmediate(r));

  // wrong password -> dialog stays open (beforeClose returns false), inline error, field cleared + focused
  input.value = 'wrong';
  assert.equal(modalOptions.beforeClose('confirm', dialog), false);
  await flush();
  assert.deepEqual(policyCalls, [{ on: false, pw: 'wrong' }]);
  assert.equal(error.textContent, 'รหัสผ่านปัจจุบันไม่ถูกต้อง');
  assert.equal(classes.has('hidden'), false, 'error must be visible');
  assert.equal(input.value, '');
  assert.ok(input.focused >= 1);
  assert.equal(closed, null, 'dialog must not close on failure');
  assert.deepEqual(toasts, [], 'failure must not be a toast');
  assert.equal(renders, 0);

  // empty field -> inline validation, no request
  assert.equal(modalOptions.beforeClose('confirm', dialog), false);
  assert.equal(policyCalls.length, 1);
  assert.equal(error.textContent, 'กรุณากรอกรหัสผ่านปัจจุบัน');

  // lockout message is inline too
  nextError = 'ลองผิดหลายครั้งเกินไป กรุณารอ 15 นาที';
  input.value = 'again';
  assert.equal(modalOptions.beforeClose('confirm', dialog), false);
  await flush();
  assert.equal(error.textContent, nextError);
  assert.equal(closed, null);

  // correct password -> dialog closes after the server accepts
  nextError = null;
  input.value = 'right';
  assert.equal(modalOptions.beforeClose('confirm', dialog), false);
  await flush();
  assert.equal(closed, 'done');
  await flush();
  assert.equal(renders, 0, 'success path leaves rendering to setPcPasswordPolicy');
  void resolveModal;
});

test('disable-PC-password dialog cancel re-renders so the checkbox returns to checked', async () => {
  const context: any = { OrcaQR: { toSvg: () => '' } };
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);
  let renders = 0;
  const app: any = Object.assign(settingsTabApp(true), {
    modal: () => Promise.resolve(null),
    renderView: () => { renders += 1; },
  });
  const root: any = {};
  context.OrcaSettingsPanel.bind(root, app);
  root.onchange({ target: { checked: false, matches: (sel: string) => sel === '[data-pc-password-policy]' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(renders, 1);
});

test('disable-PC-password dialog cannot be dismissed while the request is pending; the switch ends in the server state', async () => {
  const context: any = { OrcaQR: { toSvg: () => '' } };
  vm.runInNewContext(fs.readFileSync(path.resolve('public/components/settings-panel.js'), 'utf8'), context);

  const input: any = { value: '', disabled: false, focus() {} };
  const submit: any = { disabled: false };
  const cancel: any = { disabled: false };
  const error: any = { textContent: '', classList: { add() {}, remove() {} } };
  const attrs: Record<string, string> = {};
  const dialog: any = {
    querySelector: (sel: string) => (sel === '[data-pc-policy-password]' ? input : sel === '[data-pc-policy-error]' ? error : null),
    querySelectorAll: () => [input, submit, cancel],
    setAttribute: (k: string, v: string) => { attrs[k] = v; },
  };

  let modalOptions: any = null;
  let closed: any = null;
  let resolveModal: (v: any) => void = () => {};
  let release: (ok: boolean) => void = () => {};
  let serverRequiresPassword = true; // the real (server) state
  let renders = 0;
  const app: any = Object.assign(settingsTabApp(true), {
    modal: (options: any) => {
      modalOptions = options;
      return new Promise((resolve) => {
        resolveModal = resolve;
        options.onMount(dialog, { close: (v: any) => { closed = v; resolve(v); }, attempt: () => {} });
      });
    },
    // deferred server response
    setPcPasswordPolicy: (on: boolean, _pw: string) => new Promise<boolean>((resolve) => {
      release = (ok) => { if (ok) serverRequiresPassword = on; resolve(ok); };
    }),
    toast: () => {},
    renderView: () => { renders += 1; },
  });
  const root: any = {};
  context.OrcaSettingsPanel.bind(root, app);
  const modalPromise: Promise<void> = (root.onchange({ target: { checked: false, matches: (s: string) => s === '[data-pc-password-policy]' } }), Promise.resolve());
  void modalPromise;
  const flush = () => new Promise((r) => setImmediate(r));

  input.value = 'right-password';
  assert.equal(modalOptions.beforeClose('confirm', dialog), false);
  assert.equal(input.disabled && submit.disabled && cancel.disabled, true, 'controls are disabled while pending');
  assert.equal(attrs['aria-busy'], 'true');

  // Cancel / X / Esc / backdrop all call beforeClose(null): must be refused while pending
  assert.equal(modalOptions.beforeClose(null, dialog), false, 'cancel is refused while pending');
  assert.equal(modalOptions.beforeClose('confirm', dialog), false, 'second submit is ignored');
  assert.equal(closed, null);
  assert.equal(serverRequiresPassword, true);

  // the delayed success arrives: dialog closes, state is the server's (OFF), no stale re-render
  release(true);
  await flush();
  assert.equal(closed, 'done');
  assert.equal(serverRequiresPassword, false);
  assert.equal(attrs['aria-busy'], 'false');
  assert.equal(input.disabled || submit.disabled || cancel.disabled, false, 'controls re-enabled afterwards');
  await flush();
  assert.equal(renders, 0, 'success re-render is done by setPcPasswordPolicy from server state');

  // after the request has finished, cancelling is allowed again (a fresh dialog, request fails)
  closed = null;
  root.onchange({ target: { checked: false, matches: (s: string) => s === '[data-pc-password-policy]' } });
  assert.equal(modalOptions.beforeClose(null, dialog), null, 'cancel works when idle');
  void resolveModal;
});

// ---------------------------------------------------------------------------
// P3 security fix round 4 (0a6ba59 recheck)
// ---------------------------------------------------------------------------

test('M1 read-only GETs never prune sessions.json or rewrite devices.json', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const deviceToken = await pairPhone(base, cookie, 'M1 phone');

  const sessionsFile = path.join(store.root, 'sessions.json');
  const sessions = JSON.parse(await readFile(sessionsFile, 'utf8'));
  sessions.sessions.push({
    tokenHash: crypto.createHash('sha256').update('expired-token').digest('hex'),
    createdAt: 0,
    expiresAt: 1,
    rememberMe: false,
    clientType: 'web',
    label: '',
  });
  await writeFile(sessionsFile, JSON.stringify(sessions, null, 2));

  const devicesFile = path.join(store.root, 'devices.json');
  const devices = JSON.parse(await readFile(devicesFile, 'utf8'));
  for (const device of devices.devices) device.lastUsedAt = '2000-01-01T00:00:00.000Z';
  await writeFile(devicesFile, JSON.stringify(devices, null, 2));

  const beforeSessions = await readFile(sessionsFile, 'utf8');
  const beforeDevices = await readFile(devicesFile, 'utf8');

  const routes = [
    '/api/quota-policy',
    '/api/state',
    '/api/quota',
    '/api/devices',
    '/api/health',
    '/api/oabc/snapshot',
    '/api/remote-access',
    '/api/departments',
  ];
  for (const route of routes) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } });
    assert.equal(response.status, 200, `GET ${route}`);
    await response.text();
  }
  assert.equal(await readFile(sessionsFile, 'utf8'), beforeSessions, 'GET must not prune an expired session');
  assert.equal(await readFile(devicesFile, 'utf8'), beforeDevices, 'GET must not rewrite devices.json');

  for (const route of ['/api/state', '/api/quota-policy']) {
    const response = await fetch(`${base}${route}`, { headers: { authorization: `Bearer ${deviceToken}` } });
    assert.equal(response.status, 200, `device GET ${route}`);
    await response.text();
  }
  assert.equal(await readFile(sessionsFile, 'utf8'), beforeSessions);
  assert.equal(await readFile(devicesFile, 'utf8'), beforeDevices, 'a device GET must not update lastUsedAt');
});

test('M2 quota-policy and state never leak raw bot IDs, names or agent slugs', async () => {
  const store = await tempStore();
  const departmentsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(departmentsPath), { recursive: true });
  const raw = {
    botId: 'internal-bot-id-abc123',
    botName: 'internal-bot-name-xyz789',
    agent: 'private-agent-slug-42',
    deptKey: 'internal-dept-key-77',
    label: 'internal-dept-label-88',
    notes: 'internal-notes-token-99',
    providerNote: 'internal-provider-note-100',
    providerKey: 'internal-provider-key-101',
    modelId: 'internal-model-id-102',
    slugPattern: 'internal-slug-pattern-103',
    effort: 'internal-effort-104',
    selectedModel: 'internal-selected-model-105',
    selectedEffort: 'internal-selected-effort-106',
  };
  await writeFile(departmentsPath, JSON.stringify({
    optionsByProvider: {
      claude: {
        label: 'Claude',
        agentIds: ['claude'],
        models: [{ id: 'opus', efforts: ['high'] }],
      },
      [raw.providerKey]: {
        label: raw.label,
        agentIds: [raw.agent],
        note: raw.providerNote,
        models: [{
          id: raw.modelId,
          efforts: [raw.effort, 'high'],
          defaultEffort: raw.effort,
          slugPattern: raw.slugPattern,
          rawBotId: raw.botId,
          agent: raw.agent,
        }],
      },
    },
    departments: {
      [raw.deptKey]: {
        label: raw.label,
        bot: raw.botName,
        notes: raw.notes,
        selected: { agent: raw.agent, model: raw.selectedModel, effort: raw.selectedEffort },
        rawBotId: raw.botId,
      },
    },
  }));
  await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({
    version: 1,
    hidden: [raw.deptKey],
    overrides: { [raw.deptKey]: { label: 'Owner rename' } },
    custom: [{ key: 'qa-team', label: 'QA team', bot: raw.botName }],
    discoveredBotsCache: {
      fetchedAt: new Date().toISOString(),
      bots: [{ id: raw.botId, name: raw.botName, agent: raw.agent, paused: false, specialty: raw.agent }],
    },
  }));
  await store.saveSettings({ optionsPath: departmentsPath, coordinatorProvider: 'codex' });
  const bots = [{ id: raw.botId, name: raw.botName, agent: raw.agent, paused: false }];
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { cliRunner: runner });
  const cookie = await setupPassword(base);
  const phoneToken = await pairPhone(base, cookie, 'M2 phone');

  const written = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'edit',
    expectedRevision: 0,
    policy: { ...DEFAULT_QUOTA_POLICY, reserveFor: { mode: 'custom', bots: [raw.botId] } },
  });
  assert.equal(written.ok, true);

  const assertNoRaw = (text: string, where: string): void => {
    for (const [name, value] of Object.entries(raw)) {
      assert.equal(text.includes(value), false, `${where} must not echo a raw ${name}`);
    }
  };

  // Every authenticated GET route that could echo departments/options/quota
  // state, including the read-only snapshot and the public/unauthenticated
  // endpoints, is checked against the adversarial fixture.
  const routes = [
    '/api/health',
    '/api/auth-state',
    '/api/devices',
    '/api/remote-access',
    '/api/state',
    '/api/departments',
    '/api/quota',
    '/api/quota-policy',
    '/api/oabc/snapshot',
    '/api/backup/export',
  ];
  for (const route of routes) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } });
    assert.equal(response.status, 200, `GET ${route}`);
    const body = await response.text();
    // Direct loopback backup is the owner-only raw artifact; every other route
    // is a projected view.
    if (route !== '/api/backup/export') assertNoRaw(body, route);
    if (route === '/api/state') {
      const parsed = JSON.parse(body);
      for (const bot of parsed.quotaPolicy.liveCoordinators) assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
      for (const dept of parsed.departments.departments) {
        if (dept.bot) assert.match(dept.bot, /^Bot \(bot_[a-f0-9]{8}\)$/);
        if (dept.agent) assert.equal(dept.agent, 'agent');
        if (dept.key && dept.source !== 'custom') assert.match(dept.key, /^dept_[a-f0-9]{8}$/);
        assert.equal(dept.notes, '', 'Sunday department notes must not be echoed');
        if (dept.selected) {
          assert.match(dept.selected.model, /^model_[a-f0-9]{8}$/);
          assert.equal(dept.selected.effort, '');
        }
      }
      for (const bot of parsed.departments.config.discoveredBotsCache.bots) {
        assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
        assert.equal(bot.name, `Bot (${bot.id})`);
        assert.equal(bot.agent, 'agent');
      }
      for (const def of Object.values(parsed.options.departments) as any[]) {
        if (def.bot) assert.match(def.bot, /^Bot \(bot_[a-f0-9]{8}\)$/);
        assert.equal(def.selected.agent, 'agent');
        assert.match(def.selected.model, /^model_[a-f0-9]{8}$/);
        assert.equal(def.selected.effort, '');
        assert.equal(def.notes, '', 'options department notes must not be echoed');
      }
      const providerIds = Object.keys(parsed.options.optionsByProvider);
      assert.equal(providerIds.length, 2);
      assert.ok(providerIds.includes('claude'));
      for (const providerId of providerIds) {
        assert.ok(providerId === 'claude' || /^provider_[a-f0-9]{8}$/.test(providerId), providerId);
      }
      for (const provider of Object.values(parsed.options.optionsByProvider) as any[]) {
        assert.equal(Object.prototype.hasOwnProperty.call(provider, 'note'), false, 'provider note must be dropped');
        for (const agent of provider.agentIds || []) {
          assert.notEqual(agent, raw.agent);
          assert.ok(agent === 'agent' || agent === 'claude', agent);
        }
        for (const model of provider.models || []) {
          assert.equal(Object.prototype.hasOwnProperty.call(model, 'rawBotId'), false);
          assert.equal(Object.prototype.hasOwnProperty.call(model, 'agent'), false);
          assert.match(model.id, /^(?:opus|model_[a-f0-9]{8})$/, model.id);
          for (const effort of model.efforts || []) assert.equal(effort, 'high');
          assert.equal(Object.prototype.hasOwnProperty.call(model, 'defaultEffort'), false);
          assert.equal(Object.prototype.hasOwnProperty.call(model, 'slugPattern'), false);
        }
      }
    }
    if (route === '/api/quota-policy') {
      const parsed = JSON.parse(body);
      for (const bot of parsed.liveCoordinators) {
        assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
        assert.equal(bot.provider, 'Provider');
      }
      for (const bot of parsed.policy.reserveFor.bots) assert.match(bot, /^bot_[a-f0-9]{8}$/);
    }
  }

  // The live event stream carries only the fixed retry frame and snapshot
  // revision, never the fixture.
  const controller = new AbortController();
  const events = await fetch(`${base}/api/oabc/events`, { headers: { cookie }, signal: controller.signal });
  assert.equal(events.status, 200);
  const reader = events.body!.getReader();
  let firstFrameTimer: NodeJS.Timeout | undefined;
  try {
    // The first frame needs a deadline too: `reader.read()` alone can stay
    // pending forever, so `finally` would never run and the open stream would
    // keep the server from closing. Abort the request and name the missing
    // event instead of waiting for the runner's timeout.
    const firstChunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        firstFrameTimer = setTimeout(() => {
          controller.abort();
          reject(new Error('missing /api/oabc/events retry frame: the stream sent no first SSE frame within 5000 ms'));
        }, 5_000);
      }),
    ]);
    assertNoRaw(new TextDecoder().decode(firstChunk.value), '/api/oabc/events');
  } finally {
    // The cleanup must run even when an assertion above fails, or the open
    // stream keeps the server from closing and the file process from exiting.
    clearTimeout(firstFrameTimer);
    await reader.cancel().catch(() => undefined);
    controller.abort();
  }

  // A proxied/paired client only sees the redacted backup, including the
  // departments configuration (custom bot bindings and the bot cache).
  const remoteBackup = await fetch(`${base}/api/backup/export`, {
    headers: { ...proxyHeaders, authorization: `Bearer ${phoneToken}` },
  });
  assert.equal(remoteBackup.status, 200);
  const remoteBody = await remoteBackup.json();
  assertNoRaw(JSON.stringify(remoteBody), 'remote /api/backup/export');
  const remoteConfig = remoteBody.departmentsConfig;
  assert.ok(remoteConfig);
  for (const key of remoteConfig.hidden) assert.match(key, /^dept_[a-f0-9]{8}$/);
  for (const key of Object.keys(remoteConfig.overrides)) assert.match(key, /^dept_[a-f0-9]{8}$/);
  for (const entry of remoteConfig.custom) {
    // Owner-added custom keys are stable display identifiers (documented);
    // discovered/Sunday keys must be opaque.
    assert.ok(entry.key === 'qa-team' || /^dept_[a-f0-9]{8}$/.test(entry.key), entry.key);
    if (entry.bot) assert.match(entry.bot, /^Bot \(bot_[a-f0-9]{8}\)$/);
  }
  for (const bot of remoteConfig.discoveredBotsCache.bots) {
    assert.match(bot.id, /^bot_[a-f0-9]{8}$/);
    assert.equal(bot.name, `Bot (${bot.id})`);
  }

  // POST echo: an adversarial body that injects raw bot IDs/names/agents
  // through hidden keys, override keys, custom bindings and the cache must
  // return only the projected shape.
  const echo = await post(base, '/api/departments/config', {
    config: {
      version: 1,
      hidden: [raw.deptKey],
      overrides: { [raw.deptKey]: { label: 'Owner rename' } },
      custom: [{ key: raw.deptKey, label: 'Owner custom', bot: raw.botName }],
      discoveredBotsCache: {
        fetchedAt: new Date().toISOString(),
        bots: [{ id: raw.botId, name: raw.botName, agent: raw.agent, paused: false }],
      },
    },
  }, { cookie });
  assert.equal(echo.status, 200);
  assertNoRaw(await echo.text(), 'POST /api/departments/config');
  for (const route of ['/api/state', '/api/departments']) {
    const again = await fetch(`${base}${route}`, { headers: { cookie } });
    assert.equal(again.status, 200);
    assertNoRaw(await again.text(), `GET ${route} after POST`);
  }

  // Round-trip: the sanitized (opaque) custom selection saves back to the raw ID.
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const read = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
  const snapshot = await read.json();
  const saved = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(saved.status, 200);
  const stored = await store.readQuotaPolicy();
  assert.deepEqual(stored.policy?.reserveFor.bots, [raw.botId]);
});

test('M2 model id, selected model and slug pattern reject a grammar-valid numeric identifier', async () => {
  // The previous grammar accepted any numeric segment up to 12 digits, so this
  // raw identifier (and an 8-digit slug literal) serialized verbatim even
  // though it is exactly the kind of internal bot id the projection removes.
  const numericId = '123456789012';
  const store = await tempStore();
  const departmentsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(departmentsPath), { recursive: true });
  await writeFile(departmentsPath, JSON.stringify({
    optionsByProvider: {
      claude: {
        label: 'Claude',
        agentIds: ['claude'],
        models: [
          // Public model families stay readable (short version digits only).
          { id: 'gpt-4', efforts: ['high'], slugPattern: 'gpt-{effort}' },
          { id: 'claude-sonnet-4', efforts: ['low', 'high'], slugPattern: '{provider}-{model}-{effort}' },
          { id: 'o3-mini', efforts: ['medium'] },
          { id: 'ai21-jamba', efforts: ['low'] },
          // Off the public grammar: a pure numeric id, a long numeric suffix,
          // and a long numeric slug literal must all fall back or drop out.
          { id: numericId, efforts: ['high'], defaultEffort: 'high', slugPattern: `${numericId}-{effort}` },
          { id: `gpt-${numericId}`, efforts: ['high'], slugPattern: '12345678-{effort}' },
        ],
      },
    },
    departments: {
      numericDept: {
        label: 'Numeric dept',
        bot: 'Numeric bot',
        selected: { agent: 'claude', model: numericId, effort: 'high' },
      },
    },
  }));
  await store.saveSettings({ optionsPath: departmentsPath, coordinatorProvider: 'claude' });
  const base = await start(store);
  const cookie = await setupPassword(base);

  // Every GET that could echo the options/departments surface must not carry
  // the numeric identifier in any position (model id or selected model).
  const routes = [
    '/api/health',
    '/api/state',
    '/api/departments',
    '/api/oabc/snapshot',
    '/api/quota',
    '/api/quota-policy',
  ];
  for (const route of routes) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } });
    assert.equal(response.status, 200, `GET ${route}`);
    const body = await response.text();
    assert.equal(body.includes(numericId), false, `${route} must not echo the numeric identifier`);
  }

  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  const models: any[] = state.options.optionsByProvider.claude.models;
  assert.deepEqual(
    models.slice(0, 4).map((model) => model.id).sort(),
    ['ai21-jamba', 'claude-sonnet-4', 'gpt-4', 'o3-mini'],
  );
  for (const model of models.slice(4)) assert.match(model.id, /^model_[a-f0-9]{8}$/);
  // A public template is echoed; a rejected pattern is omitted entirely.
  assert.equal(models[0].slugPattern, 'gpt-{effort}');
  assert.equal(models[1].slugPattern, '{provider}-{model}-{effort}');
  assert.equal(Object.prototype.hasOwnProperty.call(models[4], 'slugPattern'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(models[5], 'slugPattern'), false);
  assert.equal(models[4].defaultEffort, 'high');

  const [numericDept] = state.departments.departments;
  assert.match(numericDept.selected.model, /^model_[a-f0-9]{8}$/);
  assert.match(numericDept.bot, /^Bot \(bot_[a-f0-9]{8}\)$/);
});

test('department configuration round-trips hide, rename and real bot bindings', async () => {
  const store = await tempStore();
  const departmentsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(departmentsPath), { recursive: true });
  const sundayBot = 'internal-sunday-bot';
  const customBot = 'internal-custom-bot';
  const discoveredBot = 'internal-discovered-bot';
  const cacheId = 'cache-bot-id-real';
  await writeFile(departmentsPath, JSON.stringify({
    departments: {
      systems: { label: 'Systems', bot: sundayBot },
    },
  }));
  await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({
    version: 1,
    hidden: [],
    overrides: {},
    custom: [{ key: 'qa-team', label: 'QA team', bot: customBot }],
    discoveredBotsCache: {
      fetchedAt: new Date().toISOString(),
      bots: [{ id: cacheId, name: discoveredBot, agent: 'claude', paused: false }],
    },
  }));
  await store.saveSettings({ optionsPath: departmentsPath, coordinatorProvider: 'codex' });
  const bots = [
    { id: 'b-sunday', name: sundayBot, agent: 'claude', paused: false },
    { id: 'b-custom', name: customBot, agent: 'codex', paused: false },
    { id: 'b-discovered', name: discoveredBot, agent: 'private-agent-slug', paused: false },
  ];
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);

  const initial = await (await fetch(`${base}/api/departments`, { headers: { cookie } })).json();
  const discovered = initial.departments.find((dept: any) => dept.source === 'discovered');
  const sunday = initial.departments.find((dept: any) => dept.source === 'sunday');
  assert.ok(discovered && sunday);
  assert.match(discovered.key, /^dept_[a-f0-9]{8}$/);
  assert.match(sunday.key, /^dept_[a-f0-9]{8}$/);
  assert.equal(discovered.bot, `Bot (${discovered.bot.match(/bot_[a-f0-9]{8}/)?.[0]})`);

  // Submit exactly the projected config the UI receives, with hide + rename.
  const config = initial.config;
  const projectedCustomBot = config.custom[0].bot;
  assert.match(projectedCustomBot, /^Bot \(bot_[a-f0-9]{8}\)$/);
  const hidden = config.hidden.slice();
  hidden.push(discovered.key);
  const overrides = {
    ...config.overrides,
    [discovered.key]: { label: 'Renamed department' },
    [sunday.key]: { label: 'Renamed Sunday department' },
  };
  const response = await post(base, '/api/departments/config', {
    config: { ...config, hidden, overrides },
  }, { cookie });
  assert.equal(response.status, 200);
  const saved = await response.json();
  const savedDiscovered = saved.departments.find((dept: any) => dept.source === 'discovered');
  assert.equal(savedDiscovered.hidden, true);
  assert.equal(savedDiscovered.label, 'Renamed department');
  const savedSunday = saved.departments.find((dept: any) => dept.source === 'sunday');
  assert.equal(savedSunday.label, 'Renamed Sunday department');

  const stored = JSON.parse(await readFile(path.join(store.root, 'departments-config.json'), 'utf8'));
  assert.deepEqual(stored.hidden, ['internal-discovered-bot']);
  assert.deepEqual(Object.keys(stored.overrides).sort(), [discoveredBot, 'systems'].sort());
  assert.equal(stored.overrides[discoveredBot].label, 'Renamed department');
  assert.equal(stored.overrides.systems.label, 'Renamed Sunday department');
  // Real bindings and the raw bot cache are preserved, never overwritten by
  // the projected display values the UI echoed back.
  assert.equal(stored.custom[0].bot, customBot);
  assert.equal(stored.discoveredBotsCache.bots[0].id, cacheId);
  assert.equal(stored.discoveredBotsCache.bots[0].name, discoveredBot);
  assert.equal(stored.discoveredBotsCache.bots[0].agent, 'claude');

  // A fresh GET keeps the hide and both renames applied.
  const after = await (await fetch(`${base}/api/departments`, { headers: { cookie } })).json();
  assert.equal(after.departments.find((dept: any) => dept.source === 'discovered').hidden, true);
  assert.equal(after.departments.find((dept: any) => dept.source === 'discovered').label, 'Renamed department');
  assert.equal(after.departments.find((dept: any) => dept.source === 'sunday').label, 'Renamed Sunday department');
  assert.equal(after.config.custom[0].bot, projectedCustomBot);
});

test('M4 changing coordinatorProvider requires loopback and fresh owner re-auth', async () => {
  const store = await tempStore();
  const base = await start(store);
  const desktop = await setupPassword(base);
  const phoneToken = await pairPhone(base, desktop, 'M4 phone');
  const phone = { ...proxyHeaders, authorization: `Bearer ${phoneToken}` };

  const remote = await post(base, '/api/settings', { coordinatorProvider: 'codex' }, phone);
  assert.equal(remote.status, 403);
  assert.equal((await store.getSettings()).coordinatorProvider, 'claude');

  const noProof = await post(base, '/api/settings', { coordinatorProvider: 'codex' }, { cookie: desktop });
  assert.equal(noProof.status, 403);
  assert.equal((await noProof.json()).code, 'OWNER_PASSWORD_REQUIRED');
  assert.equal((await store.getSettings()).coordinatorProvider, 'claude');

  const wrong = await post(base, '/api/settings', {
    coordinatorProvider: 'codex',
    currentPassword: 'wrong-password-1',
  }, { cookie: desktop });
  assert.equal(wrong.status, 403);
  assert.equal((await store.getSettings()).coordinatorProvider, 'claude');

  const allowed = await post(base, '/api/settings', {
    coordinatorProvider: 'codex',
    currentPassword: PASSWORD,
  }, { cookie: desktop });
  assert.equal(allowed.status, 200);
  assert.equal((await store.getSettings()).coordinatorProvider, 'codex');
});

test('Low2 quota-policy POST rejects unknown envelope keys and non-boolean overwriteCorrupt', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const snapshot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json();

  const unknown = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
    expectedRevisions: 1,
  }, { cookie });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).code, 'UNKNOWN_FIELD');

  const badOverwrite = await post(base, '/api/quota-policy', {
    operation: 'revert',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
    overwriteCorrupt: 'yes',
  }, { cookie });
  assert.equal(badOverwrite.status, 400);

  const badOperation = await post(base, '/api/quota-policy', {
    operation: 7,
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(badOperation.status, 400);

  const highCacheAge = {
    ...snapshot.policy,
    maxCacheAgeMinutes: 1441,
  };
  const capped = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: highCacheAge,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(capped.status, 400, 'maxCacheAgeMinutes above 1440 is rejected server-side');
});

test('Low1 autopick preview rejects malformed payloads with 400 instead of 500', async () => {
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);

  const badChoices = await post(base, '/api/autopick/preview', { choices: 'not-an-array' }, { cookie });
  assert.equal(badChoices.status, 400);

  const badChoiceEntry = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'claude', agent: 'claude' }],
  }, { cookie });
  assert.equal(badChoiceEntry.status, 400);

  const badRules = await post(base, '/api/autopick/preview', {
    choices: [],
    blockedRules: [{ provider: 'claude', model: '*', effort: '*', reason: 42 }],
  }, { cookie });
  assert.equal(badRules.status, 400);

  const badRulesShape = await post(base, '/api/autopick/preview', {
    choices: [],
    blockedRules: 'nope',
  }, { cookie });
  assert.equal(badRulesShape.status, 400);
});

// ---------------------------------------------------------------------------
// P3 security fix 4 addendum (Saturday UI findings)
// ---------------------------------------------------------------------------

test('Addendum 1: invalid quota-policy values name the offending field', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const snapshot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json();
  const invalid = JSON.parse(JSON.stringify(snapshot.policy));
  invalid.defaults.reserve.fiveHour = 150;

  const response = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: invalid,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'INVALID_POLICY');
  assert.equal(body.field, 'policy.defaults.reserve.fiveHour');
  assert.match(body.error, /policy/);
});

test('Addendum N1: quota-policy rejects reserve >= stop with a structured field', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  const base = await start(store);
  const cookie = await setupPassword(base);
  const snapshot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json();

  const contradictory = JSON.parse(JSON.stringify(snapshot.policy));
  contradictory.defaults.reserve.fiveHour = 96;
  contradictory.defaults.stop.fiveHour = 90;
  const response = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: contradictory,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'INVALID_POLICY');
  assert.equal(body.field, 'policy.defaults.reserve.fiveHour');
  assert.match(body.error, /policy/);
  const stored = await store.readQuotaPolicy();
  assert.equal(stored.revision, snapshot.revision, 'contradictory policy was not written');
});

test('Addendum 3: empty live coordinators show an unavailable state, not options providers', () => {
  const html = renderSettingsTab(true);
  assert.match(html, /data-live-coordinators-empty="1"/);
  assert.match(html, /data-live-coordinators-unavailable/);
  assert.match(html, /No live Orca coordinator data|ยังไม่พบบอทผู้ประสานจาก Orca สด/);
  // The options-file providers may still populate the coordinator selector,
  // but they must not be presented as live coordinator chips.
  const chips = html.match(/data-live-coordinators[^>]*>[\s\S]*?<\/div>/)?.[0] || '';
  assert.doesNotMatch(chips, /Claude|Codex|OpenCode|Antigravity/);
});

test('A: every registered API route redacts raw bot IDs, department keys and botName', async () => {
  const store = await tempStore();
  const departmentsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(departmentsPath), { recursive: true });
  const rawBotId = 'internal-bot-id-abc123';
  const rawBotName = 'internal-bot-name-xyz789';
  const rawDeptKey = 'internal-dept-key-77';
  const rawAgent = 'private-agent-slug-42';
  await writeFile(departmentsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {
      [rawDeptKey]: { label: 'Raw dept', bot: rawBotName, selected: { agent: rawAgent, model: 'opus', effort: 'high' } },
    },
  }));
  await store.saveSettings({ optionsPath: departmentsPath, coordinatorProvider: 'claude' });
  // An adversarial stored profile: the raw department key is the object key and
  // the raw bot name hides in a `botName` field.
  const profile = defaultProfile('Legacy adversarial', [rawDeptKey]);
  profile.departments[rawDeptKey].workers = [
    { provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' },
  ];
  (profile.departments[rawDeptKey] as unknown as Record<string, unknown>).botName = rawBotName;
  await saveProfileForFixture(store, profile);
  const bots = [{ id: rawBotId, name: rawBotName, agent: rawAgent, paused: false }];
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { cliRunner: runner });
  const cookie = await setupPassword(base);

  const bodies: Record<string, unknown> = {
    'profiles-new': { name: rawBotName },
    profiles: { ...profile, departments: { [rawDeptKey]: profile.departments[rawDeptKey] } },
    'departments-config': {
      config: {
        version: 1,
        hidden: [rawDeptKey],
        overrides: { [rawDeptKey]: { label: 'Raw override' } },
        custom: [{ key: rawDeptKey, label: 'Raw custom', bot: rawBotName }],
        discoveredBotsCache: { fetchedAt: new Date().toISOString(), bots: [{ id: rawBotId, name: rawBotName, agent: rawAgent, paused: false }] },
      },
    },
    warnings: { schemaVersion: 2, id: 'p1', name: 'x', blocked: [], departments: { [rawDeptKey]: profile.departments[rawDeptKey] } },
    active: { id: profile.id },
    settings: { globalBlocked: [] },
    'autopick-preview': { choices: [] },
    'backup-import': {},
  };

  const checked: string[] = [];
  for (const route of API_ROUTES) {
    if (route.id === 'oabc-events') continue; // long-lived SSE; covered by the M2 test.
    let pathname = route.pattern.source
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\(\[\^\/\]\+\)/g, 'missing-id');
    let response: Response;
    if (route.method === 'GET') {
      response = await fetch(`${base}${pathname}`, { headers: { cookie } });
    } else if (route.method === 'DELETE') {
      response = await fetch(`${base}${pathname}`, { method: 'DELETE', headers: { cookie } });
    } else {
      response = await post(base, pathname, (bodies[route.id] ?? {}) as Record<string, unknown>, { cookie });
    }
    const text = await response.text();
    for (const [name, value] of [['bot id', rawBotId], ['bot name', rawBotName], ['department key', rawDeptKey]] as const) {
      assert.equal(text.includes(value), false, `${route.method} ${pathname} must not echo the raw ${name}`);
    }
    checked.push(`${route.method} ${pathname} (${response.status})`);
  }
  assert.ok(checked.length >= 25, `expected to walk every route, saw ${checked.length}`);

  // A second pass sends adversarial string values that embed the raw
  // identifiers inside names, messages, models and reasons. Whether the route
  // answers 200 or an error status, none may echo them; the scrubber must
  // replace embedded values, not only structured bot fields.
  const assertScrubbed = (text: string, label: string): void => {
    for (const [name, value] of [['bot id', rawBotId], ['bot name', rawBotName], ['department key', rawDeptKey]] as const) {
      assert.equal(text.includes(value), false, `${label} must not echo the raw ${name}`);
    }
  };
  const adversarialBodies: Record<string, unknown> = {
    warnings: {
      schemaVersion: 2,
      id: 'p1',
      name: `warning ${rawBotId}`,
      blocked: [{ provider: 'claude', model: '*', effort: '*', reason: rawBotName }],
      departments: {
        [rawDeptKey]: {
          workers: [{ provider: rawBotId, agent: rawAgent, model: rawBotName, effort: rawDeptKey }],
          reviewersEnabled: false,
          reviewers: [],
          compensation: {},
          blocked: [],
        },
      },
    },
    profiles: {
      ...profile,
      name: `embedded ${rawBotId} ${rawBotName}`,
      departments: {
        [rawDeptKey]: {
          ...profile.departments[rawDeptKey],
          botName: rawBotName,
          workers: [{ provider: rawBotId, agent: rawAgent, model: rawBotName, effort: rawDeptKey }],
        },
      },
    },
    'profiles-new': { name: `new ${rawBotName}` },
    active: { id: rawBotName },
    settings: {
      globalBlocked: [{ provider: 'claude', model: '*', effort: '*', reason: rawBotName }],
      unknownField: rawBotId,
    },
    'departments-config': {
      config: {
        version: 1,
        hidden: [rawDeptKey],
        overrides: { [rawDeptKey]: { label: `override ${rawBotName}` } },
        custom: [{ key: rawDeptKey, label: `custom ${rawBotName}`, bot: rawBotName }],
      },
    },
    'autopick-preview': {
      choices: [{ provider: rawBotId, agent: rawAgent, model: rawBotName, effort: rawDeptKey }],
      blockedRules: [{ provider: rawBotId, model: rawBotName, effort: '*', reason: rawBotName }],
    },
    'quota-policy-save': {
      operation: 'edit',
      expectedRevision: 0,
      policy: null,
      currentPassword: PASSWORD,
      [rawBotId]: rawDeptKey,
    },
    'backup-import': { name: rawBotName, message: rawBotId, departmentKey: rawDeptKey },
  };
  for (const route of API_ROUTES) {
    if (route.id === 'oabc-events') continue;
    if (route.method === 'GET' || route.method === 'DELETE') continue;
    const pathname = route.pattern.source
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\(\[\^\/\]\+\)/g, 'missing-id');
    const response = await post(base, pathname, (adversarialBodies[route.id] ?? {
      name: rawBotName,
      message: rawBotId,
      departmentKey: rawDeptKey,
    }) as Record<string, unknown>, { cookie });
    assertScrubbed(await response.text(), `${route.method} ${pathname} (${response.status}) adversary`);
  }

  // The concrete `/api/warnings` success response interpolates provider/model
  // values from the request; those embedded identifiers are scrubbed too.
  const warningResponse = await post(base, '/api/warnings', adversarialBodies.warnings as Record<string, unknown>, { cookie });
  assert.equal(warningResponse.status, 200);
  assertScrubbed(await warningResponse.text(), 'POST /api/warnings success');

  // Legacy and OABC must see the same opaque department key, and a save must
  // map the opaque key back to the raw profile/department key.
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  assert.equal(Object.keys(state.profiles[0].departments).some((key: string) => /^dept_[a-f0-9]{8}$/.test(key)), true);
  const opaqueKey = Object.keys(state.profiles[0].departments)[0];
  const saved = await post(base, '/api/profiles', await withRevision(store, {
    ...state.profiles[0],
    departments: { ...state.profiles[0].departments, [opaqueKey]: state.profiles[0].departments[opaqueKey] },
  }), { cookie });
  assert.equal(saved.status, 200, await saved.text());
  assert.equal((await store.listProfiles()).some((entry) => Object.prototype.hasOwnProperty.call(entry.departments, rawDeptKey)), true);
});

test('A3: short known bot identifiers are scrubbed when standalone or delimited, never inside ordinary words', async () => {
  const store = await tempStore();
  const departmentsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(departmentsPath), { recursive: true });
  await writeFile(departmentsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath: departmentsPath, coordinatorProvider: 'claude' });
  // Every adversarial value is below the old four-character cutoff. `qa` and
  // `ops` are also ordinary English fragments, so the scrubber must only
  // redact them when they stand alone or are delimited.
  const shortBotId = 'b1';
  const shortBotName = 'qa';
  const shortDeptKey = 'ops';
  const profile = defaultProfile('Short identifier profile', [shortDeptKey]);
  profile.departments[shortDeptKey].workers = [
    { provider: shortBotId, agent: 'claude', model: shortBotName, effort: 'high' },
  ];
  await saveProfileForFixture(store, profile);
  const bots = [{ id: shortBotId, name: shortBotName, agent: 'claude', paused: false }];
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { cliRunner: runner });
  const cookie = await setupPassword(base);

  const delimited = (value: string, text: string): boolean =>
    new RegExp(`(?:^|[^A-Za-z0-9_])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Za-z0-9_])`).test(text);
  const shortValues = [
    ['bot id', shortBotId],
    ['bot name', shortBotName],
    ['department key', shortDeptKey],
  ] as const;
  const assertShortScrubbed = (text: string, label: string): void => {
    for (const [name, value] of shortValues) {
      assert.equal(delimited(value, text), false, `${label} must not echo the raw short ${name}`);
    }
  };

  // A warning message interpolates the client-supplied provider/model of an
  // unknown choice, so the short bot ID/name land in an arbitrary string.
  const warningResponse = await post(base, '/api/warnings', {
    schemaVersion: 2,
    id: 'p1',
    name: `warning ${shortBotId}`,
    blocked: [{ provider: 'claude', model: '*', effort: '*', reason: `reason ${shortDeptKey}` }],
    departments: {
      [shortDeptKey]: {
        workers: [{ provider: shortBotId, agent: 'claude', model: shortBotName, effort: 'high' }],
        reviewersEnabled: false,
        reviewers: [],
        compensation: {},
        blocked: [],
      },
    },
  }, { cookie });
  assert.equal(warningResponse.status, 200);
  const warningText = await warningResponse.text();
  assert.match(warningText, /Bot \(bot_[a-f0-9]{8}\)/, 'the interpolated short identifiers were redacted');
  assertShortScrubbed(warningText, 'POST /api/warnings success');

  // A profile name echoes prose back through the same scrubber: words that
  // merely contain a short identifier stay intact, while the standalone one is
  // redacted together with the department key in the response body.
  const saved = await post(base, '/api/profiles', await withRevision(store, {
    schemaVersion: 2,
    id: crypto.randomUUID(),
    name: `quality operations bots subqa and ${shortBotId}`,
    blocked: [],
    departments: {
      [shortDeptKey]: {
        ...profile.departments[shortDeptKey],
        // The save path now rejects non-selectable values, so the scrubbing
        // probe rides on the profile name while the worker stays real.
        workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
      },
    },
  }), { cookie });
  assert.equal(saved.status, 200);
  const savedText = await saved.text();
  const savedBody = JSON.parse(savedText) as { profile: { name: string } };
  assert.match(savedBody.profile.name, /quality operations bots subqa and/, 'ordinary words are not corrupted');
  assertShortScrubbed(savedText, 'POST /api/profiles success');

  // An error response must not echo a short identifier either.
  const missing = await post(base, '/api/active', await withSelectionRevision(store, { id: shortBotId }), { cookie });
  assert.equal(missing.status, 404);
  assertShortScrubbed(await missing.text(), 'POST /api/active error');
});

test('A2: an orphaned profile department key round-trips through the opaque save path', async () => {
  const store = await tempStore();
  // Point the options file at a temporary fixture so this test never reads the
  // real Sunday data dir for the selectable-choice check.
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'claude' });
  const orphanKey = 'orphan-dept-key-99';
  const profile = defaultProfile('Orphan profile', [orphanKey]);
  profile.departments[orphanKey].workers = [
    { provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' },
  ];
  await saveProfileForFixture(store, profile);
  const base = await start(store);
  const cookie = await setupPassword(base);

  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const exposed = state.profiles.find((entry: any) => entry.id === profile.id);
  assert.ok(exposed, 'the stored profile is returned');
  const opaqueKey = Object.keys(exposed.departments)[0];
  assert.match(opaqueKey, /^dept_[a-f0-9]{8}$/, 'the unknown stored key is opaque in responses');

  const saved = await post(base, '/api/profiles', await withRevision(store, { ...exposed }), { cookie });
  assert.equal(saved.status, 200, await saved.clone().text());
  const stored = (await store.listProfiles()).find((entry) => entry.id === profile.id);
  assert.ok(stored, 'the profile still exists');
  assert.equal(Object.prototype.hasOwnProperty.call(stored.departments, orphanKey), true,
    'the save maps the opaque key back to the orphaned real key');
  assert.equal(Object.prototype.hasOwnProperty.call(stored.departments, opaqueKey), false,
    'the save never persists the opaque key as a new department');
});

test('C: an invalid reserve>=stop policy is surfaced as corrupt and never widened to permissive defaults', async () => {
  const store = await tempStore();
  // reserve 96 >= stop 90 fails validation (the N1 rule). The reader must not
  // substitute the permissive documented defaults in Auto-pick or live rows.
  await writeFile(path.join(store.root, 'quota-policy.json'), JSON.stringify({
    schemaVersion: 1,
    revision: 3,
    updatedAt: new Date().toISOString(),
    policy: {
      schemaVersion: 1,
      defaults: { reserve: { fiveHour: 96, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
      overrides: {},
      reserveFor: { mode: 'main', bots: [] },
      unknown: { allowActive: false, allowMismatch: false, allowCoordinatorForWorkers: false },
      maxCacheAgeMinutes: 15,
      zeroPercentWithoutResetIsUnknown: true,
      highFiveHour: 50,
    },
  }));
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  const response = await fetch(`${base}/api/quota-policy`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const body = await response.json() as any;
  assert.equal(body.corrupt, true, 'the README/state must expose the corrupt policy');
  assert.equal(body.policy.unknown.allowActive, false, 'invalid policy must not silently enable Grill Me 2.1');
  assert.equal(body.policy.unknown.allowMismatch, false, 'invalid policy must not silently enable Grill Me 2.2');
  assert.equal(body.policy.unknown.allowCoordinatorForWorkers, false);

  // The preview route uses the same fail-closed runtime, not DEFAULT_QUOTA_POLICY.
  const preview = await post(base, '/api/autopick/preview', { choices: [] }, { cookie });
  assert.equal(preview.status, 200, await preview.text());
});

test('D: a wrong owner password is 403 OWNER_REAUTH_INVALID (never 401) and keeps the session', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  for (const [pathname, body] of [
    ['/api/settings', { coordinatorProvider: 'codex', currentPassword: 'wrong-password-1' }],
    ['/api/quota-policy', { operation: 'default', expectedRevision: 0, currentPassword: 'wrong-password-1' }],
  ] as const) {
    const response = await post(base, pathname, body, { cookie });
    assert.equal(response.status, 403, `${pathname} wrong owner password`);
    const parsed = await response.json() as any;
    assert.equal(parsed.code, 'OWNER_REAUTH_INVALID');
    assert.notEqual(response.status, 401);
    // The owner session must stay alive so the UI keeps the form open.
    assert.equal((await fetch(`${base}/api/state`, { headers: { cookie } })).status, 200);
  }

  const empty = await post(base, '/api/settings', { coordinatorProvider: 'codex' }, { cookie });
  assert.equal(empty.status, 403);
  assert.equal((await empty.json() as any).code, 'OWNER_PASSWORD_REQUIRED');
});

// ---------------------------------------------------------------------------
// P3 fix round 7: real router-table route walk + explicit response allowlists
// ---------------------------------------------------------------------------

interface RouteFixture {
  method: string;
  pathname: string;
  body?: Record<string, unknown>;
  /** Handler-level 404 is only expected for the missing-id lookups. */
  expectNotFound?: boolean;
  /** Expected non-2xx handler statuses (validation/auth rejections). */
  expected4xx?: number[];
  /**
   * Explicit allowlist for the route's 2xx body. Required for every route: a
   * route that must never succeed (backup-import) supplies a validator that
   * fails on any 2xx, so a missing allowlist can never default to "accept all".
   */
  validateOk: (parsed: any, where: string) => void;
  /**
   * Explicit allowlist for the `{ error, code, ... }` shape of a declared
   * 4xx/404 response. Required for every route; validation errors are never
   * suppressed based on status.
   */
  validateError: (parsed: any, where: string) => void;
}

/** Asserts a JSON object carries the required keys and no unexpected ones. */
function assertExactKeys(parsed: any, where: string, required: string[], optional: string[] = []): void {
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${where} must be a JSON object`);
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(parsed)) {
    assert.ok(allowed.has(key), `${where} has an unexpected key ${key}`);
  }
  for (const key of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(parsed, key), `${where} is missing ${key}`);
  }
}

function assertStringArray(value: unknown, where: string): void {
  assert.ok(Array.isArray(value), `${where} must be an array`);
  for (const entry of value) assert.equal(typeof entry, 'string', `${where} must contain only strings`);
}

/** The documented `{ error, code, ... }` error allowlist. */
function errorShape(extra: string[] = []): (parsed: any, where: string) => void {
  return (parsed, where) => {
    assertExactKeys(parsed, where, ['error', 'code'], extra);
    assert.equal(typeof parsed.error, 'string', `${where}.error must be a string`);
    assert.equal(typeof parsed.code, 'string', `${where}.code must be a string`);
    assert.ok(parsed.error.length > 0, `${where}.error must not be empty`);
    assert.ok(parsed.code.length > 0, `${where}.code must not be empty`);
  };
}

/**
 * The OABC write routes default to every feature flag OFF, so the walk must
 * reach each handler and receive the explicit disabled allowlist shape. A 2xx
 * would mean the route executed a write with flags off, which must fail.
 */
function oabcWriteDisabledFixture(method: string, pathname: string, body?: Record<string, unknown>): RouteFixture {
  return {
    method, pathname, ...(body ? { body } : {}), expected4xx: [403],
    validateOk: (_parsed, where) => {
      assert.fail(`${where} must never return 2xx while OABC write flags are OFF`);
    },
    validateError: (parsed, where) => {
      errorShape(['ok'])(parsed, where);
      assert.equal(parsed.ok, false, `${where}.ok must be false`);
      assert.equal(parsed.code, 'FEATURE_DISABLED', `${where}.code must be FEATURE_DISABLED`);
    },
  };
}

const SETTINGS_KEYS = [
  'schemaVersion', 'optionsPath', 'sundayThresholdsPath', 'sundayLatestReadingPath',
  'coordinatorProvider', 'auth', 'server', 'remoteAccess', 'desktop', 'globalBlocked', 'backup',
];
const CHOICE_KEYS = ['provider', 'agent', 'model', 'effort'];
const BLOCKED_RULE_KEYS = ['id', 'provider', 'model', 'effort'];
const DEPARTMENT_PROFILE_KEYS = [
  'workers', 'reviewersEnabled', 'reviewers', 'escalation', 'coordinatorFallback', 'swarm', 'autoPick', 'blocked',
];
const ESCALATION_KEYS = [
  'enabled', 'failThreshold', 'strategy', 'maxEffort', 'escalationWorkers', 'returnToDesignOnFailure',
];
const SWARM_KEYS = ['enabled', 'maxWorkers', 'reviewerRatio', 'quotaGuardMinRemainingPercent'];
const REMOTE_STATUS_KEYS = [
  'mode', 'preferredMode', 'bindHost', 'port', 'activeUrl', 'mismatch', 'mismatchCode', 'mismatchDoors',
  'unverifiedDoors', 'tailscale', 'cloudflare', 'options',
];
const DEPARTMENTS_STATE_KEYS = ['departments', 'warnings', 'warningCodes', 'usedCache', 'syncedAt', 'config'];
const QUOTA_RUNTIME_KEYS = [
  'policy', 'derived', 'reserveProviders', 'liveCoordinators', 'relationRevision', 'revision', 'updatedAt',
  'corrupt',
];
const QUOTA_SNAPSHOT_KEYS = ['source', 'fetchedAt', 'stale', 'thresholdsLoaded', 'thresholds', 'units'];

const LEAK = {
  botId: 'route-walk-bot-id-abc123',
  botName: 'route-walk-bot-name-xyz789',
  deptKey: 'route-walk-dept-key-77',
  agentSlug: 'route-walk-internal-agent-42',
  poolId: 'route-walk-pool-id-88',
};

function assertNoRawLeak(text: string, where: string): void {
  for (const [name, value] of Object.entries(LEAK)) {
    assert.equal(text.includes(value), false, `${where} must not echo a raw ${name}`);
  }
}

async function routeWalkStore(): Promise<{ store: Store; profileId: string }> {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {
      [LEAK.deptKey]: {
        label: 'Route walk dept',
        bot: LEAK.botName,
        selected: { agent: 'claude', model: 'opus', effort: 'high' },
      },
    },
  }));
  await store.saveSettings({
    optionsPath,
    coordinatorProvider: 'claude',
    // Keep every quota read inside the temp DATA_DIR: the route walk must never
    // touch the machine's real Sunday data.
    sundayThresholdsPath: path.join(store.root, 'sunday', 'missing-thresholds.json'),
    sundayLatestReadingPath: path.join(store.root, 'sunday', 'missing-latest.json'),
  });
  const profile = defaultProfile('Route walk profile', [LEAK.deptKey]);
  profile.departments[LEAK.deptKey].workers = [
    { provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' },
  ];
  const saved = await saveProfileForFixture(store, profile);
  return { store, profileId: saved.id };
}

function assertSanitizedSettings(settings: any, where: string, expectBackup = true): void {
  assertExactKeys(settings, where, expectBackup ? SETTINGS_KEYS : SETTINGS_KEYS.filter((key) => key !== 'backup'));
  assert.equal(Object.prototype.hasOwnProperty.call(settings, 'passwordHash'), false, `${where} must not expose passwordHash`);
  assert.equal(Object.prototype.hasOwnProperty.call(settings, 'passwordSalt'), false, `${where} must not expose passwordSalt`);
}

function assertBlockedRules(rules: any, where: string): void {
  assert.ok(Array.isArray(rules), `${where} must be an array`);
  for (const rule of rules) assertExactKeys(rule, `${where} rule`, BLOCKED_RULE_KEYS, ['reason']);
}

function assertChoiceRows(rows: any, where: string): void {
  assert.ok(Array.isArray(rows), `${where} must be an array`);
  for (const row of rows) assertExactKeys(row, `${where} row`, CHOICE_KEYS, ['resolvedSlug']);
}

function assertDepartmentProfile(department: any, where: string, active = false): void {
  assertExactKeys(
    department,
    where,
    DEPARTMENT_PROFILE_KEYS,
    active ? ['botName', 'label'] : [],
  );
  assert.equal(typeof department.workers, 'object');
  assertChoiceRows(department.workers, `${where}.workers`);
  assert.equal(typeof department.reviewersEnabled, 'boolean');
  assertChoiceRows(department.reviewers, `${where}.reviewers`);
  assertExactKeys(department.escalation, `${where}.escalation`, ESCALATION_KEYS, active ? ['effectiveStrategy'] : []);
  if (active) {
    assert.ok(['increase_effort', 'fallback_list'].includes(department.escalation.effectiveStrategy),
      `${where}.escalation.effectiveStrategy must be a known strategy`);
  }
  assert.equal(typeof department.escalation.enabled, 'boolean');
  assert.equal(typeof department.escalation.failThreshold, 'number');
  assertChoiceRows(department.escalation.escalationWorkers, `${where}.escalation.escalationWorkers`);
  assert.equal(typeof department.coordinatorFallback, 'boolean');
  assertExactKeys(department.swarm, `${where}.swarm`, SWARM_KEYS);
  assert.equal(typeof department.swarm.enabled, 'boolean');
  assert.equal(typeof department.swarm.maxWorkers, 'number');
  assert.equal(typeof department.swarm.reviewerRatio, 'string');
  assert.equal(typeof department.swarm.quotaGuardMinRemainingPercent, 'number');
  assertExactKeys(department.autoPick, `${where}.autoPick`, ['enabled']);
  assert.equal(typeof department.autoPick.enabled, 'boolean');
  assertBlockedRules(department.blocked, `${where}.blocked`);
}

function assertProfileBody(profile: any, where: string): void {
  assertExactKeys(profile, where, ['schemaVersion', 'id', 'name', 'blocked', 'departments'], ['savedAt', 'revision']);
  assert.equal(profile.schemaVersion, 2, `${where}.schemaVersion must be 2`);
  assert.equal(typeof profile.id, 'string', `${where}.id must be a string`);
  assert.equal(typeof profile.name, 'string', `${where}.name must be a string`);
  if (profile.revision !== undefined) assert.equal(typeof profile.revision, 'string', `${where}.revision must be a string`);
  assertBlockedRules(profile.blocked, `${where}.blocked`);
  assert.ok(profile.departments && typeof profile.departments === 'object', `${where}.departments must be an object`);
  for (const [key, department] of Object.entries(profile.departments)) {
    assertDepartmentProfile(department, `${where}.departments.${key}`);
  }
}

function assertActiveProfileBody(profile: any, where: string): void {
  assertExactKeys(
    profile,
    where,
    ['schemaVersion', 'id', 'name', 'activatedAt', 'coordinatorProvider', 'blocked', 'globalBlocked', 'departments'],
    ['savedAt', 'sources', 'revision'],
  );
  assert.equal(profile.schemaVersion, 2, `${where}.schemaVersion must be 2`);
  assert.equal(typeof profile.activatedAt, 'string', `${where}.activatedAt must be a string`);
  assert.equal(typeof profile.coordinatorProvider, 'string', `${where}.coordinatorProvider must be a string`);
  assertBlockedRules(profile.blocked, `${where}.blocked`);
  assertBlockedRules(profile.globalBlocked, `${where}.globalBlocked`);
  if (profile.sources !== undefined) {
    assertExactKeys(profile.sources, `${where}.sources`, ['optionsPath', 'sundayLatestReadingPath']);
  }
  for (const [key, department] of Object.entries(profile.departments)) {
    assertDepartmentProfile(department, `${where}.departments.${key}`, true);
  }
}

function assertRemoteStatus(status: any, where: string): void {
  assertExactKeys(status, where, [
    'mode', 'preferredMode', 'bindHost', 'port', 'activeUrl', 'tailscale', 'cloudflare', 'options',
  ], ['mismatch', 'mismatchCode', 'mismatchDoors', 'unverifiedDoors']);
  assert.equal(typeof status.mode, 'string', `${where}.mode must be a string`);
  assert.equal(typeof status.preferredMode, 'string', `${where}.preferredMode must be a string`);
  assert.equal(typeof status.bindHost, 'string', `${where}.bindHost must be a string`);
  assert.equal(typeof status.port, 'number', `${where}.port must be a number`);
  assert.ok(status.activeUrl === null || typeof status.activeUrl === 'string', `${where}.activeUrl must be string|null`);
  assertExactKeys(status.tailscale, `${where}.tailscale`, [
    'installed', 'installation', 'version', 'loggedIn', 'funnelEnabled', 'serveEnabled', 'dnsName',
  ], ['funnelState', 'serveState']);
  assertExactKeys(status.cloudflare, `${where}.cloudflare`, [
    'installed', 'configured', 'hostname', 'tunnelName', 'accessConfigured', 'running',
  ]);
  assert.ok(Array.isArray(status.options), `${where}.options must be an array`);
  for (const option of status.options) {
    assertExactKeys(
      option,
      `${where} option`,
      ['mode', 'available', 'active', 'url'],
      ['reason', 'reasonEn', 'reasonTh', 'setupSteps', 'setupStepsEn', 'setupStepsTh'],
    );
    assert.equal(typeof option.mode, 'string', `${where} option.mode must be a string`);
    assert.equal(typeof option.available, 'boolean', `${where} option.available must be a boolean`);
    assert.equal(typeof option.active, 'boolean', `${where} option.active must be a boolean`);
    for (const field of ['setupSteps', 'setupStepsEn', 'setupStepsTh']) {
      if (option[field] !== undefined) assertStringArray(option[field], `${where} option.${field}`);
    }
  }
}

function assertDepartmentsStateBody(state: any, where: string): void {
  assertExactKeys(state, where, DEPARTMENTS_STATE_KEYS);
  assert.ok(Array.isArray(state.departments), `${where}.departments must be an array`);
  for (const department of state.departments) {
    assertExactKeys(
      department,
      `${where} department`,
      ['key', 'label', 'bot', 'agent', 'source', 'hidden', 'available', 'selected', 'notes'],
    );
    if (department.selected !== null) {
      assertExactKeys(department.selected, `${where} selected`, ['agent', 'model', 'effort']);
    }
  }
  assertStringArray(state.warnings, `${where}.warnings`);
  assertStringArray(state.warningCodes, `${where}.warningCodes`);
  assert.equal(typeof state.usedCache, 'boolean', `${where}.usedCache must be a boolean`);
  assert.equal(typeof state.syncedAt, 'string', `${where}.syncedAt must be a string`);
  assertExactKeys(state.config, `${where}.config`, ['version', 'hidden', 'overrides', 'custom', 'discoveredBotsCache']);
  assertStringArray(state.config.hidden, `${where}.config.hidden`);
}

function assertQuotaSnapshotBody(snapshot: any, where: string): void {
  assertExactKeys(
    snapshot,
    where,
    QUOTA_SNAPSHOT_KEYS,
    ['error', 'errorCode', 'cacheAgeMinutes', 'maxCacheAgeMinutes', 'latestReadingStale'],
  );
  assert.ok(['sunday-file', 'orca-cli', 'unavailable'].includes(snapshot.source), `${where}.source must be a known source`);
  assert.equal(typeof snapshot.fetchedAt, 'string', `${where}.fetchedAt must be a string`);
  assert.equal(typeof snapshot.stale, 'boolean', `${where}.stale must be a boolean`);
  assert.equal(typeof snapshot.thresholdsLoaded, 'boolean', `${where}.thresholdsLoaded must be a boolean`);
  if (snapshot.thresholds !== null) {
    assertExactKeys(snapshot.thresholds, `${where}.thresholds`, [
      'version', 'reserveProvider', 'gates', 'maxCacheAgeMinutes', 'zeroPercentWithoutResetIsUnknown',
    ]);
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.thresholds, 'antigravityPools'), false,
      `${where}.thresholds must not echo Sunday's pool mapping`);
    assertExactKeys(snapshot.thresholds.gates, `${where}.thresholds.gates`, ['stop', 'reserve', 'highFiveHour']);
    assertExactKeys(snapshot.thresholds.gates.stop, `${where}.thresholds.gates.stop`,
      ['fiveHour', 'weekly', 'monthly'], ['exhausted']);
  }
  assert.ok(Array.isArray(snapshot.units), `${where}.units must be an array`);
  for (const unit of snapshot.units) {
    assertExactKeys(
      unit,
      `${where} unit`,
      ['provider', 'pool', 'status', 'critical', 'workerBlockedByReserve', 'fiveHour', 'weekly', 'monthly'],
      ['accountMismatch', 'warnings'],
    );
    if (unit.pool !== null) assert.match(unit.pool, /^pool_[a-f0-9]{8}$/, `${where} unit.pool must be opaque`);
  }
}

function assertQuotaPolicyBody(policy: any, where: string): void {
  assertExactKeys(policy, where, [
    'schemaVersion', 'defaults', 'overrides', 'reserveFor', 'unknown',
    'maxCacheAgeMinutes', 'zeroPercentWithoutResetIsUnknown', 'highFiveHour',
  ]);
  assertExactKeys(policy.defaults, `${where}.defaults`, ['reserve', 'stop']);
  assertExactKeys(policy.defaults.reserve, `${where}.defaults.reserve`, ['fiveHour', 'weekly']);
  assertExactKeys(policy.defaults.stop, `${where}.defaults.stop`, ['fiveHour', 'weekly', 'monthly']);
  assertExactKeys(policy.reserveFor, `${where}.reserveFor`, ['mode', 'bots']);
  assertStringArray(policy.reserveFor.bots, `${where}.reserveFor.bots`);
  assertExactKeys(policy.unknown, `${where}.unknown`, ['allowActive', 'allowMismatch', 'allowCoordinatorForWorkers']);
}

function assertQuotaDerivedBody(derived: any, where: string): void {
  assertExactKeys(derived, where, ['mode', 'reserveProviders', 'providers', 'unresolvedBots', 'dispatchBlocked']);
  assertStringArray(derived.reserveProviders, `${where}.reserveProviders`);
  assert.ok(Array.isArray(derived.providers), `${where}.providers must be an array`);
  for (const provider of derived.providers) {
    assertExactKeys(provider, `${where} provider`, ['provider', 'sources', 'bots']);
    assertStringArray(provider.sources, `${where} provider.sources`);
    assertStringArray(provider.bots, `${where} provider.bots`);
  }
  assertStringArray(derived.unresolvedBots, `${where}.unresolvedBots`);
  assert.equal(typeof derived.dispatchBlocked, 'boolean', `${where}.dispatchBlocked must be a boolean`);
}

function assertQuotaRuntimeBody(runtime: any, where: string): void {
  assertExactKeys(runtime, where, QUOTA_RUNTIME_KEYS, ['error']);
  assertQuotaPolicyBody(runtime.policy, `${where}.policy`);
  assertQuotaDerivedBody(runtime.derived, `${where}.derived`);
  assertStringArray(runtime.reserveProviders, `${where}.reserveProviders`);
  assert.ok(Array.isArray(runtime.liveCoordinators), `${where}.liveCoordinators must be an array`);
  for (const bot of runtime.liveCoordinators) {
    assertExactKeys(bot, `${where} liveCoordinator`, ['id', 'name', 'provider', 'main']);
    assert.equal(typeof bot.main, 'boolean', `${where} liveCoordinator.main must be a boolean`);
  }
  assert.equal(typeof runtime.revision, 'number', `${where}.revision must be a number`);
  assert.match(runtime.relationRevision, /^[a-f0-9]{64}$/, `${where}.relationRevision must be a 64-char hex digest`);
  assert.ok(runtime.updatedAt === null || typeof runtime.updatedAt === 'string', `${where}.updatedAt must be string|null`);
  assert.equal(typeof runtime.corrupt, 'boolean', `${where}.corrupt must be a boolean`);
}

function routeFixtures(profileId: string): Record<string, RouteFixture> {
  const profile = defaultProfile('Route walk saved', ['qa']);
  return {
    health: {
      method: 'GET', pathname: '/api/health',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'version', 'mode', 'port', 'bindHost']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.version, 'string', `${where}.version must be a string`);
        assert.equal(parsed.bindHost, '127.0.0.1', `${where}.bindHost must be loopback`);
        assert.equal(typeof parsed.port, 'number', `${where}.port must be a number`);
      },
      validateError: errorShape(),
    },
    'auth-state': {
      method: 'GET', pathname: '/api/auth-state',
      validateOk: (parsed, where) => {
        assertExactKeys(
          parsed,
          where,
          ['authenticated', 'needsSetup', 'settingsError', 'isLoopbackDirect'],
          ['requirePasswordOnPc', 'hasPassword', 'authMethod', 'deviceId', 'setupRequiredOnPc'],
        );
        for (const key of ['authenticated', 'needsSetup', 'settingsError', 'isLoopbackDirect']) {
          assert.equal(typeof parsed[key], 'boolean', `${where}.${key} must be a boolean`);
        }
      },
      validateError: errorShape(),
    },
    setup: {
      method: 'POST', pathname: '/api/setup', body: { password: PASSWORD }, expected4xx: [400, 409],
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'token', 'expiresAt', 'requirePasswordOnPc']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.token, 'string', `${where}.token must be a string`);
        assert.equal(typeof parsed.expiresAt, 'string', `${where}.expiresAt must be an ISO string`);
        assert.ok(!Number.isNaN(Date.parse(parsed.expiresAt)), `${where}.expiresAt must parse as a date`);
        assert.equal(typeof parsed.requirePasswordOnPc, 'boolean', `${where}.requirePasswordOnPc must be a boolean`);
      },
      validateError: errorShape(),
    },
    'auth-pc-policy': {
      method: 'POST', pathname: '/api/auth/pc-policy', body: { requirePasswordOnPc: true }, expected4xx: [400],
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'settings', 'requiresLogin']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assertSanitizedSettings(parsed.settings, `${where}.settings`);
        assert.equal(typeof parsed.requiresLogin, 'boolean', `${where}.requiresLogin must be a boolean`);
      },
      validateError: errorShape(),
    },
    login: {
      method: 'POST', pathname: '/api/login', body: { password: PASSWORD, rememberMe: false, clientType: 'web' },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'token', 'expiresAt']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.token, 'string', `${where}.token must be a string`);
        assert.equal(typeof parsed.expiresAt, 'string', `${where}.expiresAt must be an ISO string`);
        assert.ok(!Number.isNaN(Date.parse(parsed.expiresAt)), `${where}.expiresAt must parse as a date`);
      },
      validateError: errorShape(),
    },
    'pairing-redeem': {
      method: 'POST', pathname: '/api/pairing/redeem', body: { code: 'AAAA-AAAA' }, expected4xx: [400, 401, 429],
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'token', 'device']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.token, 'string', `${where}.token must be a string`);
        assert.ok(parsed.device && typeof parsed.device === 'object', `${where}.device must be an object`);
      },
      validateError: errorShape(['ok', 'retryAfterSec']),
    },
    'pairing-create': {
      method: 'POST', pathname: '/api/pairing/create', body: {},
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['code', 'pairPath', 'pairUrl', 'expiresAt']);
        for (const key of ['code', 'pairPath', 'pairUrl']) assert.equal(typeof parsed[key], 'string', `${where}.${key} must be a string`);
        assert.equal(typeof parsed.expiresAt, 'string', `${where}.expiresAt must be an ISO string`);
        assert.ok(!Number.isNaN(Date.parse(parsed.expiresAt)), `${where}.expiresAt must parse as a date`);
      },
      validateError: errorShape(),
    },
    'pairing-pending': {
      method: 'DELETE', pathname: '/api/pairing/pending',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
      },
      validateError: errorShape(),
    },
    'devices-revoke-all': {
      method: 'POST', pathname: '/api/devices/revoke-all', body: {},
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'revokedCount']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.revokedCount, 'number', `${where}.revokedCount must be a number`);
      },
      validateError: errorShape(),
    },
    devices: {
      method: 'GET', pathname: '/api/devices',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['devices']);
        assert.ok(Array.isArray(parsed.devices), `${where}.devices must be an array`);
      },
      validateError: errorShape(),
    },
    'device-delete': {
      method: 'DELETE', pathname: '/api/devices/missing-device', expectNotFound: true,
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
      },
      validateError: errorShape(),
    },
    'remote-access': {
      method: 'GET', pathname: '/api/remote-access',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['status', 'canManageRemoteAccess']);
        assertRemoteStatus(parsed.status, `${where}.status`);
        assert.equal(typeof parsed.canManageRemoteAccess, 'boolean', `${where}.canManageRemoteAccess must be a boolean`);
      },
      validateError: errorShape(),
    },
    'remote-access-mode': {
      method: 'POST', pathname: '/api/remote-access/mode', body: { mode: 'off' }, expected4xx: [400, 403, 409],
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'status']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assertRemoteStatus(parsed.status, `${where}.status`);
      },
      validateError: errorShape(['status']),
    },
    logout: {
      method: 'POST', pathname: '/api/logout', body: {},
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok'], ['pcAutoLoginActive']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        if (parsed.pcAutoLoginActive !== undefined) assert.equal(typeof parsed.pcAutoLoginActive, 'boolean');
      },
      validateError: errorShape(),
    },
    'change-password': {
      method: 'POST',
      pathname: '/api/change-password',
      body: { currentPassword: 'wrong-password-1', newPassword: 'another-good-password' },
      expected4xx: [400, 403, 429],
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'revokedDeviceCount'], ['signedOut']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.revokedDeviceCount, 'number', `${where}.revokedDeviceCount must be a number`);
        if (parsed.signedOut !== undefined) assert.equal(typeof parsed.signedOut, 'boolean');
      },
      validateError: errorShape(['ok', 'retryAfterSec', 'causeCode', 'rollback']),
    },
    state: {
      method: 'GET', pathname: '/api/state',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, [
          'settings', 'profiles', 'active', 'options', 'optionsError', 'departments', 'warnings',
          'quota', 'quotaPolicy', 'coordinatorProviders', 'remoteAccess', 'devices',
          'canManageRemoteAccess', 'dataDir', 'activeRevision',
        ]);
        assertSanitizedSettings(parsed.settings, `${where}.settings`);
        assert.equal(typeof parsed.activeRevision, 'string', `${where}.activeRevision must be a string`);
        assert.ok(Array.isArray(parsed.profiles), `${where}.profiles must be an array`);
        for (const entry of parsed.profiles) assertProfileBody(entry, `${where} profile`);
        if (parsed.active !== null) assertActiveProfileBody(parsed.active, `${where}.active`);
        assertExactKeys(parsed.options, `${where}.options`, ['optionsByProvider', 'departments']);
        assert.equal(typeof parsed.optionsError, 'string', `${where}.optionsError must be a string`);
        assertDepartmentsStateBody(parsed.departments, `${where}.departments`);
        assertStringArray(parsed.warnings, `${where}.warnings`);
        assertQuotaSnapshotBody(parsed.quota, `${where}.quota`);
        if (parsed.quotaPolicy !== null) {
          assertExactKeys(parsed.quotaPolicy, `${where}.quotaPolicy`, ['exists', ...QUOTA_RUNTIME_KEYS], ['error']);
          assert.equal(parsed.quotaPolicy.exists, true);
          assertQuotaRuntimeBody(
            Object.fromEntries(Object.entries(parsed.quotaPolicy).filter(([key]) => key !== 'exists')),
            `${where}.quotaPolicy`,
          );
        }
        assert.ok(Array.isArray(parsed.coordinatorProviders), `${where}.coordinatorProviders must be an array`);
        assertRemoteStatus(parsed.remoteAccess, `${where}.remoteAccess`);
        assert.ok(Array.isArray(parsed.devices), `${where}.devices must be an array`);
        assert.equal(typeof parsed.canManageRemoteAccess, 'boolean', `${where}.canManageRemoteAccess must be a boolean`);
        assert.equal(typeof parsed.dataDir, 'string', `${where}.dataDir must be a string`);
      },
      validateError: errorShape(),
    },
    'profiles-new': {
      method: 'POST', pathname: '/api/profiles/new', body: { name: `New ${LEAK.botName}` },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['profile']);
        assertProfileBody(parsed.profile, `${where}.profile`);
      },
      validateError: errorShape(),
    },
    'profiles-save': {
      method: 'POST', pathname: '/api/profiles', body: profile as unknown as Record<string, unknown>,
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['profile', 'revision']);
        assertProfileBody(parsed.profile, `${where}.profile`);
        assert.equal(typeof parsed.revision, 'string', `${where}.revision must be a string`);
      },
      validateError: errorShape(),
    },
    'profiles-delete': {
      method: 'DELETE',
      pathname: '/api/profiles/00000000-0000-4000-8000-000000000000',
      body: { expectedRevision: PROFILE_CREATE_REVISION },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
      },
      validateError: errorShape(),
    },
    active: {
      method: 'POST', pathname: '/api/active', body: { id: profileId },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'activeRevision']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.activeRevision, 'string', `${where}.activeRevision must be a string`);
      },
      validateError: errorShape(),
    },
    warnings: {
      method: 'POST', pathname: '/api/warnings', body: profile as unknown as Record<string, unknown>,
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['warnings']);
        assertStringArray(parsed.warnings, `${where}.warnings`);
      },
      validateError: errorShape(),
    },
    settings: {
      method: 'POST', pathname: '/api/settings', body: { globalBlocked: [] }, expected4xx: [400, 403],
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'settings']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assertSanitizedSettings(parsed.settings, `${where}.settings`);
      },
      validateError: errorShape(),
    },
    departments: {
      method: 'GET', pathname: '/api/departments',
      validateOk: (parsed, where) => assertDepartmentsStateBody(parsed, where),
      validateError: errorShape(),
    },
    'departments-config': {
      method: 'POST',
      pathname: '/api/departments/config',
      body: { config: { version: 1, hidden: [], overrides: {}, custom: [] } },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', ...DEPARTMENTS_STATE_KEYS]);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        const { ok: _ok, ...state } = parsed;
        assertDepartmentsStateBody(state, where);
      },
      validateError: errorShape(),
    },
    quota: {
      method: 'GET', pathname: '/api/quota',
      validateOk: (parsed, where) => assertQuotaSnapshotBody(parsed, where),
      validateError: errorShape(),
    },
    'quota-policy': {
      method: 'GET', pathname: '/api/quota-policy',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['exists', ...QUOTA_RUNTIME_KEYS], ['error']);
        assert.equal(parsed.exists, true, `${where}.exists must be true`);
        assertQuotaRuntimeBody(
          Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== 'exists')),
          where,
        );
      },
      validateError: errorShape(),
    },
    'quota-policy-save': {
      method: 'POST',
      pathname: '/api/quota-policy',
      body: {
        operation: 'default', expectedRevision: 0, expectedRelationRevision: '0'.repeat(64),
        currentPassword: PASSWORD,
      },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, [
          'ok', 'revision', 'relationRevision', 'updatedAt', 'policy', 'derived', 'reserveProviders',
        ]);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.equal(typeof parsed.revision, 'number', `${where}.revision must be a number`);
        assert.match(parsed.relationRevision, /^[a-f0-9]{64}$/, `${where}.relationRevision must be a 64-char hex digest`);
        assert.equal(typeof parsed.updatedAt, 'string', `${where}.updatedAt must be a string`);
        assertQuotaPolicyBody(parsed.policy, `${where}.policy`);
        assertQuotaDerivedBody(parsed.derived, `${where}.derived`);
        assertStringArray(parsed.reserveProviders, `${where}.reserveProviders`);
      },
      validateError: errorShape(['field', 'currentRevision', 'currentRelationRevision']),
    },
    'oabc-owner-reauth': {
      method: 'POST',
      pathname: '/api/oabc/owner-reauth',
      body: { operation: 'oabc-bots', currentPassword: PASSWORD },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['ok', 'grant', 'operation', 'expiresAt']);
        assert.equal(parsed.ok, true, `${where}.ok must be true`);
        assert.match(parsed.grant, /^[A-Za-z0-9_-]{43}$/, `${where}.grant must be an opaque token`);
        assert.equal(parsed.operation, 'oabc-bots');
        assert.equal(typeof parsed.expiresAt, 'string', `${where}.expiresAt must be a string`);
      },
      validateError: errorShape(['field', 'retryAfterSec']),
    },
    'autopick-preview': {
      method: 'POST', pathname: '/api/autopick/preview', body: { choices: [] },
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, [
          'ordered', 'eligibleCount', 'ineligibleItems', 'changed', 'reasons', 'thresholdsUsed',
          'warnings', 'reserveProviders', 'corrupt',
        ], ['policyError', 'policyCorrupt']);
        assert.ok(Array.isArray(parsed.ordered), `${where}.ordered must be an array`);
        assert.equal(typeof parsed.eligibleCount, 'number', `${where}.eligibleCount must be a number`);
        assert.ok(Array.isArray(parsed.ineligibleItems), `${where}.ineligibleItems must be an array`);
        assert.equal(typeof parsed.changed, 'boolean', `${where}.changed must be a boolean`);
        assertStringArray(parsed.reasons, `${where}.reasons`);
        assertStringArray(parsed.reserveProviders, `${where}.reserveProviders`);
        assert.ok(Array.isArray(parsed.warnings), `${where}.warnings must be an array`);
        assert.equal(typeof parsed.corrupt, 'boolean', `${where}.corrupt must be a boolean`);
      },
      validateError: errorShape(['corrupt']),
    },
    'backup-export': {
      method: 'GET', pathname: '/api/backup/export',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, [
          'schemaVersion', 'exportedAt', 'settings', 'profiles', 'activeProfile', 'departmentsConfig',
        ]);
        assert.equal(parsed.schemaVersion, 2, `${where}.schemaVersion must be 2`);
        assert.equal(typeof parsed.exportedAt, 'string', `${where}.exportedAt must be a string`);
        assertSanitizedSettings(parsed.settings, `${where}.settings`, false);
        assert.ok(Array.isArray(parsed.profiles), `${where}.profiles must be an array`);
        for (const entry of parsed.profiles) assertProfileBody(entry, `${where} profile`);
        if (parsed.activeProfile !== null) assertActiveProfileBody(parsed.activeProfile, `${where}.activeProfile`);
      },
      validateError: errorShape(),
    },
    'backup-import': {
      method: 'POST', pathname: '/api/backup/import', body: {}, expected4xx: [409],
      validateOk: (_parsed, where) => {
        assert.fail(`${where} must never return 2xx while OABC restore is disabled`);
      },
      validateError: errorShape(['disabled']),
    },
    'oabc-snapshot': {
      method: 'GET', pathname: '/api/oabc/snapshot',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, [
          'schemaVersion', 'revision', 'observedAt', 'source', 'home', 'projects', 'bots', 'history',
          'remoteAccessSummary', 'quotaPolicy',
        ]);
        assert.equal(parsed.schemaVersion, 1, `${where}.schemaVersion must be 1`);
        assert.equal(parsed.source, 'live-read-only', `${where}.source must be live-read-only`);
        assert.ok(Array.isArray(parsed.projects), `${where}.projects must be an array`);
        assert.ok(Array.isArray(parsed.bots), `${where}.bots must be an array`);
        assert.ok(Array.isArray(parsed.history), `${where}.history must be an array`);
        assert.ok(parsed.home && typeof parsed.home === 'object', `${where}.home must be an object`);
        assert.ok(parsed.remoteAccessSummary && typeof parsed.remoteAccessSummary === 'object',
          `${where}.remoteAccessSummary must be an object`);
        assertExactKeys(parsed.quotaPolicy, `${where}.quotaPolicy`, [
          'reserveForMode', 'reserve', 'stop', 'highFiveHour',
        ], ['corrupt', 'error']);
      },
      validateError: errorShape(),
    },
    'oabc-bot-work': {
      method: 'GET', pathname: '/api/oabc/bot-work',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['schemaVersion', 'observedAt', 'state', 'bots', 'asks', 'pending', 'truncated']);
        assert.equal(parsed.schemaVersion, 1, `${where}.schemaVersion must be 1`);
        assert.ok(['ready', 'partial', 'unsupported', 'unavailable'].includes(parsed.state), `${where}.state`);
        assert.ok(Array.isArray(parsed.asks), `${where}.asks must be an array`);
        for (const bot of parsed.bots) assertExactKeys(bot, `${where}.bots[]`, ['id', 'name', 'status', 'doing', 'counts']);
      },
      validateError: errorShape(),
    },
    'phone-summary': {
      method: 'GET', pathname: '/api/phone-summary',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['schemaVersion', 'observedAt', 'state', 'waiting', 'bots', 'pending', 'truncated']);
        for (const bot of parsed.bots) assertExactKeys(bot, `${where}.bots[]`, ['name', 'status', 'waiting']);
      },
      validateError: errorShape(),
    },
    'oabc-names': {
      method: 'GET', pathname: '/api/oabc/names',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['schemaVersion', 'departments', 'providers', 'retired']);
        for (const entry of Object.values(parsed.departments)) assertExactKeys(entry, `${where}.departments[]`, ['label', 'bot']);
        for (const entry of Object.values(parsed.providers)) assertExactKeys(entry, `${where}.providers[]`, ['id', 'agents', 'models']);
      },
      validateError: errorShape(),
    },
    'oabc-projects': {
      method: 'GET', pathname: '/api/oabc/projects',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['schemaVersion', 'observedAt', 'state', 'projects', 'truncated']);
        for (const entry of parsed.projects) assertExactKeys(entry, `${where}.projects[]`, ['id', 'name', 'kind']);
      },
      validateError: errorShape(),
    },
    'oabc-reports': {
      method: 'GET', pathname: '/api/oabc/reports',
      validateOk: (parsed, where) => {
        assertExactKeys(parsed, where, ['schemaVersion', 'observedAt', 'state', 'reports', 'unread', 'pending', 'truncated']);
      },
      validateError: errorShape(),
    },
    'oabc-bot-work-open': {
      method: 'POST', pathname: '/api/oabc/bot-work/open', body: { key: 'ask_0000000000000000' }, expectNotFound: true,
      validateOk: (parsed, where) => assertExactKeys(parsed, where, ['ok']),
      validateError: errorShape(['ok']),
    },
    'oabc-write-preview': oabcWriteDisabledFixture('POST', '/api/oabc/write/preview', {
      kind: 'rules', localBotId: LEAK.botId,
    }),
    'oabc-write-confirm': oabcWriteDisabledFixture('POST', '/api/oabc/write/confirm', {
      binding: { kind: 'rules', localBotId: LEAK.botId }, selection: [],
    }),
    'oabc-write-interrupted': oabcWriteDisabledFixture('GET', '/api/oabc/write/interrupted'),
    'oabc-recover-preview': oabcWriteDisabledFixture('POST', '/api/oabc/write/recover/preview', {
      localBotId: LEAK.botId, mode: 'restore-named',
    }),
    'oabc-recover-confirm': oabcWriteDisabledFixture('POST', '/api/oabc/write/recover/confirm', {
      binding: { mode: 'restore-named', localBotId: LEAK.botId }, selection: {},
    }),
    'oabc-write-keep': oabcWriteDisabledFixture('POST', '/api/oabc/write/keep', {
      localBotId: LEAK.botId,
    }),
    'oabc-write-secret-approval': oabcWriteDisabledFixture('POST', '/api/oabc/write/secret-approval', {
      localBotId: LEAK.botId, path: 'notes.md', lineNumbers: [1], action: 'approve',
    }),
    'oabc-backup-settings': oabcWriteDisabledFixture('GET', '/api/oabc/backup/settings'),
    'oabc-backup-settings-save': oabcWriteDisabledFixture('POST', '/api/oabc/backup/settings', {
      enabled: false,
    }),
    'oabc-backup-retry': oabcWriteDisabledFixture('POST', '/api/oabc/backup/retry', {}),
    'oabc-backup-status': oabcWriteDisabledFixture('GET', '/api/oabc/backup/status'),
    'oabc-bots': oabcWriteDisabledFixture('GET', '/api/oabc/bots'),
    'oabc-backup-packs': oabcWriteDisabledFixture('GET', '/api/oabc/backup/packs'),
  };
}

test('P3-7: every registered router-table handler is exercised and returns its explicit allowlist shape', async () => {
  const { store, profileId } = await routeWalkStore();
  // Populate the active snapshot before the walk so `/api/state` and
  // `/api/backup/export` are validated against a real active profile whose
  // worker carries an internal agent slug (the hardest projection case).
  const internal = defaultProfile('Route walk internal agent', [LEAK.deptKey]);
  internal.departments[LEAK.deptKey].workers = [
    { provider: 'claude', agent: LEAK.agentSlug, model: 'opus', effort: 'high' },
  ];
  await saveProfileForFixture(store, internal);
  await store.setActive(internal);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: LEAK.botId, name: LEAK.botName, agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  let cookie = await setupPassword(base);

  const fixtures = routeFixtures(profileId);
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const quotaPolicySnapshot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
  fixtures['quota-policy-save'].body = {
    ...(fixtures['quota-policy-save'].body ?? {}),
    expectedRelationRevision: quotaPolicySnapshot.relationRevision,
  };
  const registered = new Set(API_ROUTES.map((route) => route.id));
  for (const id of registered) {
    if (id === 'oabc-events') continue; // long-lived SSE is validated by its own test
    assert.ok(fixtures[id], `route ${id} has no fixture (a new route must extend the walk)`);
  }
  for (const id of Object.keys(fixtures)) assert.ok(registered.has(id), `fixture ${id} is not a registered route`);
  for (const [id, fixture] of Object.entries(fixtures)) {
    assert.equal(typeof fixture.validateOk, 'function', `fixture ${id} has no explicit 2xx allowlist validator`);
    assert.equal(typeof fixture.validateError, 'function', `fixture ${id} has no explicit 4xx allowlist validator`);
  }

  for (const route of API_ROUTES) {
    if (route.id === 'oabc-events') continue; // long-lived SSE covered by its own test below
    const fixture = fixtures[route.id];
    assert.equal(route.method, fixture.method, `${route.id} method drift`);
    let response: Response;
    if (route.method === 'GET') {
      response = await fetch(`${base}${fixture.pathname}`, { method: route.method, headers: { cookie } });
    } else if (route.method === 'DELETE') {
      // Item 283 G1: profile delete proves a revision; the optional-body routes
      // still accept the JSON envelope (an empty body remains allowed).
      const deleteBody = route.id === 'profiles-delete'
        ? await withSelectionRevision(store, {
            id: fixture.pathname.slice('/api/profiles/'.length),
            expectedRevision: PROFILE_CREATE_REVISION,
          })
        : (fixture.body ?? {});
      response = await fetch(`${base}${fixture.pathname}`, {
        method: route.method,
        headers: { ...jsonHeaders, cookie },
        body: JSON.stringify(deleteBody),
      });
    } else {
      // Profile save/activate carry the CAS envelope; the walk proves the current
      // revision from the same store instead of hard-coding it in the fixture.
      const body = fixture.body ?? {};
      const isActive = route.id === 'active' && body && typeof body === 'object';
      const isSave = route.id === 'profiles-save' && body && typeof body === 'object';
      response = await post(
        base,
        fixture.pathname,
        isActive
          ? await withSelectionRevision(store, body as { id?: unknown })
          : isSave
            ? await withRevision(store, body as { id?: unknown })
            : body,
        { cookie },
      );
    }
    const text = await response.text();
    const where = `${route.method} ${fixture.pathname}`;
    assert.ok(response.status < 500, `${where} must not fail with ${response.status}: ${text.slice(0, 200)}`);
    if (route.id !== 'backup-export') assertNoRawLeak(text, where);
    const parsed = JSON.parse(text);
    if (fixture.expectNotFound) {
      assert.equal(response.status, 404, `${where} should be a handler-level 404`);
      fixture.validateError(parsed, where);
    } else {
      assert.notEqual(response.status, 404, `${where} must reach a handler, not a 404`);
      const is2xx = response.status >= 200 && response.status < 300;
      const expected = (fixture.expected4xx || []).includes(response.status);
      assert.ok(is2xx || expected, `${where} returned ${response.status}: ${text.slice(0, 200)}`);
      // Validate the declared 2xx shape or the declared `{ error, code }` shape;
      // no status ever skips validation.
      if (is2xx) fixture.validateOk(parsed, where);
      else fixture.validateError(parsed, where);
    }
    if (route.id === 'logout' && response.status === 200) {
      // Logout intentionally ends the current credential; re-login so later
      // routes in the table are still exercised as an authenticated owner.
      const relogin = await login(base, PASSWORD);
      assert.equal(relogin.status, 200);
      cookie = (relogin.headers.get('set-cookie') || '').split(';')[0];
    }
  }
});

test('P3-7: SSE snapshot-changed frames use an explicit two-field allowlist on every emission path', async () => {
  const { store } = await routeWalkStore();
  const base = await start(store, { remote: 'off', oabcPollMs: 40 });
  const cookie = await setupPassword(base);
  const controller = new AbortController();
  const events = await fetch(`${base}/api/oabc/events`, { headers: { cookie }, signal: controller.signal });
  assert.equal(events.status, 200);
  const reader = events.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames: string[] = [];
  const readFrame = (timeoutMs: number): Promise<string | null> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const deadline = Date.now() + timeoutMs + 5000;
    let reads = 0;
    const pump = async (): Promise<void> => {
      while (true) {
        if (Date.now() > deadline || ++reads > 100000) { clearTimeout(timer); resolve(null); return; }
        const match = /event: snapshot-changed\ndata: ([^\n]+)\n\n/.exec(buffer);
        if (match) {
          buffer = buffer.slice(match.index + match[0].length);
          frames.push(match[1]);
          clearTimeout(timer);
          resolve(match[1]);
          return;
        }
        const chunk = await reader.read();
        if (chunk.done) {
          clearTimeout(timer);
          resolve(null);
          return;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };
    void pump();
  });
  const validate = (frame: string, where: string): any => {
    assertNoRawLeak(frame, where);
    const parsed = JSON.parse(frame);
    // Every emission path (subscriber callback and the initial refresh) must
    // serialize the same two-field allowlist.
    assert.deepEqual(Object.keys(parsed).sort(), ['observedAt', 'revision']);
    assert.equal(typeof parsed.revision, 'number');
    assert.equal(typeof parsed.observedAt, 'string');
    return parsed;
  };
  const initial = await readFrame(5_000);
  try {
    assert.ok(initial, 'the stream must emit its initial snapshot-changed frame');
    const initialParsed = validate(initial, 'initial SSE frame');

    // A later DATA_DIR change must travel the subscriber path and still be a
    // clean two-field frame. The old test stopped at the initial refresh, so a
    // leak confined to this second emission path was invisible.
    await writeFile(path.join(store.root, 'sse-canary.json'), JSON.stringify({ changed: true }));
    let later: string | null = null;
    let laterParsed: any = null;
    for (let attempt = 0; attempt < 8 && later === null; attempt += 1) {
      const candidate = await readFrame(5_000);
      if (!candidate) break;
      const parsed = validate(candidate, 'later SSE frame');
      if (parsed.revision > initialParsed.revision) {
        later = candidate;
        laterParsed = parsed;
      }
    }
    assert.ok(later && laterParsed, 'a DATA_DIR change must emit a later snapshot-changed frame');
    assert.ok(laterParsed.revision > initialParsed.revision, 'the later frame must carry a newer revision');
  } finally {
    await reader.cancel().catch(() => undefined);
    controller.abort();
  }
});

test('P3-7: active, profiles, departments and a projected save round-trip one dept_ key set', async () => {
  const { store, profileId } = await routeWalkStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  await post(base, '/api/active', await withSelectionRevision(store, { id: profileId }), { cookie });

  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const profileKeys = Object.keys(state.profiles[0].departments);
  const activeKeys = Object.keys(state.active.departments);
  const departmentKeys = state.departments.departments.map((dept: any) => dept.key).sort();
  assert.deepEqual(activeKeys.sort(), profileKeys.sort(), 'active uses the same key set as profiles');
  assert.deepEqual(departmentKeys, profileKeys.slice().sort(), 'departments uses the same key set as profiles');
  for (const key of profileKeys) assert.match(key, /^dept_[a-f0-9]{8}$/);

  // Round-trip the projected keys: the stored profile must still carry the raw key.
  const saved = await post(base, '/api/profiles', await withRevision(store, { ...state.profiles[0] }), { cookie });
  assert.equal(saved.status, 200, await saved.text());
  const stored = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  assert.equal(Object.prototype.hasOwnProperty.call(stored.departments, LEAK.deptKey), true);
  assert.equal(Object.keys(stored.departments).some((key) => /^dept_[a-f0-9]{8}$/.test(key)), false,
    'a projected save never persists an opaque dept_ key');

  // An unmapped opaque-looking key is ignored, not persisted as a new dept.
  const unknownKey = 'dept_deadbeef';
  const withUnknown = await post(base, '/api/profiles', await withRevision(store, {
    ...state.profiles[0],
    departments: { ...state.profiles[0].departments, [unknownKey]: state.profiles[0].departments[profileKeys[0]] },
  }), { cookie });
  assert.equal(withUnknown.status, 200, await withUnknown.text());
  const after = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  assert.equal(Object.prototype.hasOwnProperty.call(after.departments, unknownKey), false);
});

test('P3-7: corrupt quota policy fails Auto-pick closed instead of using DEFAULT_QUOTA_POLICY', async () => {
  const store = await tempStore();
  await writeFile(path.join(store.root, 'quota-policy.json'), JSON.stringify({
    schemaVersion: 1,
    revision: 3,
    updatedAt: new Date().toISOString(),
    policy: {
      schemaVersion: 1,
      defaults: { reserve: { fiveHour: 96, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
      overrides: {},
      reserveFor: { mode: 'main', bots: [] },
      unknown: { allowActive: false, allowMismatch: false, allowCoordinatorForWorkers: false },
      maxCacheAgeMinutes: 15,
      zeroPercentWithoutResetIsUnknown: true,
      highFiveHour: 50,
    },
  }));
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const response = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
  }, { cookie });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  assert.equal(body.corrupt, true);
  assert.equal(body.eligibleCount, 0, 'no pick may pass on default thresholds when the policy is corrupt');
  assert.deepEqual(body.ordered, []);
  assert.equal(body.ineligibleItems.length, 1);
});

test('P3-7: EN mode returns no Thai server quota/warning/auto-pick text', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const thai = /[\u0E00-\u0E7F]/;
  const state = await (await fetch(`${base}/api/state?lang=en`, { headers: { cookie } })).json() as any;
  if (state.quota && state.quota.error) assert.equal(thai.test(state.quota.error), false, state.quota.error);
  for (const warning of state.warnings) assert.equal(thai.test(warning), false, warning);
  const warnings = await post(base, '/api/warnings?lang=en', {
    schemaVersion: 2, id: crypto.randomUUID(), name: 'EN profile', blocked: [],
    departments: {
      design: {
        workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
        reviewersEnabled: false, reviewers: [], compensation: {}, blocked: [],
      },
    },
  }, { cookie });
  assert.equal(warnings.status, 200);
  const warningBody = await warnings.json() as any;
  for (const warning of warningBody.warnings) assert.equal(thai.test(warning), false, warning);
  const preview = await post(base, '/api/autopick/preview?lang=en', {
    choices: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
  }, { cookie });
  assert.equal(preview.status, 200);
  const previewBody = await preview.json() as any;
  for (const reason of previewBody.reasons) assert.equal(thai.test(reason), false, reason);
});

test('P3-8 M1.2/M2: quota pool mapping is projected and a scrubbed choice is rejected on save', async () => {
  const { store, profileId } = await routeWalkStore();
  const thresholdsPath = path.join(store.root, 'sunday', 'thresholds.json');
  const latestPath = path.join(store.root, 'sunday', 'latest.json');
  await fsp.mkdir(path.dirname(thresholdsPath), { recursive: true });
  await writeFile(thresholdsPath, JSON.stringify({
    version: 1,
    reserveProvider: 'claude',
    gates: {
      stop: { fiveHour: 90, weekly: 95, monthly: 98 },
      reserve: { fiveHour: 65, weekly: 75 },
      highFiveHour: 50,
    },
    maxCacheAgeMinutes: 60,
    antigravityPools: { [LEAK.poolId]: 'Raw Group Name' },
    zeroPercentWithoutResetIsUnknown: true,
  }));
  await writeFile(latestPath, JSON.stringify({
    runAtUtc: new Date().toISOString(),
    providers: [{
      key: 'antigravity',
      units: [{
        pool: LEAK.poolId,
        windows: { fiveHour: { usedPercent: 10, resetsAt: Date.now() + 3_600_000, windowMinutes: 300 } },
      }],
    }],
  }));
  await store.saveSettings({ sundayThresholdsPath: thresholdsPath, sundayLatestReadingPath: latestPath });

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  for (const source of ['/api/quota', '/api/state?lang=en']) {
    const response = await fetch(`${base}${source}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const text = await response.text();
    const parsed = JSON.parse(text);
    const snapshot = source === '/api/quota' ? parsed : parsed.quota;
    assertNoRawLeak(text, source);
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.thresholds || {}, 'antigravityPools'), false,
      `${source} must not echo Sunday's pool mapping`);
    for (const unit of snapshot.units) {
      if (unit.pool !== null) assert.match(unit.pool, /^pool_[a-f0-9]{8}$/, `${source} pool must be opaque`);
    }
  }

  // A state row that carries the display-only projection must not be persisted.
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const exposed = state.profiles.find((entry: any) => entry.id === profileId);
  assert.ok(exposed);
  const key = Object.keys(exposed.departments)[0];
  const scrubbed = {
    ...exposed,
    departments: {
      [key]: {
        ...exposed.departments[key],
        workers: [{ provider: 'claude', agent: 'agent', model: 'model_12345678', effort: 'high' }],
      },
    },
  };
  const rejected = await post(base, '/api/profiles', await withRevision(store, scrubbed), { cookie });
  const rejectedText = await rejected.text();
  assert.equal(rejected.status, 400, rejectedText);
  assert.ok(!rejectedText.includes('agent_'), rejectedText);
  const stored = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  const storedWorker = Object.values(stored.departments)[0].workers[0];
  assert.equal(storedWorker.agent, 'claude', 'a scrubbed agent is never written back');

  // A real selectable option set still saves successfully.
  const saved = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    departments: {
      [key]: {
        ...exposed.departments[key],
        workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
      },
    },
  }), { cookie });
  assert.equal(saved.status, 200, await saved.text());
});

test('P3-8 fix1: save and activation fail closed when the option catalog cannot be loaded', async () => {
  const { store, profileId } = await routeWalkStore();
  // Point the catalog at a file that does not exist so `store.options()` throws.
  await store.saveSettings({ optionsPath: path.join(store.root, 'sunday', 'missing-options.json') });
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const exposed = state.profiles.find((entry: any) => entry.id === profileId);
  assert.ok(exposed);
  const exposedKey = Object.keys(exposed.departments)[0];
  const inventedChoice = { provider: 'invented-provider', agent: 'invented-agent', model: 'invented-model', effort: '' };

  // (a) save: unreadable catalog + invented values -> error, nothing written.
  const saveResponse = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    departments: { [exposedKey]: { ...exposed.departments[exposedKey], workers: [inventedChoice] } },
  }), { cookie });
  const saveText = await saveResponse.text();
  assert.equal(saveResponse.status, 503, saveText);
  assert.equal(JSON.parse(saveText).code, 'WRITE_FAILED');
  const afterSave = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  const afterSaveKey = Object.keys(afterSave.departments)[0];
  assert.equal(afterSave.departments[afterSaveKey].workers[0].agent, 'claude', 'unreadable catalog save writes nothing');

  // (a) activation: a legacy profile with invented values must not be activated.
  await saveProfileForFixture(store, {
    ...afterSave,
    departments: {
      ...afterSave.departments,
      [afterSaveKey]: { ...afterSave.departments[afterSaveKey], workers: [inventedChoice] },
    },
  });
  const activeResponse = await post(base, '/api/active', await withSelectionRevision(store, { id: profileId }), { cookie });
  const activeText = await activeResponse.text();
  assert.equal(activeResponse.status, 503, activeText);
  assert.equal(JSON.parse(activeText).code, 'WRITE_FAILED');
  assert.equal(await store.activeProfile(), null, 'unreadable catalog activation writes nothing');
});

test('P3-8 fix1: display placeholders are rejected even when the raw catalog contains them', async () => {
  const { store, profileId } = await routeWalkStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: {
        label: 'Claude',
        agentIds: ['agent', 'claude'],
        models: [{ id: 'opus', efforts: ['high'] }, { id: 'model_12345678', efforts: [''] }],
      },
    },
    departments: {},
  }));
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const exposed = state.profiles.find((entry: any) => entry.id === profileId);
  assert.ok(exposed);
  const exposedKey = Object.keys(exposed.departments)[0];

  // (b) save: `agent` is in the raw catalog but is a display placeholder.
  const saveResponse = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    departments: {
      [exposedKey]: {
        ...exposed.departments[exposedKey],
        workers: [{ provider: 'claude', agent: 'agent', model: 'opus', effort: 'high' }],
      },
    },
  }), { cookie });
  const saveText = await saveResponse.text();
  assert.equal(saveResponse.status, 400, saveText);
  const afterSave = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  const afterSaveKey = Object.keys(afterSave.departments)[0];
  assert.equal(afterSave.departments[afterSaveKey].workers[0].agent, 'claude', 'placeholder save writes nothing');

  // A placeholder model that the raw catalog lists is rejected too.
  const modelResponse = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    departments: {
      [exposedKey]: {
        ...exposed.departments[exposedKey],
        workers: [{ provider: 'claude', agent: 'claude', model: 'model_12345678', effort: '' }],
      },
    },
  }), { cookie });
  assert.equal(modelResponse.status, 400, await modelResponse.text());

  // (b) activation: a stored placeholder choice is rejected before activation.
  await saveProfileForFixture(store, {
    ...afterSave,
    departments: {
      ...afterSave.departments,
      [afterSaveKey]: {
        ...afterSave.departments[afterSaveKey],
        workers: [{ provider: 'claude', agent: 'agent', model: 'opus', effort: 'high' }],
      },
    },
  });
  const activeResponse = await post(base, '/api/active', await withSelectionRevision(store, { id: profileId }), { cookie });
  assert.equal(activeResponse.status, 400, await activeResponse.text());
  assert.equal(await store.activeProfile(), null, 'placeholder activation writes nothing');

  // (c) a real selectable value is still accepted on save and activation.
  const validSave = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    departments: {
      [exposedKey]: {
        ...exposed.departments[exposedKey],
        workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
      },
    },
  }), { cookie });
  assert.equal(validSave.status, 200, await validSave.text());
  const validActive = await post(base, '/api/active', await withSelectionRevision(store, { id: profileId }), { cookie });
  assert.equal(validActive.status, 200, await validActive.text());
  assert.equal((await store.activeProfile())?.id, profileId);
});

test('P3-8 M1.3: a validation error never echoes the raw department key', async () => {
  const { store } = await routeWalkStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const profile = defaultProfile('Validation error profile', [LEAK.deptKey]);
  (profile.departments[LEAK.deptKey] as unknown as Record<string, unknown>).workers = 'not-an-array';
  const response = await post(base, '/api/profiles', await withRevision(store, profile), { cookie });
  const text = await response.text();
  assert.equal(response.status, 400, text);
  assertNoRawLeak(text, 'validation error');
  assert.equal(text.includes(LEAK.deptKey), false);
});

test('P3-8 M1.1/M1.2: remote backup with a populated active profile leaks no raw agent, pool, dept or bot id', async () => {
  const { store } = await routeWalkStore();
  const internal = defaultProfile('Remote backup internal agent', [LEAK.deptKey]);
  internal.departments[LEAK.deptKey].workers = [
    { provider: 'claude', agent: LEAK.agentSlug, model: 'opus', effort: 'high' },
  ];
  await saveProfileForFixture(store, internal);
  await store.setActive(internal);
  await store.saveSettings({ coordinatorProvider: LEAK.botName });
  await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({
    version: 1,
    hidden: [LEAK.deptKey],
    overrides: { [LEAK.deptKey]: { label: `override ${LEAK.botName}` } },
    custom: [{ key: 'custom-leak', label: `group ${LEAK.poolId}`, bot: LEAK.botName }],
  }));
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: LEAK.botId, name: LEAK.botName, agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'tailscale-funnel', cliRunner: runner });
  const cookie = await setupPassword(base);
  const response = await fetch(`${base}/api/backup/export`, { headers: { ...proxyHeaders, cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assertNoRawLeak(text, 'remote backup export');
  const backup = JSON.parse(text) as any;
  for (const field of SOURCE_PATH_FIELDS) assert.equal(Object.hasOwn(backup.settings, field), false);
  const activeDepartment = Object.values(backup.activeProfile.departments as Record<string, any>)[0];
  const activeWorker = activeDepartment.workers[0];
  assert.equal(activeWorker.agent, 'agent', 'the internal agent slug is projected, never echoed');
  for (const entry of backup.departmentsConfig.custom) {
    assert.equal(String(entry.label).includes(LEAK.poolId), false, 'config labels go through the allowlist');
  }
  const override = Object.values(backup.departmentsConfig.overrides)[0] as any;
  if (override && override.label !== undefined) {
    assert.equal(String(override.label).includes(LEAK.botName), false, 'override labels go through the allowlist');
  }
});

async function writeQuotaFixture(
  store: Store,
  pools: Record<string, string>,
  units: Array<{ pool: string; fiveHour: number; weekly?: number }>,
): Promise<void> {
  const dir = path.join(store.root, 'sunday');
  await fsp.mkdir(dir, { recursive: true });
  const thresholdsPath = path.join(dir, 'thresholds.json');
  await writeFile(thresholdsPath, JSON.stringify({
    version: 1,
    reserveProvider: 'claude',
    gates: {
      stop: { fiveHour: 90, weekly: 95, monthly: 98 },
      reserve: { fiveHour: 65, weekly: 75 },
      highFiveHour: 50,
    },
    maxCacheAgeMinutes: 60,
    antigravityPools: pools,
    zeroPercentWithoutResetIsUnknown: true,
  }));
  const latestPath = path.join(dir, 'latest.json');
  const now = Date.now();
  await writeFile(latestPath, JSON.stringify({
    runAtUtc: new Date(now).toISOString(),
    providers: [{
      key: 'antigravity',
      units: units.map((unit) => ({
        pool: unit.pool,
        windows: {
          fiveHour: { usedPercent: unit.fiveHour, resetsAt: now + 3_600_000, windowMinutes: 300 },
          ...(unit.weekly !== undefined
            ? { weekly: { usedPercent: unit.weekly, resetsAt: now + 7 * 86_400_000, windowMinutes: 10_080 } }
            : {}),
        },
      })),
    }],
  }));
  await store.saveSettings({ sundayThresholdsPath: thresholdsPath, sundayLatestReadingPath: latestPath });
}

async function hiddenEffortStore(): Promise<{ store: Store; profileId: string; effort: string }> {
  const store = await tempStore();
  const effort = 'audit-effort-cinder-26021';
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high', effort] }] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'claude' });
  const profile = defaultProfile('Hidden effort profile', ['design']);
  profile.departments.design.workers = [
    { provider: 'claude', agent: 'claude', model: 'opus', effort },
  ];
  const saved = await saveProfileForFixture(store, profile);
  return { store, profileId: saved.id, effort };
}

test('P3-9 N2/M1: a stored blocklist reason never relays agent, pool or group ids on state, backup or Auto-pick', async () => {
  const store = await tempStore();
  const groupName = 'Group Cobalt Audit';
  await writeQuotaFixture(store, { [LEAK.poolId]: groupName }, [{ pool: LEAK.poolId, fiveHour: 10 }]);
  const profile = defaultProfile('Reason leak profile', [LEAK.deptKey]);
  profile.departments[LEAK.deptKey].workers = [
    { provider: 'claude', agent: LEAK.agentSlug, model: 'opus', effort: 'high' },
  ];
  await saveProfileForFixture(store, profile);
  await store.setActive(profile);
  await store.saveSettings({
    globalBlocked: [{
      id: 'reason-leak',
      provider: '*',
      model: '*',
      effort: '*',
      // R2: standalone, and joined to `-`, `_` or a letter/digit. The joined
      // forms used to slip through whole-token matching.
      reason: `owner note ${LEAK.agentSlug} ${LEAK.poolId} ${groupName} | ${LEAK.agentSlug}-v2 ${LEAK.poolId}_old x-${LEAK.deptKey} ${groupName}-audit ${LEAK.agentSlug}2`,
    }],
  });
  const base = await start(store, { remote: 'tailscale-funnel' });
  const cookie = await setupPassword(base);

  const stateResponse = await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, cookie } });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  for (const joined of [`${LEAK.agentSlug}-v2`, `${LEAK.poolId}_old`, `x-${LEAK.deptKey}`, `${groupName}-audit`, `${LEAK.agentSlug}2`]) {
    assert.equal(stateText.includes(joined), false, `state must redact a joined identifier: ${joined}`);
  }
  assert.equal(stateText.includes(LEAK.agentSlug), false, 'state must not relay the agent slug');
  assert.equal(stateText.includes(LEAK.poolId), false, 'state must not relay the raw pool id');
  assert.equal(stateText.includes(groupName), false, 'state must not relay the group name');

  const backupResponse = await fetch(`${base}/api/backup/export`, { headers: { ...proxyHeaders, cookie } });
  const backupText = await backupResponse.text();
  assert.equal(backupResponse.status, 200, backupText);
  assert.equal(backupText.includes(LEAK.agentSlug), false, 'remote backup must not relay the agent slug');
  assert.equal(backupText.includes(LEAK.poolId), false, 'remote backup must not relay the raw pool id');
  assert.equal(backupText.includes(groupName), false, 'remote backup must not relay the group name');

  const previewResponse = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'antigravity', agent: 'antigravity', model: 'gemini-3-flash', effort: 'high' }],
  }, { ...proxyHeaders, cookie });
  const previewText = await previewResponse.text();
  assert.equal(previewResponse.status, 200, previewText);
  assert.equal(previewText.includes(LEAK.agentSlug), false, 'Auto-pick must not relay the agent slug');
  assert.equal(previewText.includes(LEAK.poolId), false, 'Auto-pick must not relay the raw pool id');
  assert.equal(previewText.includes(groupName), false, 'Auto-pick must not relay the group name');
  const preview = JSON.parse(previewText) as any;
  assert.equal(preview.ineligibleItems[0].status, 'blocked');
});

test('P3-9 N2/M2: a rename-only Legacy save keeps a hidden stored effort byte-for-byte, a real clear still clears', async () => {
  const { store, profileId, effort } = await hiddenEffortStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const exposed = state.profiles.find((entry: any) => entry.id === profileId);
  assert.ok(exposed);
  const key = Object.keys(exposed.departments)[0];
  assert.equal(exposed.departments[key].workers[0].effort, '__redacted__',
    'state must distinguish a hidden effort from a truly empty one');

  const renameOnly = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    name: 'Renamed only',
  }), { cookie });
  assert.equal(renameOnly.status, 200, await renameOnly.text());
  const afterRename = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  assert.equal(afterRename.name, 'Renamed only');
  assert.equal(Object.values(afterRename.departments)[0].workers[0].effort, effort,
    'a rename-only save must keep the stored effort byte-for-byte');

  const cleared = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    name: 'Renamed only',
    departments: {
      [key]: {
        ...exposed.departments[key],
        workers: [{ ...exposed.departments[key].workers[0], effort: '' }],
      },
    },
  }), { cookie });
  assert.equal(cleared.status, 200, await cleared.text());
  const afterClear = (await store.listProfiles()).find((entry) => entry.id === profileId)!;
  assert.equal(Object.values(afterClear.departments)[0].workers[0].effort, '',
    'an owner clear is not confused with the redaction marker');
});

test('P3-9 N2/Low: an Auto-pick stop reason uses pool_<sha8> and never the raw pool name', async () => {
  const store = await tempStore();
  await writeQuotaFixture(store, { flash: 'Flash Group' }, [{ pool: 'flash', fiveHour: 95 }]);
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const response = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'antigravity', agent: 'antigravity', model: 'gemini-3-flash', effort: 'high' }],
  }, { cookie });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  assert.equal(body.ineligibleItems[0].status, 'stop');
  const opaque = `pool_${crypto.createHash('sha256').update('flash').digest('hex').slice(0, 8)}`;
  assert.ok(body.ineligibleItems[0].reason.includes(opaque), body.ineligibleItems[0].reason);
  assert.equal(body.ineligibleItems[0].reason.includes('flash'), false,
    'the raw pool name must never appear in an Auto-pick reason');
});

test('P3-9 N3: duplicating a profile that holds a hidden effort keeps the stored effort', async () => {
  const { store, profileId, effort } = await hiddenEffortStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const source = state.profiles.find((entry: any) => entry.id === profileId);
  assert.ok(source);
  const created = await post(base, '/api/profiles/new', { name: 'Duplicate' }, { cookie });
  const createdText = await created.text();
  assert.equal(created.status, 200, createdText);
  const createdProfile = (JSON.parse(createdText) as any).profile;
  const copy = {
    ...source,
    id: createdProfile.id,
    name: 'Duplicate',
  };
  const saved = await post(base, '/api/profiles', await withRevision(store, copy), { cookie });
  assert.equal(saved.status, 200, await saved.text());
  const stored = (await store.listProfiles()).find((entry) => entry.id === createdProfile.id)!;
  assert.equal(Object.values(stored.departments)[0].workers[0].effort, effort,
    'a duplicate with the redaction marker restores the source effort');
});

test('P3-9 N1: a Legacy settings edit and a rename-only save leave blocklist fields and profile names unchanged', async () => {
  const store = await tempStore();
  await writeQuotaFixture(
    store,
    { flash: 'Flash Group', pro: 'Pro Group' },
    [{ pool: 'flash', fiveHour: 10 }, { pool: 'pro', fiveHour: 10 }],
  );
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: {
        label: 'Antigravity',
        agentIds: ['antigravity'],
        models: [
          { id: 'gemini-3-flash', efforts: ['high'] },
          { id: 'gemini-3-pro', efforts: ['high'] },
        ],
      },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'antigravity' });
  const globalBlocked = [
    { id: 'rule-flash', provider: 'antigravity', model: 'gemini-3-flash', effort: 'high', reason: 'owner policy one' },
    { id: 'rule-pro', provider: 'antigravity', model: 'gemini-3-pro', effort: '*', reason: 'owner policy two' },
    // R3: a structured value that is *exactly* a registered pool token. A
    // scrubber applied to `model` alone rewrites this even under whole-token
    // matching, so control d fails on this test by itself.
    { id: 'rule-exact', provider: 'antigravity', model: 'flash', effort: '*', reason: 'exact token policy' },
  ];
  await store.saveSettings({ globalBlocked });
  const profile = defaultProfile('Reviewer flash team', ['design']);
  profile.blocked = [{ id: 'profile-rule', provider: 'antigravity', model: 'gemini-3-flash', effort: '*', reason: 'profile policy' }];
  profile.departments.design.blocked = [
    { id: 'dept-rule', provider: 'antigravity', model: 'gemini-3-pro', effort: '*', reason: 'dept policy' },
  ];
  const savedProfile = await saveProfileForFixture(store, profile);

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const stateResponse = await fetch(`${base}/api/state`, { headers: { cookie } });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const state = JSON.parse(stateText) as any;
  assert.deepEqual(state.settings.globalBlocked, globalBlocked,
    'a structured blocklist is never rewritten by the reason scrubber');
  const stateProfile = state.profiles.find((entry: any) => entry.id === savedProfile.id);
  assert.ok(stateProfile);
  assert.equal(stateProfile.name, 'Reviewer flash team', 'a pool name never rewrites the profile name');
  assert.equal(stateProfile.blocked[0].model, 'gemini-3-flash');
  const stateKey = Object.keys(stateProfile.departments)[0];
  assert.equal(stateProfile.departments[stateKey].blocked[0].model, 'gemini-3-pro');

  // What the Legacy blocklist editor does: echo the state rules back.
  const settingsSave = await post(base, '/api/settings', {
    globalBlocked: state.settings.globalBlocked,
  }, { cookie });
  assert.equal(settingsSave.status, 200, await settingsSave.text());
  assert.deepEqual((await store.getSettings()).globalBlocked, globalBlocked,
    'a Legacy settings edit persists the blocklist byte-for-byte');

  // What a rename-only Legacy profile save does.
  const rename = await post(base, '/api/profiles', await withRevision(store, {
    ...stateProfile,
    name: 'Reviewer flash team (renamed)',
  }), { cookie });
  assert.equal(rename.status, 200, await rename.text());
  const stored = (await store.listProfiles()).find((entry) => entry.id === savedProfile.id)!;
  assert.equal(stored.name, 'Reviewer flash team (renamed)');
  assert.equal(stored.blocked[0].model, 'gemini-3-flash');
  assert.equal(Object.values(stored.departments)[0].blocked[0].model, 'gemini-3-pro');

  // The round-tripped blocklist still blocks the public model.
  const preview = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'antigravity', agent: 'antigravity', model: 'gemini-3-flash', effort: 'high' }],
  }, { cookie });
  const previewText = await preview.text();
  assert.equal(preview.status, 200, previewText);
  const previewBody = JSON.parse(previewText) as any;
  assert.equal(previewBody.ineligibleItems[0].status, 'blocked');
  assert.equal(previewBody.eligibleCount, 0);
});

test('P3-9 R1: a catalog agent id equal to the coordinator provider key is never rewritten', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  // Same shape as the N1 fixture: the provider key is also listed as an agent
  // id, so `registerOptionsRawIdentifiers` learns it as a private agent slug.
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: {
        label: 'Antigravity',
        agentIds: ['antigravity'],
        models: [{ id: 'gemini-3-flash', efforts: ['high'] }],
      },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'antigravity' });
  const profile = defaultProfile('Coordinator round-trip', ['design']);
  await saveProfileForFixture(store, profile);
  await store.setActive(profile);

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const stateResponse = await fetch(`${base}/api/state`, { headers: { cookie } });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const state = JSON.parse(stateText) as any;
  assert.equal(state.settings.coordinatorProvider, 'antigravity',
    'the structured coordinatorProvider is never pattern-rewritten');
  assert.equal(state.active.coordinatorProvider, 'antigravity',
    'the active snapshot keeps the provider key');

  // What the settings panel sends back after rendering the state value.
  const save = await post(base, '/api/settings', {
    coordinatorProvider: state.settings.coordinatorProvider,
  }, { cookie });
  const saveText = await save.text();
  assert.equal(save.status, 200, saveText);
  assert.equal((JSON.parse(saveText) as any).settings.coordinatorProvider, 'antigravity');
  assert.equal((await store.getSettings()).coordinatorProvider, 'antigravity',
    'a settings save must never persist a projected value');

  // An unknown stored value is hidden behind the same opaque `provider_<sha8>`
  // form the option rows use, and echoing that projection back is restored from
  // disk instead of being written.
  const unknown = 'private-coordinator-slug';
  await store.saveSettings({ coordinatorProvider: unknown });
  const hiddenState = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  assert.equal(hiddenState.settings.coordinatorProvider.startsWith('provider_'), true,
    'an unknown coordinator provider is projected to an opaque id');
  assert.equal(JSON.stringify(hiddenState).includes(unknown), false,
    'the raw unknown coordinator provider never reaches the state body');
  const hiddenSave = await post(base, '/api/settings', {
    coordinatorProvider: hiddenState.settings.coordinatorProvider,
  }, { cookie });
  assert.equal(hiddenSave.status, 200, await hiddenSave.text());
  assert.equal((await store.getSettings()).coordinatorProvider, unknown,
    'the projected opaque coordinator value is restored from disk, never written');
});

test('P3-9 S1: a projected catalog provider picked from the settings list is saved as the real key', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: {
        label: 'Antigravity',
        agentIds: ['antigravity'],
        models: [{ id: 'gemini-3-flash', efforts: ['high'] }],
      },
      // A provider key outside the closed public vocabulary: the settings list
      // only offers its opaque `provider_<sha8>` projection.
      mycustomprov: {
        label: 'My custom provider',
        agentIds: ['customagent'],
        models: [{ id: 'custom-model', efforts: [] }],
      },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'Claude' });
  const projectedCustom = `provider_${crypto.createHash('sha256').update('mycustomprov').digest('hex').slice(0, 8)}`;

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const providerIds = Object.keys(state.options.optionsByProvider);
  assert.deepEqual(providerIds.slice().sort(), ['antigravity', projectedCustom].sort(),
    'the non-vocabulary catalog provider is offered as its opaque projection');
  assert.equal(JSON.stringify(state).includes('mycustomprov'), false,
    'the raw non-vocabulary provider never reaches the state body');

  const save = await post(base, '/api/settings', {
    coordinatorProvider: projectedCustom,
    currentPassword: PASSWORD,
  }, { cookie });
  const saveText = await save.text();
  assert.equal(save.status, 200, saveText);
  assert.equal((await store.getSettings()).coordinatorProvider, 'mycustomprov',
    'a provider picked from the projected list is stored as the real catalog key');
  assert.equal((JSON.parse(saveText) as any).settings.coordinatorProvider, projectedCustom,
    'the response still shows only the public projection');
});

test('P3-9 S1: a forged projected provider is rejected and settings.json is untouched', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      mycustomprov: { label: 'My custom provider', agentIds: ['customagent'], models: [] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'claude' });

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const settingsFile = path.join(store.root, 'settings.json');
  const before = await readFile(settingsFile, 'utf8');
  const forged = 'provider_0000dead';
  const save = await post(base, '/api/settings', {
    coordinatorProvider: forged,
    currentPassword: PASSWORD,
  }, { cookie });
  const saveText = await save.text();
  assert.equal(save.status, 400, saveText);
  assert.equal((JSON.parse(saveText) as any).code, 'INVALID_SETTINGS');
  assert.equal(await readFile(settingsFile, 'utf8'), before,
    'an unmatched projected provider must not write settings.json');
  assert.equal((await store.getSettings()).coordinatorProvider, 'claude');
});

test('P3-9 S2: the Auto-pick preview resolves a projected coordinator before the reserve gates', async () => {
  const store = await tempStore();
  // `opencode-go` is an agent alias that the quota policy resolves to
  // `opencodeGo`; it is not in the public provider vocabulary, so the state
  // value the Legacy UI echoes back is a projection.
  await store.saveSettings({ coordinatorProvider: 'opencode-go' });
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const projected = state.settings.coordinatorProvider;
  assert.match(projected, /^provider_[a-f0-9]{8}$/);

  const preview = await post(base, '/api/autopick/preview', {
    coordinatorProvider: projected,
    choices: [],
    role: 'worker',
  }, { cookie });
  const previewText = await preview.text();
  assert.equal(preview.status, 200, previewText);
  const result = JSON.parse(previewText) as any;
  assert.deepEqual(result.reserveProviders, ['opencodeGo'],
    'the preview must run the reserve gates against the real provider, not its projection');
});

test('P3-9 T1: the Auto-pick preview never reveals a raw catalog provider key', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: {
        label: 'Antigravity',
        agentIds: ['antigravity'],
        models: [{ id: 'gemini-3-flash', efforts: ['high'] }],
      },
      mycustomprov: {
        label: 'My custom provider',
        agentIds: ['customagent'],
        models: [{ id: 'custom-model', efforts: [] }],
      },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'Claude' });
  const projectedCustom = `provider_${crypto.createHash('sha256').update('mycustomprov').digest('hex').slice(0, 8)}`;

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);

  // A projected catalog provider picked from the settings list is resolved
  // server-side; the reserve set in the response must still show the projection.
  const picked = await post(base, '/api/autopick/preview', {
    coordinatorProvider: projectedCustom,
    role: 'coordinator',
    choices: [],
  }, { cookie });
  const pickedText = await picked.text();
  assert.equal(picked.status, 200, pickedText);
  assert.deepEqual((JSON.parse(pickedText) as any).reserveProviders, [projectedCustom],
    'the resolved catalog key is projected in the preview response');
  assert.equal(pickedText.includes('mycustomprov'), false,
    'the raw catalog provider never reaches the preview body');

  // The same when the stored coordinator itself is the non-vocabulary key and
  // the body sends no `coordinatorProvider`.
  await store.saveSettings({ coordinatorProvider: 'mycustomprov' });
  const storedPreview = await post(base, '/api/autopick/preview', { choices: [] }, { cookie });
  const storedText = await storedPreview.text();
  assert.equal(storedPreview.status, 200, storedText);
  assert.deepEqual((JSON.parse(storedText) as any).reserveProviders, [projectedCustom],
    'a stored non-vocabulary coordinator is projected in the preview response');
  assert.equal(storedText.includes('mycustomprov'), false,
    'a stored raw coordinator provider never reaches the preview body');
});

test('P3-9 T2: an unchanged echo of a vocabulary-normalised coordinator is not a change', async () => {
  const store = await tempStore();
  await store.saveSettings({ coordinatorProvider: 'Claude' });
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  assert.equal(state.settings.coordinatorProvider, 'claude',
    'state shows the public projection of the stored value');

  const settingsFile = path.join(store.root, 'settings.json');
  const before = await readFile(settingsFile, 'utf8');
  // What the settings panel sends on every save it did not change, with no
  // owner password typed.
  const save = await post(base, '/api/settings', {
    coordinatorProvider: state.settings.coordinatorProvider,
  }, { cookie });
  const saveText = await save.text();
  assert.equal(save.status, 200, saveText);
  assert.equal((JSON.parse(saveText) as any).settings.coordinatorProvider, 'claude');
  assert.equal(await readFile(settingsFile, 'utf8'), before,
    'an unchanged save leaves settings.json byte-identical');
  assert.equal((await store.getSettings()).coordinatorProvider, 'Claude',
    'the stored mixed-case value is never rewritten to its projection');
});

test('P3-9 T3: an unresolved opaque display shape is rejected case-insensitively', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      mycustomprov: { label: 'My custom provider', agentIds: ['customagent'], models: [] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'claude' });
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const settingsFile = path.join(store.root, 'settings.json');
  const before = await readFile(settingsFile, 'utf8');
  for (const forged of ['provider_F548F812', 'provider_0000DEAD', 'model_deadbeef', 'agent_deadbeef', 'pool_deadbeef']) {
    const save = await post(base, '/api/settings', {
      coordinatorProvider: forged,
      currentPassword: PASSWORD,
    }, { cookie });
    const text = await save.text();
    assert.equal(save.status, 400, `${forged}: ${text}`);
    assert.equal((JSON.parse(text) as any).code, 'INVALID_SETTINGS', forged);
  }
  assert.equal(await readFile(settingsFile, 'utf8'), before,
    'no rejected display shape writes settings.json');

  const projectedCustom = `provider_${crypto.createHash('sha256').update('mycustomprov').digest('hex').slice(0, 8)}`;
  const padded = await post(base, '/api/settings', {
    coordinatorProvider: ` ${projectedCustom} `,
    currentPassword: PASSWORD,
  }, { cookie });
  assert.equal(padded.status, 200, await padded.text());
  assert.equal((await store.getSettings()).coordinatorProvider, 'mycustomprov',
    'a padded projection is trimmed and resolved to its catalog key');
});

test('P3-9 R4: an unchanged Legacy blocklist echo keeps the stored owner reason', async () => {
  const store = await tempStore();
  await writeQuotaFixture(store, { flash: 'Flash Group' }, [{ pool: 'flash', fiveHour: 10 }]);
  const rawReason = 'antigravity is too pro for flash work';
  await store.saveSettings({
    globalBlocked: [{
      id: 'reason-round-trip',
      provider: 'antigravity',
      model: 'gemini-3-flash',
      effort: '*',
      reason: rawReason,
    }],
  });
  const profile = defaultProfile('Reason round-trip', ['design']);
  profile.blocked = [{ id: 'profile-reason', provider: 'antigravity', model: 'gemini-3-flash', effort: '*', reason: rawReason }];
  profile.departments.design.blocked = [
    { id: 'dept-reason', provider: 'antigravity', model: 'gemini-3-flash', effort: '*', reason: rawReason },
  ];
  const savedProfile = await saveProfileForFixture(store, profile);

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  // The read path still hides the pool name.
  assert.equal(state.settings.globalBlocked[0].reason.includes('flash'), false,
    'state still redacts the pool name in a reason');

  // What the Legacy blocklist editor does when another rule is added: echo the
  // projected rules back. The stored reason must not be replaced by the text.
  const save = await post(base, '/api/settings', {
    globalBlocked: state.settings.globalBlocked,
  }, { cookie });
  assert.equal(save.status, 200, await save.text());
  assert.equal((await store.getSettings()).globalBlocked[0].reason, rawReason,
    'a settings save must not overwrite a stored reason with its projection');

  // Same rule for profile and department blocklists on a rename-only save.
  const stateProfile = state.profiles.find((entry: any) => entry.id === savedProfile.id);
  assert.ok(stateProfile);
  assert.equal(stateProfile.blocked[0].reason.includes('flash'), false);
  const rename = await post(base, '/api/profiles', await withRevision(store, {
    ...stateProfile,
    name: 'Reason round-trip renamed',
  }), { cookie });
  assert.equal(rename.status, 200, await rename.text());
  const stored = (await store.listProfiles()).find((entry) => entry.id === savedProfile.id)!;
  assert.equal(stored.blocked[0].reason, rawReason,
    'a rename-only save must not overwrite the profile reason');
  assert.equal(Object.values(stored.departments)[0].blocked[0].reason, rawReason,
    'a rename-only save must not overwrite the department reason');
});

test('P3-9 R5: a duplicate whose hidden effort matches several profiles fails closed', async () => {
  const store = await tempStore();
  const effortA = 'audit-effort-alpha-33021';
  const effortB = 'audit-effort-beta-44032';
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: [effortA, effortB] }] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'claude' });
  const saveProfileWithEffort = async (name: string, effort: string): Promise<{ id: string }> => {
    const profile = defaultProfile(name, ['design']);
    profile.departments.design.workers = [{ provider: 'claude', agent: 'claude', model: 'opus', effort }];
    return saveProfileForFixture(store, profile);
  };
  const sourceA = await saveProfileWithEffort('Source A', effortA);
  const sourceB = await saveProfileWithEffort('Source B', effortB);
  assert.notEqual(sourceA.id, sourceB.id);

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  // Duplicate the *second* profile: the old first-match rule would copy the
  // first profile's different hidden effort.
  const exposed = state.profiles.find((entry: any) => entry.id === sourceB.id);
  assert.ok(exposed);
  const created = await post(base, '/api/profiles/new', { name: 'Duplicate' }, { cookie });
  const createdText = await created.text();
  assert.equal(created.status, 200, createdText);
  const createdProfile = (JSON.parse(createdText) as any).profile;
  const saved = await post(base, '/api/profiles', await withRevision(store, {
    ...exposed,
    id: createdProfile.id,
    name: 'Duplicate',
  }), { cookie });
  const savedText = await saved.text();
  assert.equal(saved.status, 400, savedText);
  assert.equal((await store.listProfiles()).some((entry) => entry.id === createdProfile.id), false,
    'an ambiguous duplicate must not be written with another profile\'s effort');
});

test('P3-10 S1/S2: public providers keep their real label and unknown providers get distinct opaque labels', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  const unknownA = 'acme-llm-alpha-71';
  const unknownB = 'acme-llm-beta-72';
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: {
        label: 'Antigravity',
        agentIds: ['antigravity'],
        models: [{ id: 'gemini-3-flash', efforts: ['high'] }],
      },
      codex: {
        label: 'OpenAI Codex',
        agentIds: ['codex'],
        models: [{ id: 'gpt-5', efforts: ['high'] }],
      },
      opencodeGo: {
        label: 'OpenCode Go',
        agentIds: ['opencode'],
        models: [{ id: 'deepseek-v4', efforts: ['high'] }],
      },
      [unknownA]: { label: 'Alpha Internal', agentIds: ['codex'], models: [] },
      [unknownB]: { label: 'Beta Internal', agentIds: ['codex'], models: [] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'antigravity' });
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const response = await fetch(`${base}/api/state`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const state = JSON.parse(text) as any;
  const providers = state.options.optionsByProvider;
  assert.equal(providers.antigravity.label, 'Antigravity',
    'a public provider keeps its real catalog display label');
  assert.equal(providers.codex.label, 'OpenAI Codex',
    'a descriptive catalog label for a public provider is not collapsed to Provider');
  assert.equal(providers.opencodeGo.label, 'OpenCode Go');
  const sha8 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
  const keyA = `provider_${sha8(unknownA)}`;
  const keyB = `provider_${sha8(unknownB)}`;
  assert.ok(providers[keyA] && providers[keyB], 'both unknown providers are projected');
  assert.equal(providers[keyA].label, `Provider (provider_${sha8(unknownA)})`);
  assert.equal(providers[keyB].label, `Provider (provider_${sha8(unknownB)})`);
  assert.notEqual(providers[keyA].label, providers[keyB].label,
    'two unknown providers must be distinguishable without revealing either key');
  assert.equal(text.includes(unknownA), false, 'the raw unknown provider key never serializes');
  assert.equal(text.includes(unknownB), false, 'the raw unknown provider key never serializes');
  assert.equal(text.includes('Alpha Internal'), false, 'an unknown provider catalog label never serializes');
  assert.equal(text.includes('Beta Internal'), false, 'an unknown provider catalog label never serializes');
});

test('P3-10 M-1: a public provider catalog label never relays a hidden key, agent slug or text', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  const hiddenProvider = 'auditprov-hidden-55123';
  const agentSlug = 'audit-agent-slug-99001';
  const arbitrary = 'audit-arbitrary-text-77121';
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: { label: arbitrary, agentIds: ['antigravity'], models: [] },
      codex: { label: `OpenAI Codex via ${hiddenProvider}`, agentIds: ['codex'], models: [] },
      opencodeGo: { label: `${agentSlug} sk-test-NOTASECRET`, agentIds: ['opencode'], models: [] },
      claude: { label: arbitrary, agentIds: ['claude'], models: [] },
      [hiddenProvider]: { label: arbitrary, agentIds: [agentSlug], models: [] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'antigravity' });
  const base = await start(store, { remote: 'tailscale-funnel' });
  const cookie = await setupPassword(base);

  const stateResponse = await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, cookie } });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const providers = (JSON.parse(stateText) as any).options.optionsByProvider;
  assert.equal(providers.antigravity.label, 'Antigravity', 'the closed vocabulary owns the label');
  assert.equal(providers.codex.label, 'OpenAI Codex');
  assert.equal(providers.opencodeGo.label, 'OpenCode Go');
  assert.equal(providers.claude.label, 'Claude');
  for (const injected of [hiddenProvider, agentSlug, arbitrary, 'sk-test-NOTASECRET']) {
    assert.equal(stateText.includes(injected), false, `remote state must not echo ${injected}`);
  }

  // Legacy reads `/api/state`; the OABC snapshot and the remote backup export
  // are the other surfaces that carry provider/quota display text.
  const backupResponse = await fetch(`${base}/api/backup/export`, { headers: { ...proxyHeaders, cookie } });
  const backupText = await backupResponse.text();
  assert.equal(backupResponse.status, 200, backupText);
  const snapshotResponse = await fetch(`${base}/api/oabc/snapshot`, { headers: { ...proxyHeaders, cookie } });
  const snapshotText = await snapshotResponse.text();
  assert.equal(snapshotResponse.status, 403, 'M-1: proxied/remote sessions are refused the live snapshot');
  assert.equal((JSON.parse(snapshotText) as any).code, 'PC_ONLY_ACTION');
  for (const [where, body] of [['backup export', backupText], ['OABC snapshot error', snapshotText]] as const) {
    for (const injected of [hiddenProvider, agentSlug, arbitrary, 'sk-test-NOTASECRET']) {
      assert.equal(body.includes(injected), false, `${where} must not echo ${injected}`);
    }
  }
});

test('P3-10 L-1: every public provider label is server-owned and antigravity survives a quota override', async () => {
  const expected: Record<string, string> = {
    anthropic: 'Anthropic',
    antigravity: 'Antigravity',
    azure: 'Azure',
    bedrock: 'Bedrock',
    claude: 'Claude',
    codex: 'OpenAI Codex',
    deepseek: 'DeepSeek',
    default: 'Default',
    gemini: 'Gemini',
    google: 'Google',
    groq: 'Groq',
    mistral: 'Mistral',
    ollama: 'Ollama',
    openai: 'OpenAI',
    opencode: 'OpenCode',
    opencodego: 'OpenCode Go',
    openrouter: 'OpenRouter',
    xai: 'xAI',
  };
  assert.equal(PUBLIC_PROVIDER_LABELS.size, Object.keys(expected).length,
    'the public provider vocabulary must stay this closed list');
  for (const [key, label] of Object.entries(expected)) {
    assert.equal(PUBLIC_PROVIDER_LABELS.get(key), label, `${key} must keep its server-owned label`);
    assert.equal(providerDisplayLabel(key), label, `${key} must resolve through the provider vocabulary`);
  }
  assert.equal(providerDisplayLabel('audit-provider-unknown-1'), 'Provider',
    'anything outside the vocabulary stays generic');

  const store = await tempStore();
  const written = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'edit',
    expectedRevision: 0,
    policy: {
      ...DEFAULT_QUOTA_POLICY,
      overrides: { antigravity: { reserve: { fiveHour: 10, weekly: 20 } } },
    },
  });
  assert.equal(written.ok, true);
  const base = await start(store);
  const cookie = await setupPassword(base);
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const snapshot = JSON.parse(text) as any;
  const entry = snapshot.home.quota.find((row: any) => row.provider === 'Antigravity');
  assert.ok(entry, `an antigravity override must render the public label: ${text}`);
  assert.equal(entry.reserveFiveHour, 10);
  assert.equal(snapshot.home.quota.some((row: any) => row.provider === 'Provider'), false,
    'a known override never degrades to the generic label');
});

test('P3-10 Low-1: a non-public provider key and coordinator provider are projected in reason text', async () => {
  const store = await tempStore();
  await writeQuotaFixture(store, {}, []);
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  const provider = 'auditprov-internal-48213';
  const coordinator = 'audit-coord-quartz-66190';
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      codex: { label: 'Codex', agentIds: ['codex'], models: [{ id: 'gpt-5', efforts: ['high'] }] },
      [provider]: { label: 'Internal', agentIds: ['codex'], models: [{ id: 'gpt-5' }] },
    },
    departments: {},
  }));
  const reason = `owner note provider ${provider} coordinator ${coordinator}`;
  await store.saveSettings({
    optionsPath,
    coordinatorProvider: coordinator,
    globalBlocked: [{ id: 'low-1-rule', provider: 'codex', model: 'gpt-5', effort: '*', reason }],
  });
  const base = await start(store, { remote: 'tailscale-funnel' });
  const cookie = await setupPassword(base);
  const sha8 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
  const providerOpaque = `provider_${sha8(provider)}`;
  const coordinatorOpaque = `provider_${sha8(coordinator)}`;

  const stateResponse = await fetch(`${base}/api/state`, { headers: { ...proxyHeaders, cookie } });
  const stateText = await stateResponse.text();
  assert.equal(stateResponse.status, 200, stateText);
  const projectedReason = (JSON.parse(stateText) as any).settings.globalBlocked[0].reason as string;
  assert.equal(projectedReason.includes(provider), false, 'the raw provider key never reaches a reason');
  assert.equal(projectedReason.includes(coordinator), false, 'the raw coordinator provider never reaches a reason');
  assert.ok(projectedReason.includes(providerOpaque), projectedReason);
  assert.ok(projectedReason.includes(coordinatorOpaque), projectedReason);

  const backupResponse = await fetch(`${base}/api/backup/export`, { headers: { ...proxyHeaders, cookie } });
  const backupText = await backupResponse.text();
  assert.equal(backupResponse.status, 200, backupText);
  assert.equal(backupText.includes(provider), false, 'the raw provider key never reaches a remote backup');
  assert.equal(backupText.includes(coordinator), false, 'the raw coordinator provider never reaches a remote backup');

  const preview = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'codex', agent: 'codex', model: 'gpt-5', effort: 'high' }],
  }, { ...proxyHeaders, cookie });
  const previewText = await preview.text();
  assert.equal(preview.status, 200, previewText);
  const previewReason = (JSON.parse(previewText) as any).ineligibleItems[0].reason as string;
  assert.equal(previewReason.includes(provider), false, 'the raw provider key never reaches an Auto-pick reason');
  assert.equal(previewReason.includes(coordinator), false, 'the raw coordinator provider never reaches an Auto-pick reason');
});

test('P3-10 Low-2: a public provider stays readable in an Auto-pick reason instead of agent_<sha8>', async () => {
  const store = await tempStore();
  await writeQuotaFixture(store, { flash: 'Flash Group' }, [{ pool: 'flash', fiveHour: 95 }]);
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      antigravity: {
        label: 'Antigravity',
        agentIds: ['antigravity'],
        models: [{ id: 'gemini-3-flash', efforts: ['high'] }],
      },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'antigravity' });
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const response = await post(base, '/api/autopick/preview', {
    choices: [{ provider: 'antigravity', agent: 'antigravity', model: 'gemini-3-flash', effort: 'high' }],
  }, { cookie });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const reason = (JSON.parse(text) as any).ineligibleItems[0].reason as string;
  const agentOpaque = `agent_${crypto.createHash('sha256').update('antigravity').digest('hex').slice(0, 8)}`;
  assert.ok(reason.includes('antigravity'), reason);
  assert.equal(reason.includes(agentOpaque), false,
    'a public provider key is not rewritten to an opaque agent id in a reason');
});

test('P3-10 Low-3: a rename-only save restores each hidden effort by row identity', async () => {
  const store = await tempStore();
  const effortA = 'audit-effort-cinder-26021';
  const effortB = 'audit-effort-ember-77310';
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high', effortA, effortB] }] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath, coordinatorProvider: 'claude' });

  const twin = defaultProfile('Twin hidden efforts', ['design']);
  twin.departments.design.workers = [
    { provider: 'claude', agent: 'claude', model: 'opus', effort: effortA },
    { provider: 'claude', agent: 'claude', model: 'opus', effort: effortB },
  ];
  const twinSaved = await saveProfileForFixture(store, twin);
  const mixed = defaultProfile('Mixed efforts', ['design']);
  mixed.departments.design.workers = [
    { provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' },
    { provider: 'claude', agent: 'claude', model: 'opus', effort: effortB },
  ];
  const mixedSaved = await saveProfileForFixture(store, mixed);

  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const exposedTwin = state.profiles.find((entry: any) => entry.id === twinSaved.id);
  const exposedMixed = state.profiles.find((entry: any) => entry.id === mixedSaved.id);
  assert.ok(exposedTwin && exposedMixed);
  const twinKey = Object.keys(exposedTwin.departments)[0];
  const mixedKey = Object.keys(exposedMixed.departments)[0];
  assert.deepEqual(exposedTwin.departments[twinKey].workers.map((row: any) => row.effort), ['__redacted__', '__redacted__'],
    'both hidden efforts are projected as markers');
  assert.deepEqual(exposedMixed.departments[mixedKey].workers.map((row: any) => row.effort), ['high', '__redacted__'],
    'only the non-public effort is hidden');

  const twinSave = await post(base, '/api/profiles', await withRevision(store, { ...exposedTwin, name: 'Twin renamed' }), { cookie });
  assert.equal(twinSave.status, 200, await twinSave.text());
  const twinStored = (await store.listProfiles()).find((entry) => entry.id === twinSaved.id)!;
  assert.deepEqual(Object.values(twinStored.departments)[0].workers.map((row) => row.effort), [effortA, effortB],
    'each twin row keeps its own hidden effort by position, not the first matching row');

  const mixedSave = await post(base, '/api/profiles', await withRevision(store, { ...exposedMixed, name: 'Mixed renamed' }), { cookie });
  assert.equal(mixedSave.status, 200, await mixedSave.text());
  const mixedStored = (await store.listProfiles()).find((entry) => entry.id === mixedSaved.id)!;
  assert.deepEqual(Object.values(mixedStored.departments)[0].workers.map((row) => row.effort), ['high', effortB],
    'a public effort row followed by a hidden row is restored per row, not from the first match');
});

// --- P3 fix round 10B, fixes 1: M-1, M-2, M-3(c), M-3(e) -------------------

async function ownerNameStore(): Promise<Store> {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude', 'hermes'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath });
  await writeQuotaFixture(store, { flash: 'Gemini Models' }, [{ pool: 'flash', fiveHour: 10 }]);
  return store;
}

test('P3-10B M-1: an owner name that exactly equals another raw identifier is projected', async () => {
  const store = await ownerNameStore();
  const profile = await saveProfileForFixture(store, defaultProfile('hermes', {}));
  await store.setActive(profile);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'bot-alpha', name: 'Alpha', agent: 'claude', paused: false },
          // This bot's display name is another bot's raw id.
          { id: 'bot-collide-id', name: 'alpha-bot', agent: 'claude', paused: false },
          { id: 'alpha-bot', name: 'Second', agent: 'claude', paused: false },
          // Exact quota pool id and account-group name.
          { id: 'bot-flash', name: 'flash', agent: 'claude', paused: false },
          { id: 'bot-group', name: 'Gemini Models', agent: 'claude', paused: false },
          // Exact internal agent slug.
          { id: 'bot-hermes', name: 'hermes', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  const nameFor = (rawBotId: string): string => body.bots.find((bot: any) => bot.id === opaqueDisplayId(rawBotId, 'bot')).name;

  assert.equal(nameFor('bot-alpha'), 'Alpha', 'a clean display name is still shown');
  assert.equal(nameFor('alpha-bot'), 'Second', 'a clean name on the bot that owns the colliding id is shown');
  for (const [rawBotId, leaked] of [
    ['bot-collide-id', 'alpha-bot'],
    ['bot-flash', 'flash'],
    ['bot-group', 'Gemini Models'],
    ['bot-hermes', 'hermes'],
  ] as const) {
    assert.equal(nameFor(rawBotId), `Bot (${opaqueDisplayId(rawBotId, 'bot')})`,
      `an exact ${leaked} must fall back to the opaque label`);
  }
  assert.equal(body.home.activeProfile.name, `Profile (${opaqueDisplayId(profile.id, 'prof')})`,
    'an active profile named exactly like an agent slug is projected too');
  for (const raw of ['alpha-bot', 'flash', 'Gemini Models', 'hermes']) {
    assert.equal(text.includes(raw), false, `the owner snapshot must not relay the raw ${raw}`);
  }

  // F3: the same rule must hold after `/api/state` (the Home UI's first call)
  // has registered the discovered department keys. An unbound bot whose own
  // derived key equals a pool id, an account group or an agent slug must still
  // fall back, not just a name equal to another bot's raw id.
  const stateAgain = await fetch(`${base}/api/state`, { headers: { cookie } });
  assert.equal(stateAgain.status, 200, await stateAgain.text());
  const afterStateText = await (await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } })).text();
  const afterStateBody = JSON.parse(afterStateText) as any;
  const nameAfterState = (rawBotId: string): string =>
    afterStateBody.bots.find((bot: any) => bot.id === opaqueDisplayId(rawBotId, 'bot')).name;
  assert.equal(nameAfterState('bot-alpha'), 'Alpha', 'a clean name still shows after /api/state');
  for (const [rawBotId, leaked] of [
    ['bot-collide-id', 'alpha-bot'],
    ['bot-flash', 'flash'],
    ['bot-group', 'Gemini Models'],
    ['bot-hermes', 'hermes'],
  ] as const) {
    assert.equal(nameAfterState(rawBotId), `Bot (${opaqueDisplayId(rawBotId, 'bot')})`,
      `after /api/state an exact ${leaked} must still fall back`);
  }
  for (const raw of ['alpha-bot', 'flash', 'Gemini Models', 'hermes']) {
    assert.equal(afterStateText.includes(raw), false,
      `after /api/state the owner snapshot must not relay ${raw}`);
  }

  // The same rule applies when a different profile is active and its name is an
  // exact pool id.
  const flashProfile = await saveProfileForFixture(store, defaultProfile('flash', {}));
  await store.setActive(flashProfile);
  const second = await (await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } })).text();
  const secondBody = JSON.parse(second) as any;
  assert.equal(secondBody.home.activeProfile.name, `Profile (${opaqueDisplayId(flashProfile.id, 'prof')})`);
  assert.equal(second.includes('flash'), false, 'a profile named like a pool id never relays it');
});

test('P3-11 P2a: an unbound bot whose own discovered key equals its name shows the real name to the PC owner', async () => {
  const store = await ownerNameStore();
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'bot-friday', name: 'Friday', agent: 'claude', paused: false },
          // Not bound to a Sunday department: its discovered key is `saturday`.
          { id: 'bot-saturday', name: 'Saturday', agent: 'claude', paused: false },
          // Its own derived key equals ANOTHER bot's raw id.
          { id: 'bot-ownkey', name: 'collide-key', agent: 'claude', paused: false },
          { id: 'collide-key', name: 'Keeper', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  // Home loads `/api/state` first, which registers a discovered department key;
  // reproduce that ordering so the guard sees the key before the snapshot.
  const stateResponse = await fetch(`${base}/api/state`, { headers: { cookie } });
  assert.equal(stateResponse.status, 200, await stateResponse.text());
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  const nameFor = (rawBotId: string): string => body.bots.find((bot: any) => bot.id === opaqueDisplayId(rawBotId, 'bot')).name;

  assert.equal(nameFor('bot-friday'), 'Friday', 'a clean display name still shows');
  assert.equal(nameFor('bot-saturday'), 'Saturday',
    'an unbound bot whose own key equals its own name shows its real name to the PC owner');
  assert.equal(nameFor('collide-key'), 'Keeper', 'the bot that owns the colliding id still shows a clean name');
  assert.equal(nameFor('bot-ownkey'), `Bot (${opaqueDisplayId('bot-ownkey', 'bot')})`,
    'a name equal to another raw bot id still falls back to the opaque label');
  assert.equal(
    body.home.bots.find((bot: any) => bot.id === opaqueDisplayId('bot-saturday', 'bot')).name,
    'Saturday',
    'Home carries the same owner-visible bot name',
  );
  for (const bot of body.bots) {
    assert.deepEqual(Object.keys(bot).sort(), ['agent', 'id', 'name', 'paused', 'specialty', 'status'],
      'an unbound bot never exposes folder/path/id fields');
  }
  assert.equal(text.includes('bot-saturday'), false, 'the raw bot id never reaches the owner snapshot');
  assert.equal(text.includes('collide-key'), false, 'the colliding raw bot id never reaches the owner snapshot');
});

test('P3-11 F1: a bot bound to a Sunday/custom department key equal to its name shows its real name', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    departments: {
      // Sunday department whose key equals the bound bot's own name.
      monday: { label: 'Monday department', bot: 'Monday' },
      // Sunday department whose key equals its bot's name and ALSO a pool id.
      flash: { label: 'Flash department', bot: 'Flash' },
    },
  }));
  await writeFile(path.join(store.root, 'departments-config.json'), JSON.stringify({
    version: 1,
    hidden: [],
    overrides: {},
    // Custom department whose key equals the bound bot's own name.
    custom: [{ key: 'wednesday', label: 'Wednesday custom', bot: 'Wednesday' }],
    discoveredBotsCache: null,
  }));
  await store.saveSettings({ optionsPath });
  await writeQuotaFixture(store, { flash: 'Gemini Models' }, [{ pool: 'flash', fiveHour: 10 }]);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'bot-monday', name: 'Monday', agent: 'claude', paused: false },
          { id: 'bot-wednesday', name: 'Wednesday', agent: 'claude', paused: false },
          { id: 'bot-flash-dept', name: 'Flash', agent: 'claude', paused: false },
          { id: 'bot-friday', name: 'Friday', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  const state = await fetch(`${base}/api/state`, { headers: { cookie } });
  assert.equal(state.status, 200, await state.text());
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  const nameFor = (rawBotId: string): string => body.bots.find((bot: any) => bot.id === opaqueDisplayId(rawBotId, 'bot')).name;

  assert.equal(nameFor('bot-monday'), 'Monday',
    'a Sunday-bound bot whose key equals its name shows its real name to the owner');
  assert.equal(nameFor('bot-wednesday'), 'Wednesday',
    'a custom-bound bot whose key equals its name shows its real name to the owner');
  assert.equal(nameFor('bot-friday'), 'Friday', 'a clean unbound name still shows');
  assert.equal(nameFor('bot-flash-dept'), `Bot (${opaqueDisplayId('bot-flash-dept', 'bot')})`,
    'a name equal to its own department key still falls back when that text is also a pool id');
});

test('P3-11 F1b: a profile-stored department key equal to the bot name still shows', async () => {
  const store = await tempStore();
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
    },
    // The Sunday key `monday` is taken by Friday, so Monday's own discovered
    // key is `monday-bot`; only the profile-stored copy binds `monday` to Monday.
    departments: { monday: { label: 'Monday department', bot: 'Friday' } },
  }));
  await store.saveSettings({ optionsPath });
  const bound = defaultProfile('Bound profile', {});
  (bound.departments as any).monday = {
    ...defaultProfile('x', ['monday']).departments.monday,
    botName: 'Monday',
  };
  await saveProfileForFixture(store, bound);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'bot-monday', name: 'Monday', agent: 'claude', paused: false },
          { id: 'bot-friday', name: 'Friday', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  const state = await fetch(`${base}/api/state`, { headers: { cookie } });
  assert.equal(state.status, 200, await state.text());
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  const nameFor = (rawBotId: string): string => body.bots.find((bot: any) => bot.id === opaqueDisplayId(rawBotId, 'bot')).name;
  assert.equal(nameFor('bot-monday'), 'Monday',
    'a profile-stored department key equal to the bot name shows the real name to the owner');
  assert.equal(nameFor('bot-friday'), 'Friday', 'the clean bound bot still shows');
});

test('P3-10B M-3(e): an owner profile name carrying a raw agent slug is scrubbed', async () => {
  const store = await ownerNameStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Mint hermes', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const response = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as any;
  assert.match(body.home.activeProfile.name, /^Mint agent_[a-f0-9]{8}$/,
    'the embedded raw agent slug is replaced by its opaque projection');
  assert.equal(text.includes('hermes'), false, 'the raw agent slug never reaches the owner snapshot');
});

test('P3-10B M-3(c) + M-1: a remote/proxied session is refused the live snapshot without names', async () => {
  const store = await ownerNameStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Mint Lab', {}));
  await store.setActive(profile);
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'bot-friday', name: 'Friday', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'tailscale-funnel', cliRunner: runner });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const response = await fetch(`${base}/api/oabc/snapshot`, {
    headers: { ...proxyHeaders, authorization: `Bearer ${phone}` },
  });
  const text = await response.text();
  assert.equal(response.status, 403, text);
  assert.equal((JSON.parse(text) as any).code, 'PC_ONLY_ACTION');
  assert.equal(text.includes('Friday'), false, 'a remote request never receives the real bot name');
  assert.equal(text.includes('Mint Lab'), false, 'a remote request never receives the real profile name');
  const proxied = await fetch(`${base}/api/oabc/events`, { headers: { ...proxyHeaders, cookie: desktop } });
  assert.equal(proxied.status, 403, 'SSE is direct-loopback only too');
  assert.equal((await proxied.json() as any).code, 'PC_ONLY_ACTION');
});

test('P3-10B M-2: a readings-only change emits a later SSE frame with no raw pool id', async () => {
  const { store } = await routeWalkStore();
  await writeQuotaFixture(store, { [LEAK.poolId]: 'Raw Group Name' }, [{ pool: LEAK.poolId, fiveHour: 10 }]);
  const base = await start(store, { remote: 'off', oabcPollMs: 40 });
  const cookie = await setupPassword(base);
  const controller = new AbortController();
  const events = await fetch(`${base}/api/oabc/events`, { headers: { cookie }, signal: controller.signal });
  assert.equal(events.status, 200);
  const reader = events.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readFrame = (timeoutMs: number): Promise<string | null> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const deadline = Date.now() + timeoutMs + 5000;
    let reads = 0;
    const pump = async (): Promise<void> => {
      while (true) {
        if (Date.now() > deadline || ++reads > 100000) { clearTimeout(timer); resolve(null); return; }
        const match = /event: snapshot-changed\ndata: ([^\n]+)\n\n/.exec(buffer);
        if (match) {
          buffer = buffer.slice(match.index + match[0].length);
          clearTimeout(timer);
          resolve(match[1]);
          return;
        }
        const chunk = await reader.read();
        if (chunk.done) {
          clearTimeout(timer);
          resolve(null);
          return;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    };
    void pump();
  });
  const validate = (frame: string, where: string): any => {
    assertNoRawLeak(frame, where);
    assert.equal(frame.includes(LEAK.poolId), false, `${where} must not relay the raw quota pool id`);
    const parsed = JSON.parse(frame);
    assert.deepEqual(Object.keys(parsed).sort(), ['observedAt', 'revision']);
    return parsed;
  };
  const initial = await readFrame(5_000);
  try {
    assert.ok(initial, 'the stream must emit its initial snapshot-changed frame');
    const initialParsed = validate(initial, 'initial SSE frame');

    // A Sunday writer changes only the readings file: no DATA_DIR write, so the
    // frame can only come from the P1 source fingerprint path.
    const latestPath = path.join(store.root, 'sunday', 'latest.json');
    const now = Date.now();
    await writeFile(latestPath, JSON.stringify({
      runAtUtc: new Date(now).toISOString(),
      providers: [{
        key: 'antigravity',
        units: [{
          pool: LEAK.poolId,
          windows: { fiveHour: { usedPercent: 20, resetsAt: now + 3_600_000, windowMinutes: 300 } },
        }],
      }],
    }));
    const future = new Date(Date.now() + 5_000);
    await fsp.utimes(latestPath, future, future);

    let laterParsed: any = null;
    for (let attempt = 0; attempt < 8 && laterParsed === null; attempt += 1) {
      const candidate = await readFrame(5_000);
      if (!candidate) break;
      const parsed = validate(candidate, 'later SSE frame');
      if (parsed.revision > initialParsed.revision) laterParsed = parsed;
    }
    assert.ok(laterParsed, 'a readings-only change must emit a later snapshot-changed frame');
    assert.ok(laterParsed.revision > initialParsed.revision, 'the later frame carries a newer revision');
  } finally {
    await reader.cancel().catch(() => undefined);
    controller.abort();
  }
});

// ---------------------------------------------------------------------------
// Item 283 G1: HTTP stale-write protection for profile Save/Activate/Delete
// ---------------------------------------------------------------------------

test('P3-16 G1: Save requires expectedRevision, rejects stale values with 409 and never silently overwrites', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const draft = defaultProfile('CAS base', {});

  const missing = await post(base, '/api/profiles', draft, { cookie });
  const missingBody = await missing.json() as any;
  assert.equal(missing.status, 400, JSON.stringify(missingBody));
  assert.equal(missingBody.code, 'EXPECTED_REVISION_REQUIRED');
  assert.equal((await store.listProfiles()).length, 0, 'a request without expectedRevision writes nothing');

  const invalid = await post(base, '/api/profiles', { ...draft, expectedRevision: 42 }, { cookie });
  const invalidBody = await invalid.json() as any;
  assert.equal(invalid.status, 400, JSON.stringify(invalidBody));
  assert.equal(invalidBody.code, 'INVALID_EXPECTED_REVISION');
  assert.equal((await store.listProfiles()).length, 0, 'a malformed expectedRevision writes nothing');

  const created = await post(base, '/api/profiles', { ...draft, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  assert.equal(createdBody.profile.id, draft.id);
  assert.match(createdBody.revision, /^rev-[a-f0-9]{32}$/, 'a save response carries the new opaque revision');

  const createAgain = await post(base, '/api/profiles', { ...draft, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createAgainBody = await createAgain.json() as any;
  assert.equal(createAgain.status, 409, JSON.stringify(createAgainBody));
  assert.equal(createAgainBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal(createAgainBody.currentRevision, createdBody.revision,
    'an explicit create marker conflicts on an id that now exists');

  const updated = await post(base, '/api/profiles', {
    ...draft,
    name: 'CAS updated',
    expectedRevision: createdBody.revision,
  }, { cookie });
  const updatedBody = await updated.json() as any;
  assert.equal(updated.status, 200, JSON.stringify(updatedBody));
  assert.notEqual(updatedBody.revision, createdBody.revision, 'a committed save advances the revision');

  const stale = await post(base, '/api/profiles', {
    ...draft,
    name: 'CAS stale',
    expectedRevision: createdBody.revision,
  }, { cookie });
  const staleBody = await stale.json() as any;
  assert.equal(stale.status, 409, JSON.stringify(staleBody));
  assert.equal(staleBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal(staleBody.currentRevision, updatedBody.revision, 'the conflict reports the current revision');
  const stored = (await store.listProfiles()).find((entry) => entry.id === draft.id)!;
  assert.equal(stored.name, 'CAS updated', 'the stale body never overwrites the newer profile');
});

test('P3-16 G1: Activate and Delete require profile and active-selection revisions; a missing profile stays 404', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const draft = defaultProfile('CAS lifecycle', {});
  const created = await post(base, '/api/profiles', { ...draft, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const revision = createdBody.revision as string;
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const activeRevision = state.activeRevision as string;
  assert.equal(typeof activeRevision, 'string', 'state returns an active-selection revision');
  assert.equal(state.active, null);

  const second = defaultProfile('CAS lifecycle second', {});
  const secondCreated = await post(base, '/api/profiles', { ...second, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const secondBody = await secondCreated.json() as any;

  const missingActive = await post(base, '/api/active', { id: draft.id }, { cookie });
  assert.equal(missingActive.status, 400);
  assert.equal((await missingActive.json() as any).code, 'EXPECTED_REVISION_REQUIRED');

  const missingActiveSelection = await post(base, '/api/active', {
    id: draft.id,
    expectedRevision: revision,
  }, { cookie });
  assert.equal(missingActiveSelection.status, 400);
  assert.equal((await missingActiveSelection.json() as any).code, 'EXPECTED_ACTIVE_REVISION_REQUIRED');

  const staleActive = await post(base, '/api/active', {
    id: draft.id,
    expectedRevision: 'rev-deadbeef',
    expectedActiveRevision: activeRevision,
  }, { cookie });
  assert.equal(staleActive.status, 409);
  const staleActiveBody = await staleActive.json() as any;
  assert.equal(staleActiveBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal(staleActiveBody.currentRevision, revision);
  assert.equal(await store.activeProfile(), null, 'a stale activation writes no active snapshot');

  const staleSelection = await post(base, '/api/active', {
    id: draft.id,
    expectedRevision: revision,
    expectedActiveRevision: 'rev-stale',
  }, { cookie });
  assert.equal(staleSelection.status, 409);
  const staleSelectionBody = await staleSelection.json() as any;
  assert.equal(staleSelectionBody.currentActiveRevision, activeRevision,
    'a stale selection conflict reports the current active revision');

  const active = await post(base, '/api/active', {
    id: draft.id,
    expectedRevision: revision,
    expectedActiveRevision: activeRevision,
  }, { cookie });
  assert.equal(active.status, 200, await active.text());
  assert.equal((await store.activeProfile())?.id, draft.id);

  const activatedState = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const activeAfter = activatedState.activeRevision as string;
  assert.notEqual(activeAfter, activeRevision, 'activation advances the active-selection revision');
  assert.equal(typeof activatedState.active.revision, 'string', 'L3: state.active carries its profile revision');

  const missingDeleteSelection = await fetch(`${base}/api/profiles/${second.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, cookie },
    body: JSON.stringify({ expectedRevision: secondBody.revision }),
  });
  assert.equal(missingDeleteSelection.status, 400);
  assert.equal((await missingDeleteSelection.json() as any).code, 'EXPECTED_ACTIVE_REVISION_REQUIRED');

  const staleDelete = await fetch(`${base}/api/profiles/${draft.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, cookie },
    body: JSON.stringify({ expectedRevision: revision, expectedActiveRevision: activeRevision }),
  });
  assert.equal(staleDelete.status, 409);
  const staleDeleteBody = await staleDelete.json() as any;
  assert.equal(staleDeleteBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal(staleDeleteBody.currentRevision, revision);
  assert.equal((await store.listProfiles()).length, 2, 'a stale delete removes nothing');

  const missingProfile = await post(base, '/api/active', {
    id: '00000000-0000-4000-8000-000000000000',
    expectedRevision: PROFILE_CREATE_REVISION,
    expectedActiveRevision: activeAfter,
  }, { cookie });
  assert.equal(missingProfile.status, 404);
  assert.equal((await missingProfile.json() as any).code, 'PROFILE_NOT_FOUND');

  // A delete planned before a newer activation conflicts even when the target
  // profile itself was not edited (M2).
  const activateSecond = await post(base, '/api/active', {
    id: second.id,
    expectedRevision: secondBody.revision,
    expectedActiveRevision: activeAfter,
  }, { cookie });
  assert.equal(activateSecond.status, 200, await activateSecond.text());
  const currentActive = await store.activeRevision();
  const deleteFirst = await fetch(`${base}/api/profiles/${draft.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, cookie },
    body: JSON.stringify({ expectedRevision: revision, expectedActiveRevision: activeAfter }),
  });
  assert.equal(deleteFirst.status, 409, await deleteFirst.text());

  const deleted = await fetch(`${base}/api/profiles/${draft.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, cookie },
    body: JSON.stringify({ expectedRevision: revision, expectedActiveRevision: currentActive }),
  });
  assert.equal(deleted.status, 200, await deleted.text());
  assert.equal((await store.listProfiles()).length, 1);
  assert.equal((await store.activeProfile())?.id, second.id, 'deleting a non-active profile keeps the selection');
});

test('P3 L1/U2: DELETE answers its own refusal code when the preflight cannot read the data', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const created = await post(base, '/api/profiles', { ...defaultProfile('Delete refusal target', {}), expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const activeRevision = await store.activeRevision();
  const activeFile = path.join(store.root, 'active-profile.json');
  const liveContainment = require('./path-containment') as {
    readContainedFile: (root: string, file: string) => Promise<string>;
  };
  const originalRead = liveContainment.readContainedFile;
  liveContainment.readContainedFile = async (root: string, file: string) => {
    if (file === activeFile) throw Object.assign(new Error('synthetic read denial'), { code: 'EACCES' });
    return originalRead(root, file);
  };
  try {
    const response = await fetch(`${base}/api/profiles/${createdBody.profile.id}`, {
      method: 'DELETE',
      headers: { ...jsonHeaders, cookie },
      body: JSON.stringify({ expectedRevision: createdBody.revision, expectedActiveRevision: activeRevision }),
    });
    assert.equal(response.status, 500, await response.clone().text());
    const payload = await response.json() as any;
    assert.equal(payload.code, 'PROFILE_DELETE_REFUSED',
      'L1/U2: the refusal has its own code instead of the generic INTERNAL_ERROR');
    assert.match(payload.error, /before any files were removed/);
  } finally {
    liveContainment.readContainedFile = originalRead;
  }
  assert.ok((await store.listProfiles()).some((entry) => entry.id === createdBody.profile.id),
    'the refused Delete removed nothing');
});

test('P3 L6: DELETE maps the partial-removal error to PROFILE_DELETE_PARTIAL', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const created = await post(base, '/api/profiles', { ...defaultProfile('L6 partial route', {}), expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const activated = await post(base, '/api/active', {
    id: createdBody.profile.id,
    expectedRevision: createdBody.revision,
    expectedActiveRevision: await store.activeRevision(),
  }, { cookie });
  assert.equal(activated.status, 200, await activated.text());
  const profilesDir = path.join(store.root, 'profiles');
  const profileFile = path.join(profilesDir, (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'))!);
  const originalRm = fsp.rm;
  let injected = false;
  (fsp as any).rm = async (file: unknown, ...args: unknown[]) => {
    if (String(file) === profileFile && !injected) {
      injected = true;
      throw Object.assign(new Error('injected removal failure'), { code: 'EBUSY' });
    }
    return (originalRm as any)(file, ...args);
  };
  let response: Response | null = null;
  try {
    response = await fetch(`${base}/api/profiles/${createdBody.profile.id}`, {
      method: 'DELETE',
      headers: { ...jsonHeaders, cookie },
      body: JSON.stringify({
        expectedRevision: createdBody.revision,
        expectedActiveRevision: await store.activeRevision(),
      }),
    });
  } finally {
    (fsp as any).rm = originalRm;
  }
  const payload = await response!.json() as any;
  assert.equal(injected, true, 'the injected removal failure was reached');
  assert.equal(response!.status, 500, JSON.stringify(payload));
  assert.equal(payload.code, 'PROFILE_DELETE_PARTIAL',
    'the route must map the partial removal to its own code, not the generic 500');
  assert.match(payload.error, /removed part of the profile/);
});

test('P3 L6: DELETE maps a failure before any removal to PROFILE_DELETE_REFUSED', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const created = await post(base, '/api/profiles', { ...defaultProfile('L6 failed route', {}), expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const profilesDir = path.join(store.root, 'profiles');
  const profileFile = path.join(profilesDir, (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'))!);
  const originalRm = fsp.rm;
  let injected = false;
  (fsp as any).rm = async (file: unknown, ...args: unknown[]) => {
    if (String(file) === profileFile && !injected) {
      injected = true;
      throw Object.assign(new Error('injected removal failure'), { code: 'EBUSY' });
    }
    return (originalRm as any)(file, ...args);
  };
  let response: Response | null = null;
  try {
    response = await fetch(`${base}/api/profiles/${createdBody.profile.id}`, {
      method: 'DELETE',
      headers: { ...jsonHeaders, cookie },
      body: JSON.stringify({
        expectedRevision: createdBody.revision,
        expectedActiveRevision: await store.activeRevision(),
      }),
    });
  } finally {
    (fsp as any).rm = originalRm;
  }
  const payload = await response!.json() as any;
  assert.equal(injected, true, 'the injected removal failure was reached');
  assert.equal(response!.status, 500, JSON.stringify(payload));
  assert.equal(payload.code, 'PROFILE_DELETE_REFUSED',
    'a failure before any removal must map to the refused code, not the generic 500');
  assert.match(payload.error, /could not be removed/);
  assert.ok((await store.listProfiles()).some((entry) => entry.id === createdBody.profile.id),
    'the refused Delete removed nothing');
});

test('P3 L6: POST /api/quota-policy answers 500 for QUOTA_POLICY_LOCK_UNAVAILABLE', async () => {
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const dir = await createSuiteTempDir('orca-console-w3-');
  dirs.push(dir);
  const store = new Store(dir, { lockGuardTimeoutMs: 100 });
  await store.init();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const snapshot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
  await writeFile(path.join(dir, 'quota-policy.lock'), '{broken', 'utf8');
  const response = await post(base, '/api/quota-policy', {
    operation: 'edit',
    expectedRevision: snapshot.revision,
    expectedRelationRevision: snapshot.relationRevision,
    policy: snapshot.policy,
    currentPassword: PASSWORD,
  }, { cookie });
  const payload = await response.json() as any;
  assert.equal(response.status, 500, JSON.stringify(payload));
  assert.equal(payload.code, 'QUOTA_POLICY_LOCK_UNAVAILABLE');
  assert.match(payload.error, /quota-policy\.lock/);
});

test('P3-16 G1: two HTTP writers that read the same revision finish with exactly one 200 and one 409', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const draft = defaultProfile('CAS race', {});
  const created = await post(base, '/api/profiles', { ...draft, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  const baseRevision = createdBody.revision as string;

  const [a, b] = await Promise.all([
    post(base, '/api/profiles', { ...draft, name: 'Race winner A', expectedRevision: baseRevision }, { cookie }),
    post(base, '/api/profiles', { ...draft, name: 'Race winner B', expectedRevision: baseRevision }, { cookie }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], `exactly one writer must win: ${statuses.join(',')}`);

  const winner = a.status === 200 ? a : b;
  const loser = a.status === 200 ? b : a;
  const winnerBody = await winner.json() as any;
  const loserBody = await loser.json() as any;
  assert.equal(loserBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal(loserBody.currentRevision, winnerBody.revision);
  const stored = (await store.listProfiles()).find((entry) => entry.id === draft.id)!;
  assert.equal(stored.name, winnerBody.profile.name);
  assert.equal(await store.profileRevisionFor(draft.id), winnerBody.revision);
});

test('P3-16 G1 M1: the revision is keyed so paired clients cannot confirm a private name online or offline', async () => {
  const store = await tempStore();
  const existing = await saveProfileForFixture(store, defaultProfile('Saffron Harbor', {}));
  await store.setActive(existing);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const unkeyed = (raw: unknown): string =>
    `rev-${crypto.createHash('sha256').update(profileRevisionMaterial(raw)).digest('hex').slice(0, 32)}`;

  // Online oracle, both cases: old unkeyed hashing matched the revision for a
  // free name and differed for an existing one. With HMAC neither matches.
  for (const name of ['Saffron Harbor', `Fresh Remote ${Date.now()}`]) {
    const draft = defaultProfile(name, {});
    const response = await post(base, '/api/profiles', { ...draft, expectedRevision: PROFILE_CREATE_REVISION }, remoteHeaders);
    const body = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.notEqual(
      body.revision,
      unkeyed({ ...draft, savedAt: body.profile.savedAt }),
      `the old name oracle must not reproduce the revision for ${name}`,
    );
  }

  // Offline oracle: /api/state alone must not reproduce the stored revision from
  // the real name and savedAt.
  const remoteState = await (await fetch(`${base}/api/state`, { headers: remoteHeaders })).json() as any;
  const exposed = remoteState.profiles.find((entry: any) => entry.id === existing.id);
  assert.ok(exposed);
  assert.equal(exposed.name, `Profile (${opaqueDisplayId(existing.id, 'prof')})`);
  const stored = (await store.listProfiles()).find((entry) => entry.id === existing.id)!;
  assert.notEqual(exposed.revision, unkeyed(stored), 'a guessed real name cannot reproduce the revision');
  assert.notEqual(exposed.revision, unkeyed({ ...stored, name: 'Wrong Guess' }));

  // The server-only key is in memory only: no key or selection file exists, and
  // the backup export can never carry either.
  assert.equal(fs.existsSync(path.join(store.root, 'profile-revision.key')), false,
    'no revision key file is created');
  assert.equal(fs.existsSync(path.join(store.root, 'active-selection.json')), false,
    'no selection file is created');
  const backupText = await (await fetch(`${base}/api/backup/export`, { headers: { cookie: desktop } })).text();
  assert.equal(backupText.includes('profile-revision'), false, 'the backup export never names a revision key');
  assert.equal(backupText.includes('active-selection'), false, 'the backup export never names a selection file');
});

test('P3-16 G1 M3: an early Save revision check returns 409 before name/catalog/restore failures', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Early check', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const remoteState = await (await fetch(`${base}/api/state`, { headers: remoteHeaders })).json() as any;
  const exposed = remoteState.profiles.find((entry: any) => entry.id === profile.id);
  assert.ok(exposed);
  const staleRevision = exposed.revision as string;

  // A stale Save that would otherwise fail a catalog/choice check is now 409.
  const advanced = await post(base, '/api/profiles', {
    ...(await store.listProfiles()).find((entry) => entry.id === profile.id)!,
    name: 'Early check newer',
    expectedRevision: await store.profileRevisionFor(profile.id),
  }, { cookie: desktop });
  assert.equal(advanced.status, 200, await advanced.text());

  const staleWithBadChoice = await post(base, '/api/profiles', {
    ...exposed,
    departments: {
      design: {
        workers: [{ provider: 'invented-provider', agent: 'invented-agent', model: 'invented-model', effort: '' }],
        reviewersEnabled: false,
        reviewers: [],
        escalation: { enabled: false },
        coordinatorFallback: false,
        swarm: {},
        autoPick: { enabled: false },
        blocked: [],
      },
    },
    expectedRevision: staleRevision,
  }, remoteHeaders);
  const staleBody = await staleWithBadChoice.json() as any;
  assert.equal(staleWithBadChoice.status, 409, JSON.stringify(staleBody));
  assert.equal(staleBody.code, 'PROFILE_REVISION_CONFLICT');

  // A stale Save of a now-deleted profile is 409 with currentRevision null, not
  // the generic remote 400.
  await deleteProfileForFixture(store, profile.id);
  const staleDeleted = await post(base, '/api/profiles', { ...exposed, expectedRevision: staleRevision }, remoteHeaders);
  const staleDeletedBody = await staleDeleted.json() as any;
  assert.equal(staleDeleted.status, 409, JSON.stringify(staleDeletedBody));
  assert.equal(staleDeletedBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal(staleDeletedBody.currentRevision, null);
});

test('P3-16 G1 M2 round 2: A -> B -> A over HTTP makes the old A selection token stale', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const a = defaultProfile('Round two HTTP A', {});
  const b = defaultProfile('Round two HTTP B', {});
  const aCreated = await post(base, '/api/profiles', { ...a, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const aBody = await aCreated.json() as any;
  const bCreated = await post(base, '/api/profiles', { ...b, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const bBody = await bCreated.json() as any;
  assert.equal(aCreated.status, 200, JSON.stringify(aBody));
  assert.equal(bCreated.status, 200, JSON.stringify(bBody));

  const initialState = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  const activateA = await post(base, '/api/active', {
    id: a.id,
    expectedRevision: aBody.revision,
    expectedActiveRevision: initialState.activeRevision,
  }, { cookie });
  const activateABody = await activateA.json() as any;
  assert.equal(activateA.status, 200, JSON.stringify(activateABody));
  const aToken = activateABody.activeRevision as string;
  const stateAfterA = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json() as any;
  assert.equal(stateAfterA.activeRevision, aToken, 'Activate returns the committed selection token');

  const activateB = await post(base, '/api/active', {
    id: b.id,
    expectedRevision: bBody.revision,
    expectedActiveRevision: aToken,
  }, { cookie });
  const activateBBody = await activateB.json() as any;
  assert.equal(activateB.status, 200, JSON.stringify(activateBBody));
  const bToken = activateBBody.activeRevision as string;

  const reactivateA = await post(base, '/api/active', {
    id: a.id,
    expectedRevision: aBody.revision,
    expectedActiveRevision: bToken,
  }, { cookie });
  const reactivateABody = await reactivateA.json() as any;
  assert.equal(reactivateA.status, 200, JSON.stringify(reactivateABody));
  const aTokenAgain = reactivateABody.activeRevision as string;
  assert.notEqual(aTokenAgain, aToken, 'A -> B -> A never reuses the first A token');

  // The reviewer's reproduced request: the old A token must not delete A.
  const staleDelete = await fetch(`${base}/api/profiles/${a.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, cookie },
    body: JSON.stringify({ expectedRevision: aBody.revision, expectedActiveRevision: aToken }),
  });
  assert.equal(staleDelete.status, 409, await staleDelete.text());
  assert.equal((await store.listProfiles()).some((entry) => entry.id === a.id), true);
  assert.equal((await store.activeProfile())?.id, a.id, 'the old A token removed nothing');

  // Re-activating the same id advances, so the immediately previous token is
  // already stale as well.
  const reagain = await post(base, '/api/active', {
    id: a.id,
    expectedRevision: aBody.revision,
    expectedActiveRevision: aTokenAgain,
  }, { cookie });
  const reagainBody = await reagain.json() as any;
  assert.equal(reagain.status, 200, JSON.stringify(reagainBody));
  assert.notEqual(reagainBody.activeRevision, aTokenAgain, 're-activating the same id advances the generation');
  const staleAgain = await fetch(`${base}/api/profiles/${a.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, cookie },
    body: JSON.stringify({ expectedRevision: aBody.revision, expectedActiveRevision: aTokenAgain }),
  });
  assert.equal(staleAgain.status, 409, await staleAgain.text());
});

test('P3-16 G1 M3 round 2: Activate returns the token committed by its queued operation', async () => {
  const store = await tempStore();
  const a = await saveProfileForFixture(store, defaultProfile('Queued token A', {}));
  const b = await saveProfileForFixture(store, defaultProfile('Queued token B', {}));
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const initialToken = await store.activeRevision();
  const aRevision = store.profileRevision(a);
  const bRevision = store.profileRevision(b);

  const originalActivate = store.activateProfile.bind(store);
  let firstToken: string | null = null;
  let laterToken: string | null = null;
  let interleaved = false;
  store.activateProfile = async (id, validate, options) => {
    const result = await originalActivate(id, validate, options);
    if (!interleaved && result.activated && typeof result.activeRevision === 'string') {
      interleaved = true;
      firstToken = result.activeRevision;
      // Another editor commits B with A's token after A's queued operation
      // finished but before A's HTTP response is sent.
      const second = await originalActivate(b.id, () => true, {
        expectedRevision: bRevision,
        expectedActiveRevision: result.activeRevision,
      });
      assert.equal(second.activated, true, 'B commits with A\'s committed token');
      laterToken = second.activeRevision ?? null;
    }
    return result;
  };
  try {
    const response = await post(base, '/api/active', {
      id: a.id,
      expectedRevision: aRevision,
      expectedActiveRevision: initialToken,
    }, { cookie });
    const body = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(interleaved, true, 'the reread race reproduction ran');
    assert.equal(body.activeRevision, firstToken, 'A\'s response carries A\'s committed token, not B\'s reread');
    assert.notEqual(body.activeRevision, laterToken, 'the response is not the later B selection');
    assert.equal((await store.activeProfile())?.id, b.id, 'B is the final committed selection');
  } finally {
    store.activateProfile = originalActivate;
  }
});

test('P3-16 G1 L1 round 2: an early Save mismatch waits for the queued rollback instead of exposing an in-flight token', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('L1 in flight base', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const revision = await store.profileRevisionFor(profile.id);
  assert.ok(revision);

  const originalSetActive = store.setActive.bind(store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
  store.setActive = async (incoming, meta) => {
    if (incoming.name === 'L1 in flight') {
      reached();
      await gate;
      throw new Error('injected active refresh failure');
    }
    return originalSetActive(incoming, meta);
  };
  try {
    // Save 1 publishes its profile file and parks before the active refresh.
    const inFlight = post(base, '/api/profiles', {
      ...profile,
      name: 'L1 in flight',
      expectedRevision: revision,
    }, { cookie });
    await reachedPromise;

    // Save 2 still holds the valid pre-Save revision. With the old early check
    // it gets 409 immediately carrying Save 1's rolled-back token; with the L1
    // fix it waits for the queued rollback and then commits.
    const paired = post(base, '/api/profiles', {
      ...profile,
      name: 'L1 after rollback',
      expectedRevision: revision,
    }, { cookie });
    const early = await Promise.race([
      paired.then((response) => response),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
    assert.equal(early, null, 'the early Save check does not answer while the in-flight token can still roll back');

    release();
    const [first, second] = await Promise.all([inFlight, paired]);
    assert.notEqual(first.status, 200, 'the forced active-refresh failure does not report success');
    const secondText = await second.text();
    assert.equal(second.status, 200, secondText);
    const secondBody = JSON.parse(secondText) as any;
    assert.equal(secondBody.profile.name, 'L1 after rollback');
    assert.equal(await store.profileRevisionFor(profile.id), secondBody.revision,
      'the valid base committed instead of receiving a spurious 409');
  } finally {
    store.setActive = originalSetActive;
    release();
  }
});

test('P3-16 G1 M4: a paired writer with a stale revision gets 409 and writes nothing', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Remote stale', {}));
  await store.setActive(profile);
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'Remote phone');
  const remoteHeaders = { ...proxyHeaders, authorization: `Bearer ${phone}` };
  const remoteState = await (await fetch(`${base}/api/state`, { headers: remoteHeaders })).json() as any;
  const exposed = remoteState.profiles.find((entry: any) => entry.id === profile.id);
  assert.ok(exposed);

  const advanced = await post(base, '/api/profiles', {
    ...(await store.listProfiles()).find((entry) => entry.id === profile.id)!,
    name: 'Remote stale newer',
    expectedRevision: await store.profileRevisionFor(profile.id),
  }, { cookie: desktop });
  assert.equal(advanced.status, 200, await advanced.text());

  const stale = await post(base, '/api/profiles', { ...exposed, expectedRevision: exposed.revision }, remoteHeaders);
  const staleBody = await stale.json() as any;
  assert.equal(stale.status, 409, JSON.stringify(staleBody));
  assert.equal(staleBody.code, 'PROFILE_REVISION_CONFLICT');
  assert.equal((await store.listProfiles()).find((entry) => entry.id === profile.id)!.name, 'Remote stale newer');

  const staleActivate = await post(base, '/api/active', {
    id: profile.id,
    expectedRevision: exposed.revision,
    expectedActiveRevision: remoteState.activeRevision,
  }, remoteHeaders);
  assert.equal(staleActivate.status, 409, await staleActivate.text());

  const staleDelete = await fetch(`${base}/api/profiles/${profile.id}`, {
    method: 'DELETE',
    headers: { ...jsonHeaders, ...remoteHeaders },
    body: JSON.stringify({ expectedRevision: exposed.revision, expectedActiveRevision: remoteState.activeRevision }),
  });
  assert.equal(staleDelete.status, 409);
  assert.equal((await store.listProfiles()).length, 1);
});

test('P3-16 G1 L1: a Save without an id must use the explicit create marker', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  const noId = defaultProfile('No id route', {}) as any;
  delete noId.id;

  const rejected = await post(base, '/api/profiles', { ...noId, expectedRevision: 'rev-garbage' }, { cookie });
  const rejectedBody = await rejected.json() as any;
  assert.equal(rejected.status, 400, JSON.stringify(rejectedBody));
  assert.equal(rejectedBody.code, 'INVALID_EXPECTED_REVISION');
  assert.equal((await store.listProfiles()).length, 0);

  const created = await post(base, '/api/profiles', { ...noId, expectedRevision: PROFILE_CREATE_REVISION }, { cookie });
  const createdBody = await created.json() as any;
  assert.equal(created.status, 200, JSON.stringify(createdBody));
  assert.match(createdBody.profile.id, /^[a-f0-9-]{36}$/);
});

test('M-1: OABC live snapshot and SSE are direct-loopback only and revocation closes the stream', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'tailscale-funnel' });
  const desktop = await setupPassword(base);
  const phone = await pairPhone(base, desktop, 'M1 phone');
  for (const id of ['oabc-snapshot', 'oabc-bot-work', 'oabc-bot-work-open', 'oabc-names', 'oabc-projects', 'oabc-reports', 'oabc-events']) {
    const route = API_ROUTES.find((entry) => entry.id === id);
    assert.ok(route, id);
    assert.equal(route.loopbackOnly, true, `${id} must be loopbackOnly`);
  }
  for (const pathname of ['/api/oabc/snapshot', '/api/oabc/bot-work', '/api/oabc/names', '/api/oabc/projects', '/api/oabc/reports', '/api/oabc/events']) {
    const remote = await fetch(`${base}${pathname}`, {
      headers: { ...proxyHeaders, authorization: `Bearer ${phone}` },
    });
    assert.equal(remote.status, 403, pathname);
    assert.equal((await remote.json() as any).code, 'PC_ONLY_ACTION', pathname);
    const proxied = await fetch(`${base}${pathname}`, {
      headers: { ...proxyHeaders, cookie: desktop },
    });
    assert.equal(proxied.status, 403, `proxied cookie ${pathname}`);
    assert.equal((await proxied.json() as any).code, 'PC_ONLY_ACTION', pathname);
  }
  const local = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie: desktop } });
  assert.equal(local.status, 200, await local.clone().text());
  await local.text();

  const port = Number(new URL(base).port);
  const closed = new Promise<void>((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port, path: '/api/oabc/events', method: 'GET', headers: { cookie: desktop },
    });
    const timer = setTimeout(() => reject(new Error('SSE stream was not closed after logout')), 5_000);
    request.on('response', (response) => {
      assert.equal(response.statusCode, 200);
      response.on('data', () => {});
      const finish = () => { clearTimeout(timer); resolve(); };
      response.once('end', finish);
      response.once('close', finish);
    });
    request.on('error', (error) => { clearTimeout(timer); reject(error); });
    request.end();
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const logout = await post(base, '/api/logout', {}, { cookie: desktop });
  assert.equal(logout.status, 200);
  await closed;
  const afterLogout = await fetch(`${base}/api/oabc/snapshot`, { headers: { cookie: desktop } });
  assert.equal(afterLogout.status, 401, 'revoked session access ends cleanly');
  await afterLogout.text();
});

test('H-1: sensitive OABC reads and previews require short-lived owner reauth grants', async () => {
  const store = await tempStore();
  const base = await start(store, { remote: 'off' });
  const cookie = await setupPassword(base);
  setOabcFeatureFlags({ backupRestore: true, schedulerBackup: true, backupRun: true, rulesApply: true });
  try {
    const sensitive: Array<[string, string, unknown?]> = [
      ['GET', '/api/oabc/backup/settings'],
      ['GET', '/api/oabc/backup/status'],
      ['GET', '/api/oabc/write/interrupted'],
      ['GET', '/api/oabc/bots'],
      ['GET', '/api/oabc/backup/packs'],
      ['POST', '/api/oabc/write/preview', { kind: 'rules', localBotId: 'bot_h1_missing' }],
    ];
    for (const [method, pathname, body] of sensitive) {
      const response = method === 'GET'
        ? await fetch(`${base}${pathname}`, { headers: { cookie } })
        : await post(base, pathname, body, { cookie });
      assert.equal(response.status, 403, `${method} ${pathname}`);
      assert.equal((await response.json() as any).code, 'OWNER_REAUTH_REQUIRED', `${method} ${pathname}`);
    }

    const issue = async (operation: string): Promise<any> => {
      const response = await post(base, '/api/oabc/owner-reauth', {
        operation, currentPassword: PASSWORD,
      }, { cookie });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    for (const [operation, pathname] of [
      ['oabc-backup-settings', '/api/oabc/backup/settings'],
      ['oabc-backup-status', '/api/oabc/backup/status'],
      ['oabc-write-interrupted', '/api/oabc/write/interrupted'],
      ['oabc-bots', '/api/oabc/bots'],
    ] as const) {
      const minted = await issue(operation);
      assert.match(minted.grant, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(minted.operation, operation);
      assert.equal(typeof minted.expiresAt, 'string');
      const response = await fetch(`${base}${pathname}`, {
        headers: { cookie, 'x-oabc-reauth': minted.grant },
      });
      assert.equal(response.status, 200, `${pathname} with grant: ${await response.clone().text()}`);
      await response.text();
    }
    const packsGrant = await issue('oabc-backup-packs');
    const packs = await fetch(`${base}/api/oabc/backup/packs`, {
      headers: { cookie, 'x-oabc-reauth': packsGrant.grant },
    });
    const packsText = await packs.text();
    assert.equal(packs.status, 409, packsText);
    assert.equal((JSON.parse(packsText) as any).code, 'folder-unset', 'reauth passed before folder validation');

    const missingPassword = await post(base, '/api/oabc/owner-reauth', { operation: 'oabc-bots' }, { cookie });
    assert.equal(missingPassword.status, 403);
    assert.equal((await missingPassword.json() as any).code, 'OWNER_REAUTH_REQUIRED');
    const badOperation = await post(base, '/api/oabc/owner-reauth', {
      operation: 'oabc-snapshot', currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(badOperation.status, 400);
    assert.equal((await badOperation.json() as any).code, 'INVALID_INPUT');

    const secondLogin = await login(base, PASSWORD);
    assert.equal(secondLogin.status, 200);
    const secondCookie = (secondLogin.headers.get('set-cookie') || '').split(';')[0];
    const sessionGrant = await issue('oabc-backup-status');
    const wrongSession = await fetch(`${base}/api/oabc/backup/status`, {
      headers: { cookie: secondCookie, 'x-oabc-reauth': sessionGrant.grant },
    });
    assert.equal(wrongSession.status, 403);
    assert.equal((await wrongSession.json() as any).code, 'OWNER_REAUTH_INVALID');

    const settingsGrant = await issue('oabc-backup-settings');
    const wrongOperation = await fetch(`${base}/api/oabc/backup/status`, {
      headers: { cookie, 'x-oabc-reauth': settingsGrant.grant },
    });
    assert.equal(wrongOperation.status, 403);
    assert.equal((await wrongOperation.json() as any).code, 'OWNER_REAUTH_INVALID');
  } finally {
    setOabcFeatureFlags({});
  }
});

test('M-4: legacy quota-policy POST is flag-gated and requires the confirmed relation revision under the write guard', async () => {
  const store = await tempStore();
  let bots = [{ id: 'b-rel', name: 'RelBot', agent: 'claude', paused: false }];
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: JSON.stringify({ ok: true, result: { bots } }), stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  try {
    const first = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    assert.match(first.relationRevision, /^[a-f0-9]{64}$/);
    const off = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: first.revision,
      expectedRelationRevision: first.relationRevision,
      policy: first.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(off.status, 403);
    assert.equal((await off.json() as any).code, 'FEATURE_DISABLED');
    assert.equal((await store.readQuotaPolicy()).revision, first.revision, 'flag OFF never writes');

    setOabcFeatureFlags({ quotaPolicyWrite: true });
    const missing = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: first.revision,
      policy: first.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(missing.status, 400);
    const missingBody = await missing.json() as any;
    assert.equal(missingBody.code, 'INVALID_INPUT');
    assert.equal(missingBody.field, 'expectedRelationRevision');

    const wrong = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: first.revision,
      expectedRelationRevision: 'f'.repeat(64),
      policy: first.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(wrong.status, 409);
    const wrongBody = await wrong.json() as any;
    assert.equal(wrongBody.code, 'REVISION_CONFLICT');
    assert.equal(wrongBody.currentRelationRevision, first.relationRevision);
    assert.equal((await store.readQuotaPolicy()).revision, first.revision, 'stale relation never writes');

    bots = [{ id: 'b-rel', name: 'RelBot', agent: 'codex', paused: false }];
    const stale = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: first.revision,
      expectedRelationRevision: first.relationRevision,
      policy: first.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json() as any).code, 'REVISION_CONFLICT');
    assert.equal((await store.readQuotaPolicy()).revision, first.revision);

    const fresh = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    assert.notEqual(fresh.relationRevision, first.relationRevision, 'agent change moves the relation revision');
    const saved = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: fresh.revision,
      expectedRelationRevision: fresh.relationRevision,
      policy: fresh.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(saved.status, 200, await saved.clone().text());
    const savedBody = await saved.json() as any;
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.revision, fresh.revision + 1);
    assert.equal(savedBody.relationRevision, fresh.relationRevision);
  } finally {
    setOabcFeatureFlags({});
  }
});

test('M-4 round 1: failed bot discovery or relation source read blocks quota-policy write even with fallback revision', async () => {
  const store = await tempStore();
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  let failBotDiscovery = false;
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      if (failBotDiscovery) throw new Error('synthetic bot discovery failure');
      return {
        stdout: JSON.stringify({ ok: true, result: { bots: [
          { id: 'b-rel', name: 'RelBot', agent: 'claude', paused: false },
        ] } }),
        stderr: '',
      };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  const relationSource = JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [] },
    },
    departments: {},
  });
  await writeFile(optionsPath, relationSource);
  await store.saveSettings({ optionsPath });
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  try {
    // Failed bot discovery still renders a best-effort GET digest; saving
    // against that exact fallback digest must fail closed with 503.
    failBotDiscovery = true;
    const fallback = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    assert.match(fallback.relationRevision, /^[a-f0-9]{64}$/);
    const blockedByBots = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: fallback.revision,
      expectedRelationRevision: fallback.relationRevision,
      policy: fallback.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(blockedByBots.status, 503);
    assert.equal((await blockedByBots.json() as any).code, 'RELATION_STATE_UNAVAILABLE');
    assert.equal((await store.readQuotaPolicy()).revision, fallback.revision, 'failed discovery never writes');

    // Configured relation source read failure also fails closed before any
    // revision comparison or quota-policy write.
    failBotDiscovery = false;
    const fresh = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    await writeFile(optionsPath, '{broken relation source', 'utf8');
    const blockedBySource = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: fresh.revision,
      expectedRelationRevision: fresh.relationRevision,
      policy: fresh.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(blockedBySource.status, 503);
    assert.equal((await blockedBySource.json() as any).code, 'RELATION_STATE_UNAVAILABLE');
    assert.equal((await store.readQuotaPolicy()).revision, fresh.revision, 'failed relation source never writes');
  } finally {
    await writeFile(optionsPath, relationSource, 'utf8');
    setOabcFeatureFlags({});
  }
});

test('M-4 round 2: malformed or invalid bot discovery blocks quota-policy write; valid lists still save', async () => {
  const store = await tempStore();
  setOabcFeatureFlags({ quotaPolicyWrite: true });
  const validBot = { id: 'b-rel', name: 'RelBot', agent: 'claude', paused: false };
  let botStdout = JSON.stringify({ ok: true, result: { bots: [] } });
  const runner: CliRunner = async (file, args) => {
    if (file === 'orca' && args[0] === 'bot') {
      return { stdout: botStdout, stderr: '' };
    }
    throw new Error(`unexpected command: ${file} ${args.join(' ')}`);
  };
  const optionsPath = path.join(store.root, 'sunday', 'departments.json');
  await fsp.mkdir(path.dirname(optionsPath), { recursive: true });
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [] },
    },
    departments: {},
  }));
  await store.saveSettings({ optionsPath });
  const base = await start(store, { remote: 'off', cliRunner: runner });
  const cookie = await setupPassword(base);
  try {
    const initial = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    const cases: Array<[string, string]> = [
      ['malformed JSON', '{"ok":true,"result":{"bots":['],
      ['failure envelope without bot list', JSON.stringify({ ok: false, error: 'synthetic failed' })],
      ['missing bot array', JSON.stringify({ ok: true, result: {} })],
      ['non-array bot field', JSON.stringify({ ok: true, result: { bots: 'not-an-array' } })],
      ['null bot entry', JSON.stringify({ ok: true, result: { bots: [null] } })],
      ['string bot entry', JSON.stringify({ ok: true, result: { bots: ['bad'] } })],
      ['empty object bot entry', JSON.stringify({ ok: true, result: { bots: [{}] } })],
      ['mixed invalid bot entry', JSON.stringify({ ok: true, result: { bots: [validBot, {}] } })],
      ['missing bot id', JSON.stringify({ ok: true, result: { bots: [{ name: 'NoId', agent: 'claude' }] } })],
      ['missing bot name', JSON.stringify({ ok: true, result: { bots: [{ id: 'b-noname', agent: 'claude' }] } })],
      ['non-string bot agent', JSON.stringify({ ok: true, result: { bots: [{ ...validBot, agent: 42 }] } })],
    ];
    for (const [label, stdout] of cases) {
      botStdout = stdout;
      const fallback = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
      const blocked = await post(base, '/api/quota-policy', {
        operation: 'edit',
        expectedRevision: fallback.revision,
        expectedRelationRevision: fallback.relationRevision,
        policy: fallback.policy,
        currentPassword: PASSWORD,
      }, { cookie });
      assert.equal(blocked.status, 503, label);
      assert.equal((await blocked.json() as any).code, 'RELATION_STATE_UNAVAILABLE', label);
      assert.equal((await store.readQuotaPolicy()).revision, initial.revision, `${label} never writes`);
    }

    // A genuinely valid empty bot array still saves with its matching revision.
    botStdout = JSON.stringify({ ok: true, result: { bots: [] } });
    const fresh = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    const saved = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: fresh.revision,
      expectedRelationRevision: fresh.relationRevision,
      policy: fresh.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(saved.status, 200, await saved.clone().text());
    const savedBody = await saved.json() as any;
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.revision, fresh.revision + 1);
    assert.equal(savedBody.relationRevision, fresh.relationRevision);

    // Well-formed non-empty rows also pass strict discovery and move the digest.
    botStdout = JSON.stringify({ ok: true, result: { bots: [validBot] } });
    const withBot = await (await fetch(`${base}/api/quota-policy`, { headers: { cookie } })).json() as any;
    assert.equal(withBot.revision, savedBody.revision);
    assert.notEqual(withBot.relationRevision, fresh.relationRevision, 'valid bot agent state changes the digest');
    const savedWithBot = await post(base, '/api/quota-policy', {
      operation: 'edit',
      expectedRevision: withBot.revision,
      expectedRelationRevision: withBot.relationRevision,
      policy: withBot.policy,
      currentPassword: PASSWORD,
    }, { cookie });
    assert.equal(savedWithBot.status, 200, await savedWithBot.clone().text());
    const savedWithBotBody = await savedWithBot.json() as any;
    assert.equal(savedWithBotBody.revision, withBot.revision + 1);
    assert.equal(savedWithBotBody.relationRevision, withBot.relationRevision);
  } finally {
    setOabcFeatureFlags({});
  }
});

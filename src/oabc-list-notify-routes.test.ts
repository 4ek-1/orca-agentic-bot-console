import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs, { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CliRunner } from './adapters/orca-cli';
import type { BackupProtectedRoots } from './oabc-backup-folder';
import type { Store as StoreInstance } from './store';
import type { ApiRouteContext } from './routes';
import type { OabcOwnerReauthOperation, OabcWriteRuntime } from './oabc-write-routes';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';
import { createFeatureFlags, defaultFeatureFlags, setOabcFeatureFlags } from './oabc-feature-flags';

const localRequire = createRequire(__filename);
const aclPath = localRequire.resolve('./oabc-backup-acl');
const realAcl = localRequire('./oabc-backup-acl') as typeof import('./oabc-backup-acl');
const backupPath = localRequire.resolve('./oabc-backup');
delete localRequire.cache[backupPath];
localRequire.cache[aclPath] = {
  id: aclPath,
  filename: aclPath,
  loaded: true,
  exports: {
    ...realAcl,
    inspectBackupRootAcl(request: Parameters<typeof realAcl.inspectBackupRootAcl>[0]) {
      let nativeRealPath = request.root;
      try {
        nativeRealPath = fs.realpathSync.native(request.root);
      } catch {
        // Missing roots fail inside inspectBackupRootLocation before the probe.
      }
      const facts = { driveType: 'Fixed', filesystem: 'NTFS', nativeRealPath };
      return realAcl.inspectBackupRootLocation(request, () => facts);
    },
  },
  children: [],
  paths: [],
} as unknown as NodeModule;
const backupModule = localRequire('./oabc-backup') as typeof import('./oabc-backup');
const folderModule = localRequire('./oabc-backup-folder') as typeof import('./oabc-backup-folder');
const { validateBackupFolder } = folderModule;
const routesModule = localRequire('./routes') as typeof import('./routes');
const writeRoutesModule = localRequire('./oabc-write-routes') as typeof import('./oabc-write-routes');
const { mintOabcOwnerReauthGrant } = writeRoutesModule;
const {
  API_ROUTES, handleOabcBackupPacks, handleOabcBotsList,
  readJsonBody, sendJson, isJsonContentType, UnsupportedMediaTypeError,
} = routesModule;
const storeModule = localRequire('./store') as typeof import('./store');
const { Store } = storeModule;
const serverV2Module = localRequire('./server-v2') as typeof import('./server-v2');

const PASSWORD = 'List-Notify-Routes-Password-8841';
const APP_ROOT = path.resolve(__dirname, '..');
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;
const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
  setOabcFeatureFlags({});
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
  for (const dir of dirs.splice(0)) await cleanupSuiteTempDir(dir);
});

function rememberEnv(...keys: string[]): void {
  for (const key of keys) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  }
}

interface CapturedResponse {
  status: number;
  body: any;
}

interface RouteFixture {
  base: string;
  dataDir: string;
  botsRoot: string;
  backupDir: string;
  store: StoreInstance;
  protectedRoots: BackupProtectedRoots;
  cliRunner: CliRunner;
}

async function createFixture(prefix: string): Promise<RouteFixture> {
  const base = await createSuiteTempDir(prefix);
  dirs.push(base);
  const botsRoot = path.join(base, '.orca', 'bots');
  const alpha = path.join(botsRoot, 'Alpha');
  const beta = path.join(botsRoot, 'Beta');
  const backupDir = path.join(base, 'storage', 'backup');
  const dataDir = path.join(base, 'data');
  for (const dir of [botsRoot, alpha, beta, backupDir, dataDir]) mkdirSync(dir, { recursive: true });
  rememberEnv(...ENV_KEYS);
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  delete process.env.OneDrive;
  delete process.env.OneDriveConsumer;
  delete process.env.OneDriveCommercial;
  const store = new Store(dataDir);
  await store.init();
  await store.setupPasswordAtomic(PASSWORD, { requirePasswordOnPc: true });
  const settingsPath = path.join(dataDir, 'settings.json');
  const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>;
  raw.backup.folder = backupDir;
  writeFileSync(settingsPath, JSON.stringify(raw, null, 2));
  const protectedRoots: BackupProtectedRoots = {
    botHomes: [botsRoot, alpha, beta], install: [APP_ROOT], sharedOrSynced: [], checkout: [APP_ROOT],
  };
  const cliRunner: CliRunner = async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: { bots: [{ id: 'bot_a', name: 'Alpha', agent: 'claude', paused: false }] },
    }),
    stderr: '',
  });
  return { base, dataDir, botsRoot, backupDir, store, protectedRoots, cliRunner };
}

function makeRuntime(
  fixture: RouteFixture,
  options: {
    flags?: ReturnType<typeof createFeatureFlags>;
    protectedRoots?: BackupProtectedRoots | null;
    approvedBotsRoot?: string;
  } = {},
): OabcWriteRuntime {
  const runtime: OabcWriteRuntime = {
    flags: options.flags ?? createFeatureFlags({ rulesApply: true, backupRestore: true, schedulerBackup: true }),
    approvedBotsRoot: options.approvedBotsRoot ?? fixture.botsRoot,
    sameDiskProbe: () => false,
    ...(options.protectedRoots === undefined ? { protectedRoots: fixture.protectedRoots }
      : options.protectedRoots === null ? {} : { protectedRoots: options.protectedRoots }),
    sendJson, readJsonBody, isJsonContentType, unsupportedMediaType: () => new UnsupportedMediaTypeError(),
  };
  // A null override exercises the unavailable-roots branch explicitly.
  if (options.protectedRoots === null) runtime.protectedRoots = null;
  return runtime;
}

async function invoke(
  handler: (ctx: ApiRouteContext, rt: OabcWriteRuntime) => Promise<void>,
  fixture: RouteFixture,
  options: {
    runtime?: OabcWriteRuntime;
    loopbackDirect?: boolean;
    cliRunner?: CliRunner;
    pathname?: string;
    method?: 'GET' | 'POST';
    body?: unknown;
    reauth?: 'auto' | 'none' | string;
    auth?: ApiRouteContext['auth'];
  } = {},
): Promise<CapturedResponse> {
  const bodyText = options.body === undefined ? '' : JSON.stringify(options.body);
  const req = Readable.from(bodyText ? [Buffer.from(bodyText)] : []) as unknown as IncomingMessage;
  (req as any).headers = bodyText
    ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(bodyText)) }
    : {};
  (req as any).method = options.method ?? 'GET';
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
  const pathname = options.pathname ?? '/api/oabc/bots';
  const auth = options.auth ?? {
    authenticated: true, token: 'test-session-token', method: 'password' as const, deviceId: null,
  };
  const ctx = {
    req, res, store: fixture.store,
    url: new URL(`http://127.0.0.1${pathname}`),
    loopbackDirect: options.loopbackDirect ?? true,
    isRemote: false,
    auth,
    cliRunner: options.cliRunner ?? fixture.cliRunner,
    now: () => Date.now(),
  } as unknown as ApiRouteContext;
  const reauth = options.reauth ?? 'auto';
  if (reauth !== 'none' && (options.loopbackDirect ?? true)) {
    if (reauth === 'auto') {
      const operation: OabcOwnerReauthOperation = pathname.startsWith('/api/oabc/backup/packs')
        ? 'oabc-backup-packs'
        : pathname === '/api/oabc/write/preview'
          ? 'oabc-write-preview'
          : pathname === '/api/oabc/write/interrupted'
            ? 'oabc-write-interrupted'
            : 'oabc-bots';
      const settings = await fixture.store.getOwnerCredentialProof();
      const minted = mintOabcOwnerReauthGrant(ctx, operation, {
        passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
      });
      assert.ok(minted, 'test owner reauth grant must be issued');
      (req as any).headers['x-oabc-reauth'] = minted.grant;
    } else {
      (req as any).headers['x-oabc-reauth'] = reauth;
    }
  }
  await handler(ctx, options.runtime ?? makeRuntime(fixture));
  return { status, body };
}

async function addPack(
  fixture: RouteFixture,
  options: {
    backupId: string;
    category: 'daily-bots' | 'pre-change';
    botId: string;
    botName: string;
    fileName: string;
    createdAt: string;
    missingOptional?: string[];
    slug?: string;
  },
): Promise<void> {
  const home = path.join(fixture.botsRoot, options.botName);
  writeFileSync(path.join(home, options.fileName), `content for ${options.botName}`);
  const capabilityResult = await validateBackupFolder({
    folder: fixture.backupDir, protectedRoots: fixture.protectedRoots, sameDiskProbe: () => false,
  });
  assert.equal(capabilityResult.ok, true, JSON.stringify(capabilityResult));
  if (!capabilityResult.ok) throw new Error('backup fixture capability unavailable');
  const created = await backupModule.createBotTouchedPack({
    capability: capabilityResult.capability,
    homeRoot: home,
    botId: options.botId,
    botName: options.botName,
    category: options.category,
    reason: 'route test pack',
    backupId: options.backupId,
    createdAt: options.createdAt,
    approvals: [],
    files: [options.fileName],
    missingOptional: options.missingOptional ?? [],
    ...(options.slug === undefined ? {} : { slug: options.slug }),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
}

function setBackupFolder(fixture: RouteFixture, folder: string | null): void {
  const settingsPath = path.join(fixture.dataDir, 'settings.json');
  const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>;
  raw.backup.folder = folder;
  writeFileSync(settingsPath, JSON.stringify(raw, null, 2));
}

function rawRequest(
  port: number, pathname: string, headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'GET', headers,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed: unknown = null;
        try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function startHttp(fixture: RouteFixture) {
  const started = await serverV2Module.startServerV2(fixture.store, {
    port: 0, publicDir: path.resolve('public'), cliRunner: fixture.cliRunner,
    oabcBackupSameDiskProbe: () => false,
  });
  const baseUrl = `http://${started.host}:${started.port}`;
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(login.status, 200, await login.text());
  const headerList = typeof (login.headers as any).getSetCookie === 'function'
    ? (login.headers as any).getSetCookie() as string[]
    : [login.headers.get('set-cookie') || ''];
  const cookie = headerList[0].split(';', 1)[0];
  assert.match(cookie, /^orca_session=/);
  return {
    baseUrl, port: started.port, cookie,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        started.server.close((error?: Error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

test('list routes register as auth + loopbackOnly and all 11 OABC flags default OFF', () => {
  const expected: Array<[string, RegExp]> = [
    ['oabc-bots', /^\/api\/oabc\/bots$/],
    ['oabc-backup-packs', /^\/api\/oabc\/backup\/packs$/],
  ];
  for (const [id, pattern] of expected) {
    const route = API_ROUTES.find((entry) => entry.id === id);
    assert.ok(route, id);
    assert.equal(route.method, 'GET', id);
    assert.equal(route.access, 'auth', id);
    assert.equal(route.loopbackOnly, true, id);
    assert.deepEqual(route.pattern, pattern);
  }
  const flags = defaultFeatureFlags();
  const listed = flags.list();
  assert.equal(listed.length, 11);
  assert.equal(listed.every((entry) => entry.enabled === false && entry.definitionDefault === false), true);
  assert.deepEqual(flags.enabledWriteFlags(), []);
});

test('local bots list returns resolved and unresolved safe entries with no raw paths', async () => {
  const fixture = await createFixture('oabc-list-bots-');
  const runner: CliRunner = async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: {
        bots: [
          { id: 'bot_a', name: 'Alpha', agent: 'claude', paused: false },
          { id: 'bot_b', name: 'MissingBot', agent: 'claude', paused: false },
          { id: 'bot_c', name: '' },
          { id: 'Z:\\Synthetic\\secret', name: '..\\escape' },
          { name: 'NoId' },
        ],
      },
    }),
    stderr: '',
  });
  const result = await invoke(handleOabcBotsList, fixture, {
    cliRunner: runner,
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ backupRestore: true }) }),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  const bots = result.body.bots as Array<Record<string, unknown>>;
  const allowedKeys = new Set(['botId', 'name', 'status', 'reason']);
  for (const entry of bots) {
    for (const key of Object.keys(entry)) assert.equal(allowedKeys.has(key), true, key);
    assert.equal(entry.status === 'resolved' || entry.status === 'unresolved', true);
    if (entry.status === 'resolved') assert.equal('reason' in entry, false);
    else assert.match(String(entry.reason), /^[a-z][a-z0-9-]{0,63}$/);
  }
  assert.deepEqual(bots.find((entry) => entry.botId === 'bot_a'),
    { botId: 'bot_a', name: 'Alpha', status: 'resolved' });
  assert.deepEqual(bots.find((entry) => entry.botId === 'bot_b'),
    { botId: 'bot_b', name: 'MissingBot', status: 'unresolved', reason: 'missing-home' });
  const missingNameEntries = bots.filter((entry) => entry.botId === 'bot_c');
  assert.equal(missingNameEntries.length, 1, 'missing-name entry is not duplicated');
  assert.deepEqual(missingNameEntries[0],
    { botId: 'bot_c', name: '', status: 'unresolved', reason: 'invalid-bot-name' });
  const invalidId = bots.find((entry) => entry.reason === 'invalid-id');
  assert.ok(invalidId);
  assert.equal(invalidId.botId, null);
  assert.equal(invalidId.name, '[masked]');
  assert.ok(bots.find((entry) => entry.reason === 'missing-id' && entry.botId === null && entry.name === 'NoId'));
  const serialized = JSON.stringify(result.body);
  assert.equal(serialized.includes(fixture.base), false);
  assert.equal(serialized.includes(fixture.botsRoot), false);
  assert.equal(serialized.includes('Z:\\Synthetic'), false);
  assert.equal(serialized.includes('..\\escape'), false);

  const flagsOff = await invoke(handleOabcBotsList, fixture, {
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({}) }),
  });
  assert.equal(flagsOff.status, 403);
  assert.equal(flagsOff.body.code, 'FEATURE_DISABLED');
  const remote = await invoke(handleOabcBotsList, fixture, { loopbackDirect: false });
  assert.equal(remote.status, 403);
  assert.equal(remote.body.code, 'PC_ONLY_ACTION');

  const failingRunner: CliRunner = async () => { throw new Error(`cli failed at ${fixture.base}`); };
  const failed = await invoke(handleOabcBotsList, fixture, {
    cliRunner: failingRunner,
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ schedulerBackup: true }) }),
  });
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.body, { ok: false, code: 'BOT_LIST_FAILED', error: 'local bot list could not be read' });
  assert.equal(JSON.stringify(failed.body).includes(fixture.base), false);

  for (const flag of ['rulesApply', 'backupRestore', 'backupRun', 'schedulerBackup'] as const) {
    const enabled = await invoke(handleOabcBotsList, fixture, {
      cliRunner: runner,
      runtime: makeRuntime(fixture, { flags: createFeatureFlags({ [flag]: true }) }),
    });
    assert.equal(enabled.status, 200, flag);
  }
});

test('verified backup packs list returns only verified packs with safe metadata and filters', async () => {
  const fixture = await createFixture('oabc-list-packs-');
  await addPack(fixture, {
    backupId: 'pack-complete1', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-01T00:00:00.000Z',
  });
  await addPack(fixture, {
    backupId: 'pack-partial1', category: 'pre-change', botId: 'bot_b', botName: 'Beta',
    fileName: 'rules.md', createdAt: '2026-01-02T00:00:00.000Z', missingOptional: ['gone.md'],
  });
  await addPack(fixture, {
    backupId: 'pack-pre00001', category: 'pre-change', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-03T00:00:00.000Z',
  });
  await addPack(fixture, {
    backupId: 'slotpack01', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-04T00:00:00.000Z',
  });
  await addPack(fixture, {
    backupId: 'long--slotpack01', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-05T00:00:00.000Z',
  });
  await addPack(fixture, {
    backupId: 'broken--pack01', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-06T00:00:00.000Z',
  });
  const dailyDir = path.join(fixture.backupDir, 'daily-bots');
  const corruptDir = readdirSync(dailyDir).find((name) => name.endsWith('--broken--pack01'));
  assert.ok(corruptDir);
  writeFileSync(path.join(dailyDir, corruptDir!, 'payload', 'notes.md'), 'tampered payload');

  const list = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs',
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ schedulerBackup: true }) }),
  });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.ok, true);
  const packs = list.body.packs as Array<Record<string, unknown>>;
  assert.equal(packs.length, 5);
  for (const pack of packs) {
    assert.deepEqual(Object.keys(pack).sort(), [
      'backupId', 'botId', 'category', 'complete', 'createdAt', 'manifestSha256', 'partial',
    ]);
    assert.match(String(pack.manifestSha256), /^[a-f0-9]{64}$/);
    assert.equal(typeof pack.complete, 'boolean');
    assert.equal(typeof pack.partial, 'boolean');
    assert.equal(pack.complete, !pack.partial);
  }
  assert.deepEqual(packs.find((pack) => pack.backupId === 'pack-complete1'), {
    backupId: 'pack-complete1', botId: 'bot_a', category: 'daily-bots',
    createdAt: '2026-01-01T00:00:00.000Z', complete: true, partial: false,
    manifestSha256: packs.find((pack) => pack.backupId === 'pack-complete1')!.manifestSha256,
  });
  const partial = packs.find((pack) => pack.backupId === 'pack-partial1');
  assert.ok(partial);
  assert.equal(partial.botId, 'bot_b');
  assert.equal(partial.category, 'pre-change');
  assert.equal(partial.complete, false);
  assert.equal(partial.partial, true);
  const shortCollision = packs.find((pack) => pack.backupId === 'slotpack01');
  const longCollision = packs.find((pack) => pack.backupId === 'long--slotpack01');
  assert.ok(shortCollision, 'short suffix-colliding pack remains verified');
  assert.ok(longCollision, 'long suffix-colliding pack remains verified');
  assert.equal(shortCollision!.complete, true);
  assert.equal(longCollision!.complete, true);
  assert.equal(shortCollision!.botId, 'bot_a');
  assert.equal(longCollision!.botId, 'bot_a');
  assert.notEqual(shortCollision!.manifestSha256, longCollision!.manifestSha256);
  assert.equal(packs.some((pack) => pack.backupId === 'broken--pack01'), false);
  assert.deepEqual(list.body.skipped, [
    { category: 'daily-bots', backupId: null, reason: 'unverified' },
  ]);
  const serialized = JSON.stringify(list.body);
  assert.equal(serialized.includes(fixture.base), false);
  assert.equal(serialized.includes(fixture.backupDir), false);
  assert.equal(serialized.includes('payload'), false);
  assert.equal(serialized.includes('notes.md'), false);

  const byCategory = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs?category=pre-change',
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ backupRestore: true }) }),
  });
  assert.equal(byCategory.status, 200, JSON.stringify(byCategory.body));
  assert.deepEqual(byCategory.body.packs.map((pack: any) => pack.backupId).sort(),
    ['pack-partial1', 'pack-pre00001']);
  assert.deepEqual(byCategory.body.skipped, []);

  const byBot = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs?botId=bot_b',
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ backupRun: true }) }),
  });
  assert.equal(byBot.status, 200);
  assert.deepEqual(byBot.body.packs.map((pack: any) => pack.backupId), ['pack-partial1']);

  const byBotCategory = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs?botId=bot_a&category=daily-bots',
  });
  assert.equal(byBotCategory.status, 200);
  assert.deepEqual(byBotCategory.body.packs.map((pack: any) => pack.backupId).sort(),
    ['long--slotpack01', 'pack-complete1', 'slotpack01']);

  for (const query of ['?botId=..%2Fescape', '?botId=', '?category=unknown', '?category=']) {
    const bad = await invoke(handleOabcBackupPacks, fixture, {
      pathname: `/api/oabc/backup/packs${query}`,
    });
    assert.equal(bad.status, 400, query);
    assert.equal(bad.body.code, 'INVALID_INPUT', query);
  }

  const flagsOff = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs',
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({}) }),
  });
  assert.equal(flagsOff.status, 403);
  assert.equal(flagsOff.body.code, 'FEATURE_DISABLED');
  const remote = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', loopbackDirect: false,
  });
  assert.equal(remote.status, 403);
  assert.equal(remote.body.code, 'PC_ONLY_ACTION');
});

test('verified pack inventory accepts delimiter-rich slugs and keeps ambiguous unverified IDs unknown', async () => {
  const fixture = await createFixture('oabc-list-packs-slugs-');
  await addPack(fixture, {
    backupId: 'slugpack01', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-02-01T00:00:00.000Z', slug: 'team--daily',
  });
  await addPack(fixture, {
    backupId: 'slugpack02', category: 'daily-bots', botId: 'bot_b', botName: 'Beta',
    fileName: 'rules.md', createdAt: '2026-02-02T00:00:00.000Z', slug: 'team-',
  });
  await addPack(fixture, {
    backupId: 'brokenpack01', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-02-03T00:00:00.000Z', slug: 'team--daily',
  });
  const dailyDir = path.join(fixture.backupDir, 'daily-bots');
  const corruptDir = readdirSync(dailyDir).find((name) => name.endsWith('--brokenpack01'));
  assert.ok(corruptDir);
  writeFileSync(path.join(dailyDir, corruptDir!, 'payload', 'notes.md'), 'tampered payload');

  const listed = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs',
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const packs = listed.body.packs as Array<Record<string, unknown>>;
  assert.deepEqual(packs.map((pack) => pack.backupId).sort(), ['slugpack01', 'slugpack02']);
  const first = packs.find((pack) => pack.backupId === 'slugpack01');
  const second = packs.find((pack) => pack.backupId === 'slugpack02');
  assert.ok(first);
  assert.ok(second);
  assert.equal(first!.botId, 'bot_a');
  assert.equal(first!.category, 'daily-bots');
  assert.equal(first!.complete, true);
  assert.match(String(first!.manifestSha256), /^[a-f0-9]{64}$/);
  assert.equal(second!.botId, 'bot_b');
  assert.equal(second!.category, 'daily-bots');
  assert.equal(second!.complete, true);
  assert.match(String(second!.manifestSha256), /^[a-f0-9]{64}$/);
  assert.equal(packs.some((pack) => pack.backupId === 'brokenpack01'), false);
  assert.deepEqual(listed.body.skipped, [
    { category: 'daily-bots', backupId: null, reason: 'unverified' },
  ]);
  const serialized = JSON.stringify(listed.body);
  assert.equal(serialized.includes(fixture.base), false);
  assert.equal(serialized.includes('team--daily'), false);
  assert.equal(serialized.includes('team-'), false);
  assert.equal(serialized.includes('brokenpack01'), false);
});

test('verified pack inventory rejects a manifest identity that differs from the published entry', async () => {
  const fixture = await createFixture('oabc-list-packs-mismatch-');
  await addPack(fixture, {
    backupId: 'mismatch01', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-08T00:00:00.000Z',
  });
  const dailyDir = path.join(fixture.backupDir, 'daily-bots');
  const originalDir = readdirSync(dailyDir).find((name) => name.endsWith('--mismatch01'));
  assert.ok(originalDir);
  const renamedDir = originalDir!.replace(/--mismatch01$/, '--otherid01');
  renameSync(path.join(dailyDir, originalDir!), path.join(dailyDir, renamedDir));
  const listed = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs',
  });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.packs, []);
  assert.deepEqual(listed.body.skipped, [
    { category: 'daily-bots', backupId: 'otherid01', reason: 'unverified' },
  ]);
});

test('colon bot IDs are accepted consistently by bot list and pack inventory filtering', async () => {
  const fixture = await createFixture('oabc-list-colon-bot-');
  const runner: CliRunner = async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: { bots: [{ id: 'a:alpha', name: 'Alpha', agent: 'claude', paused: false }] },
    }),
    stderr: '',
  });
  const bots = await invoke(handleOabcBotsList, fixture, { cliRunner: runner });
  assert.equal(bots.status, 200, JSON.stringify(bots.body));
  assert.deepEqual(bots.body.bots, [{ botId: 'a:alpha', name: 'Alpha', status: 'resolved' }]);

  await addPack(fixture, {
    backupId: 'pack-colon01', category: 'daily-bots', botId: 'a:alpha', botName: 'Alpha',
    fileName: 'notes.md', createdAt: '2026-01-07T00:00:00.000Z',
  });
  const filtered = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs?botId=a:alpha',
  });
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
  assert.deepEqual(filtered.body.packs, [{
    backupId: 'pack-colon01', botId: 'a:alpha', category: 'daily-bots',
    createdAt: '2026-01-07T00:00:00.000Z', complete: true, partial: false,
    manifestSha256: filtered.body.packs[0].manifestSha256,
  }]);
  assert.match(filtered.body.packs[0].manifestSha256, /^[a-f0-9]{64}$/);
});

test('verified backup packs list handles unconfigured, missing, Git checkout and unavailable roots safely', async () => {
  const fixture = await createFixture('oabc-list-packs-folders-');
  const runtime = makeRuntime(fixture, { flags: createFeatureFlags({ backupRestore: true }) });

  setBackupFolder(fixture, null);
  const unset = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', runtime,
  });
  assert.equal(unset.status, 409);
  assert.deepEqual(unset.body, { ok: false, code: 'folder-unset', error: 'no backup folder is configured' });

  const missingDir = path.join(fixture.base, 'storage', 'missing', 'backup');
  setBackupFolder(fixture, missingDir);
  const missing = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', runtime,
  });
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'folder-missing');
  assert.equal(JSON.stringify(missing.body).includes(fixture.base), false);
  assert.equal(JSON.stringify(missing.body).includes(missingDir), false);

  const checkoutRoot = path.join(fixture.base, 'storage', 'checkout');
  const checkoutBackup = path.join(checkoutRoot, 'backup');
  mkdirSync(checkoutBackup, { recursive: true });
  mkdirSync(path.join(checkoutRoot, '.git'));
  setBackupFolder(fixture, checkoutBackup);
  const checkout = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', runtime,
  });
  assert.equal(checkout.status, 409);
  assert.deepEqual(checkout.body, {
    ok: false, code: 'checkout-refused', error: 'backup folder is inside a Git checkout', warnings: [],
  });
  assert.equal(JSON.stringify(checkout.body).includes(fixture.base), false);

  setBackupFolder(fixture, fixture.botsRoot);
  const overlap = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', runtime,
  });
  assert.equal(overlap.status, 409);
  assert.equal(overlap.body.code, 'folder-invalid');
  assert.equal(overlap.body.error, 'backup folder is invalid');
  assert.equal(JSON.stringify(overlap.body).includes(fixture.base), false);

  setBackupFolder(fixture, fixture.backupDir);
  const noRoots = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs',
    runtime: makeRuntime(fixture, {
      flags: createFeatureFlags({ backupRestore: true }), protectedRoots: null,
    }),
  });
  assert.equal(noRoots.status, 409);
  assert.deepEqual(noRoots.body, {
    ok: false, code: 'folder-unavailable', error: 'backup folder validation is unavailable',
  });
});

test('HTTP gates reject unauthenticated, proxied and flag-off list requests', async () => {
  const fixture = await createFixture('oabc-list-http-');
  const server = await startHttp(fixture);
  try {
    setOabcFeatureFlags({});
    for (const pathname of ['/api/oabc/bots', '/api/oabc/backup/packs']) {
      const off = await fetch(`${server.baseUrl}${pathname}`, { headers: { cookie: server.cookie } });
      assert.equal(off.status, 403, pathname);
      assert.equal((await off.json() as any).code, 'FEATURE_DISABLED', pathname);

      const unauthenticated = await fetch(`${server.baseUrl}${pathname}`);
      assert.equal(unauthenticated.status, 401, pathname);
      assert.equal((await unauthenticated.json() as any).code, 'AUTH_REQUIRED', pathname);

      const proxy = await rawRequest(server.port, pathname, {
        host: `127.0.0.1:${server.port}`, cookie: server.cookie, 'x-forwarded-for': '127.0.0.1',
      });
      assert.equal(proxy.status, 403, pathname);
      assert.equal(proxy.body.code, 'PROXY_FORBIDDEN', pathname);
    }

    setOabcFeatureFlags({ schedulerBackup: true });
    const issueGrant = async (operation: string): Promise<string> => {
      const grantResponse = await fetch(`${server.baseUrl}/api/oabc/owner-reauth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: server.cookie },
        body: JSON.stringify({ operation, currentPassword: PASSWORD }),
      });
      assert.equal(grantResponse.status, 200, await grantResponse.clone().text());
      return (await grantResponse.json() as any).grant as string;
    };
    const bots = await fetch(`${server.baseUrl}/api/oabc/bots`, {
      headers: { cookie: server.cookie, 'x-oabc-reauth': await issueGrant('oabc-bots') },
    });
    assert.equal(bots.status, 200, await bots.clone().text());
    const botsBody = await bots.json() as any;
    assert.equal(botsBody.ok, true);
    assert.equal(botsBody.bots.some((entry: any) => entry.botId === 'bot_a'
      && entry.name === 'Alpha' && entry.status === 'resolved'), true);

    await addPack(fixture, {
      backupId: 'pack-http0001', category: 'daily-bots', botId: 'bot_a', botName: 'Alpha',
      fileName: 'notes.md', createdAt: '2026-01-05T00:00:00.000Z',
    });
    const packs = await fetch(`${server.baseUrl}/api/oabc/backup/packs?botId=bot_a`, {
      headers: { cookie: server.cookie, 'x-oabc-reauth': await issueGrant('oabc-backup-packs') },
    });
    assert.equal(packs.status, 200, await packs.clone().text());
    const packsBody = await packs.json() as any;
    assert.equal(packsBody.ok, true);
    assert.deepEqual(packsBody.packs.map((entry: any) => entry.backupId), ['pack-http0001']);
  } finally {
    setOabcFeatureFlags({});
    await server.close();
  }
});

test('H-1: local bot and verified pack lists require a session+operation owner grant', async () => {
  const fixture = await createFixture('oabc-list-h1-');
  const runtime = makeRuntime(fixture, { flags: createFeatureFlags({ backupRestore: true }) });
  const missingBots = await invoke(handleOabcBotsList, fixture, { runtime, reauth: 'none' });
  assert.equal(missingBots.status, 403);
  assert.equal(missingBots.body.code, 'OWNER_REAUTH_REQUIRED');
  const missingPacks = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', runtime, reauth: 'none',
  });
  assert.equal(missingPacks.status, 403);
  assert.equal(missingPacks.body.code, 'OWNER_REAUTH_REQUIRED');
  const invalid = await invoke(handleOabcBotsList, fixture, { runtime, reauth: 'not-a-real-grant' });
  assert.equal(invalid.status, 403);
  assert.equal(invalid.body.code, 'OWNER_REAUTH_INVALID');

  const settings = await fixture.store.getSettings();
  const auth: ApiRouteContext['auth'] = {
    authenticated: true, token: 'list-session', method: 'password', deviceId: null,
  };
  const minted = mintOabcOwnerReauthGrant({
    store: fixture.store, loopbackDirect: true, isRemote: false, auth, now: () => Date.now(),
  } as unknown as ApiRouteContext, 'oabc-bots', {
    passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
  });
  assert.ok(minted);
  const wrongOperation = await invoke(handleOabcBackupPacks, fixture, {
    pathname: '/api/oabc/backup/packs', runtime, reauth: minted.grant, auth,
  });
  assert.equal(wrongOperation.status, 403);
  assert.equal(wrongOperation.body.code, 'OWNER_REAUTH_INVALID');
});

test('local bot list resolves 7 exact-case bot folders and does not synthesize mixed-case bindings', async () => {
  const fixture = await createFixture('oabc-bots-exact-');
  const days = [
    ['490fb637-8c42-4da6-9815-50c35eca4ba4', 'Friday'],
    ['b3a3a6f0-fad0-4959-bfa0-e6cce5365dbb', 'Saturday'],
    ['8d347843-460b-4376-afd8-a40d1e073a39', 'Monday'],
    ['11ebe7cd-c1f6-4a79-8b02-5a2fe8b2a18c', 'Sunday'],
    ['f2026fa4-702a-44a5-a6ac-8c5e9b69d193', 'Tuesday'],
    ['6124b39b-e9d0-42cb-8a53-7794d6e00fb5', 'Wednesday'],
    ['7d5a881e-e1a0-451f-954f-fc430f7d7d8f', 'Thursday'],
  ] as const;
  for (const [, name] of days) mkdirSync(path.join(fixture.botsRoot, name));
  const runner: CliRunner = async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: { bots: days.map(([id, name]) => ({ id, name, agent: 'antigravity', paused: false })) },
    }),
    stderr: '',
  });
  const result = await invoke(handleOabcBotsList, fixture, {
    cliRunner: runner,
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ schedulerBackup: true }) }),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(result.body.bots.length, 7);
  assert.deepEqual(
    result.body.bots.map((entry: any) => [entry.botId, entry.name, entry.status]),
    days.map(([id, name]) => [id, name, 'resolved']),
  );
  assert.equal(result.body.bots.some((entry: any) => 'reason' in entry), false);

  // Standalone B2 must not override B1's name resolution: mixed-case folders
  // stay unresolved for list, preview and secret approval until B1's shared
  // resolver lands in the merge.
  const mixedFixture = await createFixture('oabc-bots-mixed-');
  mkdirSync(path.join(mixedFixture.botsRoot, 'sAtUrDaY'));
  writeFileSync(path.join(mixedFixture.botsRoot, 'sAtUrDaY', 'notes.md'), 'line one\n');
  const mixedId = 'bot_saturday';
  const mixedRunner: CliRunner = async () => ({
    stdout: JSON.stringify({
      ok: true,
      result: { bots: [{ id: mixedId, name: 'Saturday', agent: 'antigravity', paused: false }] },
    }),
    stderr: '',
  });
  const mixedRuntime = makeRuntime(mixedFixture, { flags: createFeatureFlags({ rulesApply: true, backupRestore: true }) });
  const expectedReason = 'alias-collision';
  const mixedList = await invoke(handleOabcBotsList, mixedFixture, { cliRunner: mixedRunner, runtime: mixedRuntime });
  assert.equal(mixedList.status, 200, JSON.stringify(mixedList.body));
  assert.equal(mixedList.body.bots.length, 1);
  assert.equal(mixedList.body.bots[0].botId, mixedId);
  assert.equal(mixedList.body.bots[0].status, 'unresolved');
  assert.equal(mixedList.body.bots[0].reason, expectedReason);

  const mixedPreview = await invoke(writeRoutesModule.handleOabcWritePreview, mixedFixture, {
    method: 'POST',
    pathname: '/api/oabc/write/preview',
    body: { kind: 'rules', localBotId: mixedId },
    cliRunner: mixedRunner,
    runtime: mixedRuntime,
  });
  assert.equal(mixedPreview.status, 409, JSON.stringify(mixedPreview.body));
  assert.equal(mixedPreview.body.code, expectedReason);

  mixedRuntime.verifyOwnerReauth = async () => {
    const proof = await mixedFixture.store.getOwnerCredentialProof();
    return { passwordHash: proof.passwordHash!, passwordSalt: proof.passwordSalt! };
  };
  const mixedApproval = await invoke(writeRoutesModule.handleOabcWriteSecretApproval, mixedFixture, {
    method: 'POST',
    pathname: '/api/oabc/write/secret-approval',
    body: { localBotId: mixedId, path: 'notes.md', lineNumbers: [1], action: 'approve' },
    cliRunner: mixedRunner,
    runtime: mixedRuntime,
    reauth: 'none',
  });
  assert.equal(mixedApproval.status, 404, JSON.stringify(mixedApproval.body));
  assert.equal(mixedApproval.body.code, 'BOT_NOT_RESOLVED');
});

test('local bot reads select the real CLI by runner provenance and preserve injected runner failures', async () => {
  const { defaultCliRunner } = localRequire('./adapters/orca-cli') as typeof import('./adapters/orca-cli');
  const { createFakeRemoteAccessRunner, isFakeRemoteAccessRunner } = localRequire('./remote-access') as typeof import('./remote-access');
  const fakeRunner = createFakeRemoteAccessRunner();
  assert.equal(isFakeRemoteAccessRunner(fakeRunner), true);
  assert.equal(writeRoutesModule.localBotsCliRunner({ cliRunner: fakeRunner }), defaultCliRunner,
    'only the built-in fake remote-access runner maps to the real local CLI');

  const fakeMarkerText = 'spawn orca ENOENT (remote access disabled outside the live installation)';
  const injected: CliRunner = async () => { throw new Error(fakeMarkerText); };
  assert.equal(isFakeRemoteAccessRunner(injected), false);
  const selected = writeRoutesModule.localBotsCliRunner({ cliRunner: injected });
  assert.equal(selected, injected, 'an injected runner is preserved even when its error quotes the fake marker');
  await assert.rejects(() => selected('orca', ['bot', 'list'], {}), (error: Error) => error.message === fakeMarkerText);

  const fixture = await createFixture('oabc-bots-injected-');
  const quotingRunner: CliRunner = async () => {
    throw new Error(`injected runner failed: ${fakeMarkerText}`);
  };
  const failed = await invoke(handleOabcBotsList, fixture, {
    cliRunner: quotingRunner,
    runtime: makeRuntime(fixture, { flags: createFeatureFlags({ schedulerBackup: true }) }),
  });
  assert.equal(failed.status, 502, JSON.stringify(failed.body));
  assert.deepEqual(failed.body, { ok: false, code: 'BOT_LIST_FAILED', error: 'local bot list could not be read' });
});

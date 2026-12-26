import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CliRunner } from './adapters/orca-cli';
import { Store } from './store';
import { startServerV2 } from './server-v2';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';
import { validateBackupFolder, type BackupProtectedRoots } from './oabc-backup-folder';
import {
  BACKUP_MANIFEST_FILE, BACKUP_MANIFEST_HASH_FILE, BACKUP_PAYLOAD_DIR,
  canonicalManifestJson, createBotBackupPack, createBotTouchedPack, createSecretApproval,
  manifestSha256, scanSecretPathLabel, scanSecretText, serializeSecretApprovalStore, sha256Hex,
  type BackupRootCapability,
} from './oabc-backup';
import { createOabcFreshCheckpoint } from './oabc-bot-recovery';
import { acquireProcessLock } from './oabc-locks';
import { seedRulesStore } from './oabc-rules-store';
import {
  OABC_SWAP_HELPER_PIN_ENV,
  OABC_WRITE_DONE_TEXT, OABC_WRITE_FOLDER_REQUIRED_TEXT, OABC_WRITE_HELPER_UNAVAILABLE_TEXT, OABC_WRITE_INTERRUPTED_TEXT,
  readOabcMarker, runOabcSwapHelper, writeOabcMarker, type OabcSwapHelperRunner,
} from './oabc-bot-write';
import { OABC_BUSY_TEXT, withOabcJobLock } from './oabc-write';
import {
  createFeatureFlags, defaultFeatureFlags, getOabcFeatureFlags, isOabcSecretApprovalEnabled,
  isOabcWriteKindEnabled, setOabcFeatureFlags,
} from './oabc-feature-flags';
import {
  handleOabcRecoverConfirm, handleOabcRecoverPreview, handleOabcWriteConfirm, handleOabcWriteInterrupted,
  handleOabcWriteKeep, handleOabcWritePreview, handleOabcWriteSecretApproval,
  mintOabcOwnerReauthGrant, OABC_OWNER_REAUTH_TTL_MS, runOabcRoute, type OabcOwnerReauthOperation, type OabcWriteRuntime,
} from './oabc-write-routes';
import { createDefaultOperationRegistry } from './oabc-operations';
import {
  API_ROUTES, UnsupportedMediaTypeError, isJsonContentType, readJsonBody, sendJson, type ApiRouteContext,
} from './routes';

const TEST_PASSWORD = 'Route-Test-Password-8841';
const BOT_ID = 'bot_fixture';

const realRunner: OabcSwapHelperRunner = async (root, request) => {
  const absolute = (relative: string): string => path.join(root, ...relative.split('/'));
  if (request.op === 'swap') {
    const target = absolute(request.target);
    const stage = absolute(request.stage);
    const kept = absolute(request.kept);
    if (!existsSync(target) || !existsSync(stage) || existsSync(kept)) return { kind: 'called', raw: 0, last_error: 2 };
    renameSync(target, kept);
    renameSync(stage, target);
    return { kind: 'called', raw: 1, last_error: null };
  }
  const source = absolute(request.source);
  const destination = absolute(request.destination);
  if (existsSync(destination)) return { kind: 'called', raw: 0, last_error: 80 };
  if (!existsSync(source)) return { kind: 'called', raw: 0, last_error: 2 };
  renameSync(source, destination);
  return { kind: 'called', raw: 1, last_error: null };
};

let routeRustcAvailable: boolean | undefined;
function hasRouteRustc(): boolean {
  if (routeRustcAvailable !== undefined) return routeRustcAvailable;
  const probe = spawnSync('rustc', ['--version'], { stdio: 'ignore' });
  routeRustcAvailable = !probe.error && probe.status === 0;
  return routeRustcAvailable;
}

async function compileProtocolHelper(base: string): Promise<string> {
  if (process.platform !== 'win32') throw new Error('protocol helper fixture requires Windows rustc');
  const source = path.join(base, 'swap-helper.rs');
  const exe = path.join(base, 'orca-console.exe');
  writeFileSync(source, [
    'use std::fs;',
    'use std::io::{self, Read, Write};',
    'use std::path::PathBuf;',
    'fn abs(root: &str, rel: &str) -> PathBuf { let mut p = PathBuf::from(root); for part in rel.split(\'/\') { p.push(part); } p }',
    'fn field(input: &str, name: &str) -> Option<String> { let needle = format!("\\"{}\\":\\"", name); let start = input.find(&needle)? + needle.len(); let end = input[start..].find(\'"\')? + start; Some(input[start..end].to_string()) }',
    'fn log(line: &str) { if let Ok(path) = std::env::var("OABC_TEST_HELPER_LOG") { if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) { let _ = writeln!(f, "{}", line); } } }',
    'fn reply(text: &str) { let _ = io::stdout().write_all(text.as_bytes()); let _ = io::stdout().write_all(b"\\n"); }',
    'fn main() {',
    '    let args: Vec<String> = std::env::args().collect();',
    '    let root = if args.len() == 3 && args[1] == "--oabc-file-swap" { args[2].clone() } else { String::new() };',
    '    let mut input = String::new();',
    '    let _ = io::stdin().read_to_string(&mut input);',
    '    if input.contains("__oabc_probe__") { log("probe"); reply("{\\"kind\\":\\"rejected\\",\\"reason\\":\\"invalid-json\\"}"); std::process::exit(1); }',
    '    if input.contains("\\"op\\":\\"swap\\"") {',
    '        log("op");',
    '        if let (Some(t), Some(s), Some(k)) = (field(&input, "target"), field(&input, "stage"), field(&input, "kept")) {',
    '            let (t, s, k) = (abs(&root, &t), abs(&root, &s), abs(&root, &k));',
    '            if t.exists() && s.exists() && !k.exists() && fs::rename(&t, &k).is_ok() && fs::rename(&s, &t).is_ok() {',
    '                reply("{\\"kind\\":\\"called\\",\\"raw\\":1,\\"last_error\\":null}"); return;',
    '            }',
    '        }',
    '        reply("{\\"kind\\":\\"called\\",\\"raw\\":0,\\"last_error\\":2}"); return;',
    '    }',
    '    if input.contains("\\"op\\":\\"move\\"") {',
    '        log("op");',
    '        if let (Some(s), Some(d)) = (field(&input, "source"), field(&input, "destination")) {',
    '            let (s, d) = (abs(&root, &s), abs(&root, &d));',
    '            if !d.exists() && s.exists() && fs::rename(&s, &d).is_ok() {',
    '                reply("{\\"kind\\":\\"called\\",\\"raw\\":1,\\"last_error\\":null}"); return;',
    '            }',
    '        }',
    '        reply("{\\"kind\\":\\"called\\",\\"raw\\":0,\\"last_error\\":2}"); return;',
    '    }',
    '    reply("{\\"kind\\":\\"rejected\\",\\"reason\\":\\"invalid-json\\"}");',
    '    std::process::exit(1);',
    '}',
  ].join('\n'));
  execFileSync('rustc', ['-O', '-C', 'panic=abort', '-C', 'strip=symbols', '-o', exe, source], {
    stdio: 'ignore', timeout: 60_000,
  });
  return exe;
}

const cliRunner: CliRunner = async () => ({
  stdout: JSON.stringify({ bots: [{ id: BOT_ID, name: 'FixtureBot', agent: 'opencode', paused: false }] }),
  stderr: '',
});

interface Fixture {
  base: string;
  dataDir: string;
  botsRoot: string;
  home: string;
  backupDir: string;
  store: Store;
  capability: BackupRootCapability;
  protectedRoots: BackupProtectedRoots;
  cliRunner: CliRunner;
  previousHome?: string;
  previousUserProfile?: string;
}

async function createFixture(prefix: string, requirePasswordOnPc = false): Promise<Fixture> {
  const base = await createSuiteTempDir(prefix);
  const botsRoot = path.join(base, '.orca', 'bots');
  const home = path.join(botsRoot, 'FixtureBot');
  const backupDir = path.join(base, 'storage', 'backup');
  const dataDir = path.join(base, 'data');
  for (const dir of [botsRoot, home, backupDir, dataDir]) mkdirSync(dir, { recursive: true });
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  const store = new Store(dataDir);
  await store.init();
  await store.setupPasswordAtomic(TEST_PASSWORD, { requirePasswordOnPc });
  const settingsPath = path.join(dataDir, 'settings.json');
  const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
  raw.backup = { folder: backupDir };
  writeFileSync(settingsPath, JSON.stringify(raw));
  const appRoot = path.resolve(__dirname, '..');
  const protectedRoots: BackupProtectedRoots = {
    botHomes: [botsRoot, home], install: [appRoot], sharedOrSynced: [], checkout: [appRoot],
  };
  const validated = await validateBackupFolder({ folder: backupDir, protectedRoots, sameDiskProbe: () => false });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  if (!validated.ok) throw new Error('fixture backup folder invalid');
  return {
    base, dataDir, botsRoot, home, backupDir, store, capability: validated.capability, protectedRoots,
    cliRunner, previousHome, previousUserProfile,
  };
}

async function disposeFixture(fixture: Fixture): Promise<void> {
  if (fixture.previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = fixture.previousHome;
  if (fixture.previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = fixture.previousUserProfile;
  await cleanupSuiteTempDir(fixture.base);
}

function botFile(fixture: Fixture, relative = 'notes.md'): string {
  return path.join(fixture.home, ...relative.split('/'));
}

async function addPack(
  fixture: Fixture,
  backupId: string,
  files: Record<string, string>,
  category: 'daily-bots' | 'pre-change' = 'pre-change',
  botId = BOT_ID,
  botName = 'FixtureBot',
): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = botFile(fixture, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  const created = await createBotTouchedPack({
    capability: fixture.capability, homeRoot: fixture.home, botId, botName,
    category, reason: 'route test pack', backupId, createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    approvals: [], files: Object.keys(files), missingOptional: [],
  });
  assert.equal(created.ok, true, JSON.stringify(created));
}

function rewritePackManifest(packDirectory: string, mutate: (manifest: any) => void): string {
  const manifestPath = path.join(packDirectory, BACKUP_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as any;
  if (!Array.isArray(manifest.omissions)) manifest.omissions = [];
  mutate(manifest);
  const canonical = canonicalManifestJson(manifest);
  const sha = manifestSha256(manifest);
  writeFileSync(manifestPath, canonical);
  writeFileSync(path.join(packDirectory, BACKUP_MANIFEST_HASH_FILE), `${sha}\n`);
  return sha;
}

async function holdBackupSnapshotLock(fixture: Fixture) {
  const root = path.join(fixture.backupDir, '.staging', 'locks');
  mkdirSync(root, { recursive: true });
  const locked = await acquireProcessLock({
    root, name: 'backup-snapshot', kind: 'process', label: 'snapshot', timeoutMs: 0,
  });
  assert.equal(locked.ok, true, JSON.stringify(locked));
  if (!locked.ok) throw new Error('backup snapshot lock unavailable');
  return locked.lease;
}

function makeRuntime(
  fixture: Fixture,
  options: {
    flags?: ReturnType<typeof createFeatureFlags>; runner?: OabcSwapHelperRunner;
    verifyOwnerReauth?: OabcWriteRuntime['verifyOwnerReauth']; protectedRoots?: BackupProtectedRoots | null;
  } = {},
): OabcWriteRuntime {
  const protectedRoots = options.protectedRoots === undefined ? fixture.protectedRoots : options.protectedRoots;
  const runtime: OabcWriteRuntime = {
    flags: options.flags ?? createFeatureFlags({ backupRestore: true, rulesApply: true, backupRun: true }),
    approvedBotsRoot: fixture.botsRoot,
    sameDiskProbe: () => false,
    ...(protectedRoots ? { protectedRoots } : {}),
    runner: options.runner ?? realRunner,
    verifyOwnerReauth: options.verifyOwnerReauth ?? (async (ctx, body) => {
      if (!body || body.currentPassword !== TEST_PASSWORD) {
        sendJson(ctx.res, 403, { ok: false, code: 'OWNER_PASSWORD_REQUIRED', error: 'owner password required' });
        return null;
      }
      const settings = await fixture.store.getSettings();
      return { passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt! };
    }),
    sendJson, readJsonBody, isJsonContentType, unsupportedMediaType: () => new UnsupportedMediaTypeError(),
  };
  return runtime;
}

interface CapturedResponse {
  status: number;
  body: any;
}

async function invoke(
  handler: (ctx: ApiRouteContext, runtime: OabcWriteRuntime) => Promise<void>,
  fixture: Fixture,
  payload: unknown,
  options: {
    runtime?: OabcWriteRuntime; loopbackDirect?: boolean; rawBody?: string; contentType?: string | null;
    proof?: 'auto' | 'none';
    auth?: ApiRouteContext['auth'];
    grant?: string;
    now?: () => number;
  } = {},
): Promise<CapturedResponse> {
  const isPreview = handler === handleOabcWritePreview;
  const isInterrupted = handler === handleOabcWriteInterrupted;
  let effectivePayload = payload;
  if (isPreview && options.proof !== 'none' && options.grant === undefined
    && payload && typeof payload === 'object' && !Array.isArray(payload)
    && (payload as Record<string, unknown>).currentPassword === undefined) {
    effectivePayload = { ...(payload as Record<string, unknown>), currentPassword: TEST_PASSWORD };
  }
  const text = options.rawBody ?? (effectivePayload === undefined ? '' : JSON.stringify(effectivePayload));
  const req = Readable.from(text ? [Buffer.from(text)] : []) as unknown as IncomingMessage;
  (req as any).headers = {};
  if (options.contentType !== null && (options.contentType !== undefined || text.length > 0)) {
    (req as any).headers['content-type'] = options.contentType ?? 'application/json';
  }
  (req as any).headers['content-length'] = String(Buffer.byteLength(text));
  let status = 0;
  let body: any = null;
  let headersSent = false;
  const res = {
    get headersSent(): boolean {
      return headersSent;
    },
    set headersSent(value: boolean) {
      headersSent = value;
    },
    writeHead(code: number): unknown {
      status = code;
      headersSent = true;
      return res;
    },
    end(chunk?: string | Buffer): unknown {
      if (chunk !== undefined && String(chunk).length > 0) body = JSON.parse(String(chunk));
      headersSent = true;
      return res;
    },
  } as unknown as ServerResponse;
  const auth = options.auth ?? {
    authenticated: true, token: 'test-session-token', method: 'password' as const, deviceId: null,
  };
  const now = options.now ?? (() => Date.now());
  const ctx = {
    req, res, store: fixture.store, loopbackDirect: options.loopbackDirect ?? true,
    isRemote: false, auth, cliRunner: fixture.cliRunner, now,
  } as unknown as ApiRouteContext;
  if (options.grant !== undefined) {
    (req as any).headers['x-oabc-reauth'] = options.grant;
  } else if (isInterrupted && options.proof !== 'none' && (options.loopbackDirect ?? true)) {
    const settings = await fixture.store.getOwnerCredentialProof();
    const operation: OabcOwnerReauthOperation = 'oabc-write-interrupted';
    const minted = mintOabcOwnerReauthGrant(ctx, operation, {
      passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
    });
    assert.ok(minted, 'test owner reauth grant must be issued');
    (req as any).headers['x-oabc-reauth'] = minted.grant;
  }
  await handler(ctx, options.runtime ?? makeRuntime(fixture));
  return { status, body };
}

async function startHttp(fixture: Fixture) {
  const started = await startServerV2(fixture.store, {
    port: 0, publicDir: path.resolve('public'), cliRunner: fixture.cliRunner,
    oabcBackupSameDiskProbe: () => false,
  });
  const baseUrl = `http://${started.host}:${started.port}`;
  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: TEST_PASSWORD }),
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

function postJson(
  baseUrl: string, cookie: string, pathname: string, payload: unknown, extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, ...extraHeaders },
    body: JSON.stringify(payload),
  });
}

function rawRequest(
  port: number, pathname: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method: options.method ?? 'GET', headers: options.headers ?? {},
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed: unknown = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch {
          parsed = data;
        }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function dirFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const output: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) output.push(...dirFiles(full).map((item) => `${entry.name}/${item}`));
    else output.push(entry.name);
  }
  return output.sort();
}

test('write route table registers all seven loopbackOnly auth routes and flags default OFF', () => {
  const expected: Array<[string, string, string]> = [
    ['oabc-write-preview', 'POST', '/api/oabc/write/preview'],
    ['oabc-write-confirm', 'POST', '/api/oabc/write/confirm'],
    ['oabc-write-interrupted', 'GET', '/api/oabc/write/interrupted'],
    ['oabc-recover-preview', 'POST', '/api/oabc/write/recover/preview'],
    ['oabc-recover-confirm', 'POST', '/api/oabc/write/recover/confirm'],
    ['oabc-write-keep', 'POST', '/api/oabc/write/keep'],
    ['oabc-write-secret-approval', 'POST', '/api/oabc/write/secret-approval'],
  ];
  for (const [id, method, pathname] of expected) {
    const route = API_ROUTES.find((entry) => entry.id === id);
    assert.ok(route, id);
    assert.equal(route.method, method, id);
    assert.equal(route.access, 'auth', id);
    assert.equal(route.loopbackOnly, true, id);
    assert.equal(route.pattern.test(pathname), true, id);
  }
  assert.deepEqual(defaultFeatureFlags().enabledWriteFlags(), []);
  try {
    setOabcFeatureFlags({});
    assert.deepEqual(getOabcFeatureFlags().enabledWriteFlags(), []);
    const rulesOnly = createFeatureFlags({ rulesApply: true });
    const restoreOnly = createFeatureFlags({ backupRestore: true });
    const runOnly = createFeatureFlags({ backupRun: true });
    assert.equal(isOabcWriteKindEnabled('rules', rulesOnly), true);
    assert.equal(isOabcWriteKindEnabled('restore', rulesOnly), false);
    assert.equal(isOabcWriteKindEnabled('restore', restoreOnly), true);
    assert.equal(isOabcWriteKindEnabled('unknown', rulesOnly), false);
    assert.equal(isOabcSecretApprovalEnabled(rulesOnly), true);
    assert.equal(isOabcSecretApprovalEnabled(restoreOnly), true);
    assert.equal(isOabcSecretApprovalEnabled(runOnly), true);
    assert.equal(isOabcSecretApprovalEnabled(createFeatureFlags({})), false);
  } finally {
    setOabcFeatureFlags({});
  }
});

test('HTTP Gates 0-3: Host, Origin, auth, proxy refusal, wrong Content-Type and over-cap body', async () => {
  const fixture = await createFixture('oabc-write-routes-gates-', true);
  const server = await startHttp(fixture);
  try {
    const badHost = await rawRequest(server.port, '/api/oabc/write/interrupted', {
      headers: { host: 'evil.example', cookie: server.cookie },
    });
    assert.equal(badHost.status, 403);
    assert.equal(badHost.body.code, 'INVALID_HOST');

    const crossOrigin = await fetch(`${server.baseUrl}/api/oabc/write/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: server.cookie, origin: 'http://evil.example' },
      body: JSON.stringify({ kind: 'restore', localBotId: BOT_ID }),
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal((await crossOrigin.json() as any).code, 'CROSS_ORIGIN_FORBIDDEN');

    const unauthenticated = await fetch(`${server.baseUrl}/api/oabc/write/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'restore', localBotId: BOT_ID }),
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal((await unauthenticated.json() as any).code, 'AUTH_REQUIRED');

    const proxy = await rawRequest(server.port, '/api/oabc/write/interrupted', {
      headers: { host: `127.0.0.1:${server.port}`, cookie: server.cookie, 'x-forwarded-for': '127.0.0.1' },
    });
    assert.equal(proxy.status, 403);
    assert.equal(proxy.body.code, 'PROXY_FORBIDDEN');

    const wrongType = await fetch(`${server.baseUrl}/api/oabc/write/preview`, {
      method: 'POST', headers: { 'content-type': 'text/plain', cookie: server.cookie },
      body: JSON.stringify({ kind: 'restore', localBotId: BOT_ID }),
    });
    assert.equal(wrongType.status, 415);
    assert.equal((await wrongType.json() as any).code, 'UNSUPPORTED_MEDIA_TYPE');

    const overCap = await fetch(`${server.baseUrl}/api/oabc/write/preview`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: server.cookie },
      body: JSON.stringify({ kind: 'restore', localBotId: BOT_ID, padding: 'x'.repeat(17 * 1024) }),
    });
    assert.equal(overCap.status, 413);
    assert.equal((await overCap.json() as any).code, 'PAYLOAD_TOO_LARGE');
  } finally {
    setOabcFeatureFlags({});
    await server.close();
    await disposeFixture(fixture);
  }
});

test('features default OFF reject every route without touching data', async () => {
  const fixture = await createFixture('oabc-write-routes-off-');
  writeFileSync(botFile(fixture), 'unchanged');
  const server = await startHttp(fixture);
  setOabcFeatureFlags({});
  try {
    const posts = [
      '/api/oabc/write/preview', '/api/oabc/write/confirm', '/api/oabc/write/recover/preview',
      '/api/oabc/write/recover/confirm', '/api/oabc/write/keep', '/api/oabc/write/secret-approval',
    ];
    for (const pathname of posts) {
      const response = await postJson(server.baseUrl, server.cookie, pathname, {});
      assert.equal(response.status, 403, pathname);
      assert.equal((await response.json() as any).code, 'FEATURE_DISABLED', pathname);
    }
    const interrupted = await fetch(`${server.baseUrl}/api/oabc/write/interrupted`, { headers: { cookie: server.cookie } });
    assert.equal(interrupted.status, 403);
    assert.equal((await interrupted.json() as any).code, 'FEATURE_DISABLED');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'unchanged');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);
    assert.deepEqual(dirFiles(fixture.backupDir), []);
  } finally {
    setOabcFeatureFlags({});
    await server.close();
    await disposeFixture(fixture);
  }
});

test('PC-only handlers reject non-loopback direct calls without touching data', async () => {
  const fixture = await createFixture('oabc-write-routes-pc-');
  try {
    writeFileSync(botFile(fixture), 'pc-only');
    const cases: Array<[typeof handleOabcWritePreview, unknown]> = [
      [handleOabcWritePreview, { kind: 'restore', localBotId: BOT_ID }],
      [handleOabcWriteConfirm, { binding: { kind: 'restore', localBotId: BOT_ID }, selection: [] }],
      [handleOabcRecoverPreview, { localBotId: BOT_ID, mode: 'restore-named' }],
      [handleOabcRecoverConfirm, { binding: { mode: 'restore-named', localBotId: BOT_ID }, selection: {} }],
      [handleOabcWriteKeep, { localBotId: BOT_ID }],
      [handleOabcWriteSecretApproval, { localBotId: BOT_ID }],
      [handleOabcWriteInterrupted, undefined],
    ];
    for (const [handler, payload] of cases) {
      const result = await invoke(handler as any, fixture, payload, { loopbackDirect: false });
      assert.equal(result.status, 403);
      assert.equal(result.body.code, 'PC_ONLY_ACTION');
    }
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'pc-only');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('Gate 3 owner password is required for confirm, recover, keep and approval even with PC password bypass', async () => {
  const fixture = await createFixture('oabc-write-routes-gate3-');
  const server = await startHttp(fixture);
  setOabcFeatureFlags({ backupRestore: true, rulesApply: true, backupRun: true });
  try {
    const localSettings = JSON.parse(readFileSync(path.join(fixture.dataDir, 'settings.json'), 'utf8')) as any;
    assert.equal(localSettings.auth.requirePasswordOnPc, false);
    const cases: Array<[string, unknown]> = [
      ['/api/oabc/write/confirm', {
        binding: { kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-none-1' }, destinations: [] },
        selection: ['notes.md'],
      }],
      ['/api/oabc/write/recover/preview', { localBotId: BOT_ID, mode: 'restore-named' }],
      ['/api/oabc/write/recover/confirm', {
        binding: { mode: 'restore-named', localBotId: BOT_ID }, selection: { restorePaths: ['notes.md'] },
      }],
      ['/api/oabc/write/keep', { localBotId: BOT_ID }],
      ['/api/oabc/write/secret-approval', {
        localBotId: BOT_ID, path: 'notes.md', lineNumbers: [1], action: 'approve',
      }],
    ];
    for (const [pathname, payload] of cases) {
      const response = await postJson(server.baseUrl, server.cookie, pathname, payload);
      assert.equal(response.status, 403, pathname);
      assert.equal((await response.json() as any).code, 'OWNER_PASSWORD_REQUIRED', pathname);
    }
    const wrong = await postJson(server.baseUrl, server.cookie, '/api/oabc/write/keep', {
      localBotId: BOT_ID, currentPassword: 'wrong-password',
    });
    assert.equal(wrong.status, 403);
    assert.equal((await wrong.json() as any).code, 'OWNER_REAUTH_INVALID');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    assert.deepEqual(dirFiles(fixture.backupDir), []);
  } finally {
    setOabcFeatureFlags({});
    await server.close();
    await disposeFixture(fixture);
  }
});

test('HTTP response is sent only after the B2 job lock and settings guard are released', async () => {
  const fixture = await createFixture('oabc-write-routes-release-');
  try {
    await addPack(fixture, 'pack-release1', { 'notes.md': 'released copy' });
    writeFileSync(botFile(fixture), 'before release');
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-release1' },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const sent: { status: number; settingsLock: boolean }[] = [];
    let lockCheck: Promise<{ ok: boolean }> | null = null;
    const base = makeRuntime(fixture);
    const runtime: OabcWriteRuntime = {
      ...base,
      sendJson: (res, status, body) => {
        sent.push({ status, settingsLock: existsSync(path.join(fixture.dataDir, 'settings.lock')) });
        lockCheck = withOabcJobLock(fixture.dataDir, async () => true).then((result) => ({ ok: result.ok }));
        sendJson(res, status, body);
      },
    };
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].settingsLock, false);
    assert.equal((await lockCheck!).ok, true);
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'released copy');
  } finally {
    await disposeFixture(fixture);
  }
});

test('stale credential recheck under the settings guard rejects the write and keeps the marker', async () => {
  const fixture = await createFixture('oabc-write-routes-stale-');
  try {
    const written = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-stale1', manifestSha256: 'a'.repeat(64),
    });
    assert.equal(written.ok, true);
    const staleRuntime = makeRuntime(fixture, {
      verifyOwnerReauth: async () => ({ passwordHash: 'b'.repeat(128), passwordSalt: 'c'.repeat(32) }),
    });
    const result = await invoke(handleOabcWriteKeep, fixture, {
      localBotId: BOT_ID, currentPassword: TEST_PASSWORD,
    }, { runtime: staleRuntime });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'OWNER_REAUTH_STALE');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
  } finally {
    await disposeFixture(fixture);
  }
});

test('busy returns the exact locked shape for every route and touches nothing', async () => {
  const fixture = await createFixture('oabc-write-routes-busy-');
  writeFileSync(botFile(fixture), 'busy-base');
  const server = await startHttp(fixture);
  setOabcFeatureFlags({ backupRestore: true, rulesApply: true, backupRun: true });
  try {
    const busyShape = { code: 'busy', locations: [], marker: null, text: OABC_BUSY_TEXT };
    const grantResponse = await postJson(server.baseUrl, server.cookie, '/api/oabc/owner-reauth', {
      operation: 'oabc-write-interrupted', currentPassword: TEST_PASSWORD,
    });
    assert.equal(grantResponse.status, 200, await grantResponse.clone().text());
    const interruptedGrant = (await grantResponse.json() as any).grant as string;
    const requests: Array<[string, unknown]> = [
      ['/api/oabc/write/preview', {
        kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'checkpoint-busy1' },
        currentPassword: TEST_PASSWORD,
      }],
      ['/api/oabc/write/confirm', {
        binding: {
          kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'checkpoint-busy1' },
          destinations: [],
        },
        selection: ['notes.md'], currentPassword: TEST_PASSWORD,
      }],
      ['/api/oabc/write/recover/preview', { localBotId: BOT_ID, mode: 'restore-named', currentPassword: TEST_PASSWORD }],
      ['/api/oabc/write/recover/confirm', {
        binding: { mode: 'restore-named', localBotId: BOT_ID },
        selection: { restorePaths: ['notes.md'] }, currentPassword: TEST_PASSWORD,
      }],
      ['/api/oabc/write/keep', { localBotId: BOT_ID, currentPassword: TEST_PASSWORD }],
      ['/api/oabc/write/secret-approval', {
        localBotId: BOT_ID, path: 'notes.md', lineNumbers: [1], action: 'approve', currentPassword: TEST_PASSWORD,
      }],
    ];
    const locked = await withOabcJobLock(fixture.dataDir, async () => {
      for (const [pathname, payload] of requests) {
        const response = await postJson(server.baseUrl, server.cookie, pathname, payload);
        assert.equal(response.status, 409, pathname);
        assert.deepEqual(await response.json(), busyShape, pathname);
      }
      const interrupted = await fetch(`${server.baseUrl}/api/oabc/write/interrupted`, {
        headers: { cookie: server.cookie, 'x-oabc-reauth': interruptedGrant },
      });
      assert.equal(interrupted.status, 409);
      assert.deepEqual(await interrupted.json(), busyShape);
      return true;
    });
    assert.equal(locked.ok, true);
    if (locked.ok) assert.equal(locked.value, true);
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'busy-base');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);
    assert.deepEqual(dirFiles(fixture.backupDir), []);
  } finally {
    setOabcFeatureFlags({});
    await server.close();
    await disposeFixture(fixture);
  }
});

test('protected roots fail closed when unconfigured and keep configured shared roots', async () => {
  const fixture = await createFixture('oabc-write-routes-roots-');
  try {
    await addPack(fixture, 'pack-roots1', { 'notes.md': 'root checked copy' });
    const unconfigured = makeRuntime(fixture, { protectedRoots: null });
    const blockedPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-roots1' },
    }, { runtime: unconfigured });
    assert.equal(blockedPreview.status, 409);
    assert.equal(blockedPreview.body.code, 'folder-required');
    assert.equal(blockedPreview.body.text, OABC_WRITE_FOLDER_REQUIRED_TEXT);
    assert.deepEqual(blockedPreview.body.locations, []);
    assert.equal(blockedPreview.body.marker, null);
    const keptRelative = '.oabc-kept/checkpoint-roots1/f0/0000000000001-11111111-2222-3333-4444-555555555555.part';
    const keptFile = path.join(fixture.home, ...keptRelative.split('/'));
    mkdirSync(path.dirname(keptFile), { recursive: true });
    writeFileSync(keptFile, 'kept unknown bytes');
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-roots1', manifestSha256: 'a'.repeat(64),
    })).ok, true);
    const packsBefore = dirFiles(fixture.backupDir);
    const blockedListing = await invoke(handleOabcWriteInterrupted, fixture, undefined, { runtime: unconfigured });
    assert.equal(blockedListing.status, 200, JSON.stringify(blockedListing.body));
    assert.equal(blockedListing.body.markers.length, 1);
    assert.equal(blockedListing.body.markers[0].checkpointStatus, 'folder-unavailable');
    assert.deepEqual(blockedListing.body.markers[0].kept, [{ relativePath: keptRelative, path: null, status: 'unknown-reference' }]);
    assert.deepEqual(dirFiles(fixture.backupDir), packsBefore);
    const valid = makeRuntime(fixture);
    const validPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-roots1' },
    }, { runtime: valid });
    assert.equal(validPreview.status, 200, JSON.stringify(validPreview.body));

    const shared = path.join(fixture.base, 'shared-sync-root');
    const sharedBackup = path.join(shared, 'backup-inside');
    mkdirSync(sharedBackup, { recursive: true });
    const settingsPath = path.join(fixture.dataDir, 'settings.json');
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, any>;
    raw.backup = { folder: sharedBackup };
    writeFileSync(settingsPath, JSON.stringify(raw));
    const configured = makeRuntime(fixture, {
      protectedRoots: { ...fixture.protectedRoots, sharedOrSynced: [shared] },
    });
    const writeBefore = dirFiles(path.join(fixture.dataDir, 'oabc-write'));
    const sharedPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-roots1' },
    }, { runtime: configured });
    assert.equal(sharedPreview.status, 409);
    assert.equal(sharedPreview.body.code, 'folder-required');
    assert.deepEqual(dirFiles(path.join(fixture.dataDir, 'oabc-write')), writeBefore);
  } finally {
    await disposeFixture(fixture);
  }
});

test('B1b lock contention returns the exact busy shape for ordinary and recovery confirm', async () => {
  const fixture = await createFixture('oabc-write-routes-b1b-');
  try {
    await addPack(fixture, 'pack-b1b-1', { 'notes.md': 'backup copy' });
    writeFileSync(botFile(fixture), 'current copy');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-b1b-1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const busyShape = { code: 'busy', locations: [], marker: null, text: OABC_BUSY_TEXT };
    let lease = await holdBackupSnapshotLock(fixture);
    try {
      const confirm = await invoke(handleOabcWriteConfirm, fixture, {
        binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
      }, { runtime });
      assert.equal(confirm.status, 409);
      assert.deepEqual(confirm.body, busyShape);
    } finally {
      await lease.release();
    }
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'current copy');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');

    const checkpointLock = await withOabcJobLock(fixture.dataDir, async (jobLease) => createOabcFreshCheckpoint({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      backupId: 'checkpoint-b1b1', touchedPaths: ['notes.md'], operationLock: jobLease,
      now: () => Date.UTC(2026, 0, 3),
    }));
    assert.equal(checkpointLock.ok, true, JSON.stringify(checkpointLock));
    if (!checkpointLock.ok) return;
    const created = checkpointLock.value;
    assert.equal(created.ok, true, JSON.stringify(created));
    if (!created.ok) return;
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: created.checkpoint.backupId, manifestSha256: created.checkpoint.manifestSha256,
    })).ok, true);
    writeFileSync(botFile(fixture), 'edited after marker');
    const recoverPreview = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-named', currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(recoverPreview.status, 200, JSON.stringify(recoverPreview.body));
    lease = await holdBackupSnapshotLock(fixture);
    try {
      const recoverConfirm = await invoke(handleOabcRecoverConfirm, fixture, {
        binding: recoverPreview.body.binding, selection: { restorePaths: ['notes.md'], removePaths: [] },
        currentPassword: TEST_PASSWORD,
      }, { runtime });
      assert.equal(recoverConfirm.status, 409);
      assert.deepEqual(recoverConfirm.body, busyShape);
    } finally {
      await lease.release();
    }
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'edited after marker');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
  } finally {
    await disposeFixture(fixture);
  }
});

test('write preview then confirm restores a file, rejects stale preview, and leaves verified checkpoint', async () => {
  const fixture = await createFixture('oabc-write-routes-happy-');
  try {
    await addPack(fixture, 'pack-restore-1', { 'notes.md': 'from pack' });
    writeFileSync(botFile(fixture), 'old current');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-restore-1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.diff[0].path, 'notes.md');
    assert.equal(preview.body.diff[0].status, 'replace');
    assert.equal(preview.body.binding.kind, 'restore');
    assert.equal(typeof preview.body.binding.packDigest, 'string');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);

    writeFileSync(botFile(fixture), 'external edit');
    const stale = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'STALE_PREVIEW');
    assert.equal(stale.body.diff[0].status, 'replace');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'external edit');
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);

    writeFileSync(botFile(fixture), 'old current');
    const freshPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-restore-1' },
    }, { runtime });
    assert.equal(freshPreview.status, 200);
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: freshPreview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(confirm.body.text, OABC_WRITE_DONE_TEXT);
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'from pack');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), true);
    assert.ok(dirFiles(fixture.backupDir).some((entry) => entry.includes('pre-change')));
  } finally {
    await disposeFixture(fixture);
  }
});

test('missing swap helper fails confirm preflight without creating a checkpoint or marker', async () => {
  const fixture = await createFixture('oabc-write-routes-helper-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousPin = process.env[OABC_SWAP_HELPER_PIN_ENV];
  const previousLocal = process.env.OABC_ENABLE_P3_LOCAL;
  try {
    delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    delete process.env.OABC_ENABLE_P3_LOCAL;
    await addPack(fixture, 'pack-restore-helper1', { 'notes.md': 'from pack' });
    writeFileSync(botFile(fixture), 'old current');
    const runtime = makeRuntime(fixture, { runner: runOabcSwapHelper });
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-restore-helper1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    const packsBefore = dirFiles(path.join(fixture.backupDir, 'pre-change'));
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 409, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'SWAP_HELPER_UNAVAILABLE');
    assert.equal(confirm.body.reason, 'helper-missing');
    assert.equal(confirm.body.outcomeCode, 'helper-unavailable');
    assert.equal(confirm.body.text, OABC_WRITE_HELPER_UNAVAILABLE_TEXT);
    assert.equal(confirm.body.ok, false);
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'old current');
    assert.deepEqual(dirFiles(path.join(fixture.backupDir, 'pre-change')), packsBefore);
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);

    const dummy = path.join(fixture.base, 'dummy-swap-helper.exe');
    writeFileSync(dummy, 'MZ');
    process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = dummy;
    const unresponsive = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(unresponsive.status, 409, JSON.stringify(unresponsive.body));
    assert.equal(unresponsive.body.code, 'SWAP_HELPER_UNAVAILABLE');
    assert.equal(unresponsive.body.reason, 'helper-unverified');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'old current');
    assert.deepEqual(dirFiles(path.join(fixture.backupDir, 'pre-change')), packsBefore);
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousPin === undefined) delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_ENV] = previousPin;
    if (previousLocal === undefined) delete process.env.OABC_ENABLE_P3_LOCAL;
    else process.env.OABC_ENABLE_P3_LOCAL = previousLocal;
    await disposeFixture(fixture);
  }
});

test('confirm-write invokes the helper protocol probe exactly once and succeeds', async (t) => {
  if (process.platform !== 'win32') return t.skip('swap helper fixture requires Windows rustc');
  if (!hasRouteRustc()) return t.skip('rustc not available');
  const helperBase = await createSuiteTempDir('oabc-route-probe-helper-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousPin = process.env[OABC_SWAP_HELPER_PIN_ENV];
  const previousLog = process.env.OABC_TEST_HELPER_LOG;
  let fixture: Fixture | null = null;
  try {
    const helper = await compileProtocolHelper(helperBase);
    const logPath = path.join(helperBase, 'helper.log');
    process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = helper;
    process.env[OABC_SWAP_HELPER_PIN_ENV] = sha256Hex(readFileSync(helper));
    process.env.OABC_TEST_HELPER_LOG = logPath;
    fixture = await createFixture('oabc-write-routes-probe-once-');
    await addPack(fixture, 'pack-probe-once1', { 'notes.md': 'from pack' });
    writeFileSync(botFile(fixture), 'old current');
    const runtime = makeRuntime(fixture, { runner: runOabcSwapHelper });
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-probe-once1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'from pack');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.filter((line) => line === 'probe').length, 1, JSON.stringify(lines));
    assert.equal(lines.filter((line) => line === 'op').length, 1, JSON.stringify(lines));
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousPin === undefined) delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_ENV] = previousPin;
    if (previousLog === undefined) delete process.env.OABC_TEST_HELPER_LOG;
    else process.env.OABC_TEST_HELPER_LOG = previousLog;
    if (fixture) await disposeFixture(fixture);
    await cleanupSuiteTempDir(helperBase);
  }
});

test('route task exceptions return sanitized INTERNAL_ERROR instead of LOCK_FAILED', async () => {
  const fixture = await createFixture('oabc-write-routes-taskerr-');
  try {
    const runtime = makeRuntime(fixture);
    for (const lock of [false, true]) {
      let status = 0;
      let body: any = null;
      const req = Readable.from([]) as unknown as IncomingMessage;
      (req as any).headers = {};
      const res: any = {
        headersSent: false,
        writeHead(code: number): unknown {
          status = code;
          this.headersSent = true;
          return this;
        },
        end(chunk?: string): unknown {
          if (chunk !== undefined && String(chunk).length > 0) body = JSON.parse(String(chunk));
          this.headersSent = true;
          return this;
        },
      };
      const ctx = {
        req, res, store: fixture.store, loopbackDirect: true, isRemote: false,
        auth: { authenticated: true, token: 'test-session-token', method: 'password' as const, deviceId: null },
        cliRunner: fixture.cliRunner, now: () => Date.now(),
      } as unknown as ApiRouteContext;
      const spec = {
        disabled: 'task error test route',
        flag: () => true,
        ...(lock ? {} : { lock: false }),
      };
      await runOabcRoute(ctx, runtime, spec, async () => {
        throw new Error('route task failure should stay sanitized');
      });
      assert.equal(status, 500, JSON.stringify({ lock, body }));
      assert.equal(body.code, 'INTERNAL_ERROR', JSON.stringify({ lock, body }));
      assert.equal(body.error, 'request failed');
      assert.notEqual(body.code, 'LOCK_FAILED');
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test('server ownership status distinguishes live contention from malformed lock JSON', async () => {
  const base = await createSuiteTempDir('oabc-server-lock-status-');
  try {
    const dataDir = path.join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    const owner = new Store(dataDir);
    const first = await owner.acquireServerOwnershipStatus();
    assert.equal(first.ok, true, JSON.stringify(first));
    if (!first.ok) throw new Error('server ownership status failed');
    try {
      const contender = await new Store(dataDir).acquireServerOwnershipStatus();
      assert.equal(contender.ok, false);
      if (!contender.ok) assert.equal(contender.reason, 'already-running');
    } finally {
      await first.release();
    }
    const corruptDir = path.join(base, 'corrupt');
    mkdirSync(corruptDir, { recursive: true });
    const corruptPath = path.join(corruptDir, 'server.lock');
    writeFileSync(corruptPath, '{bad json', 'utf8');
    const corrupt = await new Store(corruptDir).acquireServerOwnershipStatus();
    assert.equal(corrupt.ok, false);
    if (!corrupt.ok) assert.equal(corrupt.reason, 'lock-corrupt');
    assert.equal(readFileSync(corruptPath, 'utf8'), '{bad json');
    assert.equal(await new Store(corruptDir).acquireServerOwnership(), null);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('scoped restore binds the scope and confirm rebuilds the same selected plan', async () => {
  const fixture = await createFixture('oabc-write-routes-scope-');
  try {
    await addPack(fixture, 'pack-scope1', { 'a.md': 'new a', 'b.md': 'new b' });
    writeFileSync(botFile(fixture, 'a.md'), 'old a');
    writeFileSync(botFile(fixture, 'b.md'), 'old b');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-scope1' },
      scope: ['a.md'],
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.binding.scope, ['a.md']);
    assert.deepEqual(preview.body.diff.map((entry: any) => entry.path), ['a.md']);
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['a.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture, 'a.md'), 'utf8'), 'new a');
    assert.equal(readFileSync(botFile(fixture, 'b.md'), 'utf8'), 'old b');
  } finally {
    await disposeFixture(fixture);
  }
});

test('ordinary confirm rejects a fresh checkpoint whose pre-image differs from the confirmed destination', async () => {
  const fixture = await createFixture('oabc-write-routes-preimage-');
  try {
    await addPack(fixture, 'pack-premage1', { 'notes.md': 'from pack' });
    writeFileSync(botFile(fixture), 'confirmed pre-image');
    const previewRuntime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-premage1' },
    }, { runtime: previewRuntime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const driftingRuntime: OabcWriteRuntime = {
      ...makeRuntime(fixture),
      createCheckpoint: async (options) => {
        writeFileSync(botFile(fixture), 'drifted during capture');
        const created = await createOabcFreshCheckpoint(options);
        writeFileSync(botFile(fixture), 'confirmed pre-image');
        return created;
      },
    };
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime: driftingRuntime });
    assert.equal(confirm.status, 409);
    assert.equal(confirm.body.code, 'conflict');
    assert.equal(confirm.body.reason, 'fresh-manifest-mismatch');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'confirmed pre-image');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('ordinary restore uses the verified planner and requires a confirmed replacement bot preview', async () => {
  const fixture = await createFixture('oabc-write-routes-cross-');
  try {
    await addPack(fixture, 'pack-cross1', { 'notes.md': 'cross bot copy' }, 'pre-change', 'bot_removed1', 'RemovedBot');
    writeFileSync(botFile(fixture), 'local original');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-cross1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.binding.botBinding.mode, 'replacement-bot');
    assert.equal(preview.body.binding.botBinding.sourceBotId, 'bot_removed1');
    assert.equal(preview.body.binding.botBinding.sourceBotName, 'RemovedBot');
    assert.equal(preview.body.binding.botBinding.destinationBotId, BOT_ID);
    assert.equal(preview.body.binding.botBinding.destinationBotName, 'FixtureBot');
    assert.equal(preview.body.binding.botBinding.previewsBothNames, true);
    assert.equal(preview.body.binding.botPreview.packBotId, 'bot_removed1');
    assert.equal(preview.body.binding.botPreview.packBotName, 'RemovedBot');
    assert.equal(preview.body.binding.botPreview.localBotId, BOT_ID);
    assert.equal(preview.body.binding.botPreview.localBotName, 'FixtureBot');
    assert.deepEqual(preview.body.binding.mappings, [{ from: 'notes.md', to: 'notes.md' }]);
    const tampered = { ...preview.body.binding, botPreview: null };
    const denied = await invoke(handleOabcWriteConfirm, fixture, {
      binding: tampered, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(denied.status, 409);
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'local original');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'cross bot copy');
  } finally {
    await disposeFixture(fixture);
  }
});

test('recover-other preview exposes and executes the confirmed replacement binding and mapping', async () => {
  const fixture = await createFixture('oabc-write-routes-recover-cross-');
  try {
    writeFileSync(botFile(fixture, 'SOUL.md'), 'v1');
    await addPack(fixture, 'pack-other-cross1', { 'notes.md': 'cross alternate' },
      'daily-bots', 'bot_removed1', 'RemovedBot');
    const checkpointLock = await withOabcJobLock(fixture.dataDir, async (jobLease) => createOabcFreshCheckpoint({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      backupId: 'checkpoint-cross1', touchedPaths: ['SOUL.md'], operationLock: jobLease,
      now: () => Date.UTC(2026, 0, 4),
    }));
    assert.equal(checkpointLock.ok, true, JSON.stringify(checkpointLock));
    if (!checkpointLock.ok || !checkpointLock.value.ok) return;
    const checkpoint = checkpointLock.value.checkpoint;
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: checkpoint.backupId, manifestSha256: checkpoint.manifestSha256,
    })).ok, true);
    writeFileSync(botFile(fixture, 'notes.md'), 'local current');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'daily-bots', backupId: 'pack-other-cross1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.binding.mode, 'restore-other');
    assert.equal(preview.body.binding.botBinding.mode, 'replacement-bot');
    assert.equal(preview.body.binding.botBinding.sourceBotName, 'RemovedBot');
    assert.equal(preview.body.binding.botBinding.destinationBotName, 'FixtureBot');
    assert.equal(preview.body.binding.botPreview.packBotId, 'bot_removed1');
    assert.equal(preview.body.binding.botPreview.localBotId, BOT_ID);
    assert.deepEqual(preview.body.binding.mappings, [{ from: 'notes.md', to: 'notes.md' }]);
    const tampered = { ...preview.body.binding, mappings: [{ from: 'notes.md', to: 'auth' }] };
    const denied = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: tampered, selection: { restorePaths: ['notes.md'], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(denied.status, 409);
    assert.equal(readFileSync(botFile(fixture, 'notes.md'), 'utf8'), 'local current');
    const confirm = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: preview.body.binding, selection: { restorePaths: ['notes.md'], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture, 'notes.md'), 'utf8'), 'cross alternate');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
  } finally {
    await disposeFixture(fixture);
  }
});

test('recover preview and confirm restore named and alternate copies, then keep clears the marker', async () => {
  const fixture = await createFixture('oabc-write-routes-recover-');
  try {
    writeFileSync(botFile(fixture), 'v1');
    const locked = await withOabcJobLock(fixture.dataDir, async (lease) => {
      const created = await createOabcFreshCheckpoint({
        capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
        backupId: 'checkpoint-r1', touchedPaths: ['notes.md'], operationLock: lease,
        now: () => Date.UTC(2026, 0, 2),
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      return created.ok ? created.checkpoint : null;
    });
    assert.equal(locked.ok, true);
    if (!locked.ok || !locked.value) return;
    const checkpoint = locked.value;
    const marker = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: checkpoint.backupId, manifestSha256: checkpoint.manifestSha256,
    });
    assert.equal(marker.ok, true);
    writeFileSync(botFile(fixture), 'v2');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-named', currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.binding.mode, 'restore-named');
    const confirm = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: preview.body.binding, selection: { restorePaths: ['notes.md'], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'v1');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');

    await addPack(fixture, 'pack-other-1', { 'notes.md': 'alternate copy' }, 'daily-bots');
    writeFileSync(botFile(fixture), 'edited again');
    const marker2 = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: checkpoint.backupId, manifestSha256: checkpoint.manifestSha256,
    });
    assert.equal(marker2.ok, true);
    const otherPreview = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'daily-bots', backupId: 'pack-other-1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(otherPreview.status, 200, JSON.stringify(otherPreview.body));
    const otherConfirm = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: otherPreview.body.binding, selection: { restorePaths: ['notes.md'], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(otherConfirm.status, 200, JSON.stringify(otherConfirm.body));
    assert.equal(otherConfirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'alternate copy');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');

    const marker3 = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: checkpoint.backupId, manifestSha256: checkpoint.manifestSha256,
    });
    assert.equal(marker3.ok, true);
    const wrongKeep = await invoke(handleOabcWriteKeep, fixture, {
      localBotId: BOT_ID, currentPassword: 'wrong-password',
    }, { runtime });
    assert.equal(wrongKeep.status, 403);
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    const keep = await invoke(handleOabcWriteKeep, fixture, {
      localBotId: BOT_ID, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(keep.status, 200, JSON.stringify(keep.body));
    assert.equal(keep.body.ok, true);
    assert.equal(keep.body.marker, null);
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'alternate copy');
  } finally {
    await disposeFixture(fixture);
  }
});

test('folder-required and interrupted marker block return the contract outcome without writes', async () => {
  const fixture = await createFixture('oabc-write-routes-folder-');
  try {
    writeFileSync(botFile(fixture), 'folder-check');
    const settingsPath = path.join(fixture.dataDir, 'settings.json');
    const raw = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    raw.backup = { folder: null };
    writeFileSync(settingsPath, JSON.stringify(raw));
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-none-2' },
    });
    assert.equal(preview.status, 409);
    assert.equal(preview.body.code, 'folder-required');
    assert.equal(preview.body.text, OABC_WRITE_FOLDER_REQUIRED_TEXT);
    assert.deepEqual(preview.body.locations, []);
    assert.equal(preview.body.marker, null);

    raw.backup = { folder: fixture.backupDir };
    writeFileSync(settingsPath, JSON.stringify(raw));
    await addPack(fixture, 'pack-block-1', { 'notes.md': 'blocked' });
    writeFileSync(botFile(fixture), 'folder-check');
    const built = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-block-1' },
    });
    assert.equal(built.status, 200, JSON.stringify(built.body));
    const written = await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-block1', manifestSha256: 'd'.repeat(64),
    });
    assert.equal(written.ok, true);
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: built.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    });
    assert.equal(confirm.status, 409);
    assert.equal(confirm.body.code, 'conflict');
    assert.equal(confirm.body.text, OABC_WRITE_INTERRUPTED_TEXT);
    assert.equal(confirm.body.marker.before.startsWith('checkpoint-block1:'), true);
    assert.equal(readFileSync(botFile(fixture), 'utf8'), 'folder-check');
  } finally {
    await disposeFixture(fixture);
  }
});

test('interrupted listing resolves kept versions under fresh restore checkpoint IDs even for unreadable markers', async () => {
  const fixture = await createFixture('oabc-write-routes-kept-');
  try {
    writeFileSync(botFile(fixture, 'notes.md'), 'original');
    writeFileSync(botFile(fixture, 'other.md'), 'fresh original');
    const originalLock = await withOabcJobLock(fixture.dataDir, async (lease) => createOabcFreshCheckpoint({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      backupId: 'checkpoint-list1', touchedPaths: ['notes.md'], operationLock: lease,
      now: () => Date.UTC(2026, 0, 5),
    }));
    assert.equal(originalLock.ok, true, JSON.stringify(originalLock));
    if (!originalLock.ok || !originalLock.value.ok) return;
    const original = originalLock.value.checkpoint;
    const freshLock = await withOabcJobLock(fixture.dataDir, async (lease) => createOabcFreshCheckpoint({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      backupId: 'rec-fresh-list1', touchedPaths: ['other.md'], operationLock: lease,
      now: () => Date.UTC(2026, 0, 6),
    }));
    assert.equal(freshLock.ok, true, JSON.stringify(freshLock));
    if (!freshLock.ok || !freshLock.value.ok) return;
    const keptRelative = '.oabc-kept/rec-fresh-list1/f0/0000000000001-11111111-2222-3333-4444-555555555555.part';
    const keptFile = path.join(fixture.home, ...keptRelative.split('/'));
    mkdirSync(path.dirname(keptFile), { recursive: true });
    writeFileSync(keptFile, 'kept fresh bytes');
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: original.backupId, manifestSha256: original.manifestSha256,
    })).ok, true);
    const runtime = makeRuntime(fixture);
    const listed = await invoke(handleOabcWriteInterrupted, fixture, undefined, { runtime });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.markers.length, 1);
    assert.deepEqual(listed.body.markers[0].kept, [{ relativePath: keptRelative, path: 'other.md', status: 'present' }]);

    const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
    writeFileSync(markerPath, '{broken marker');
    const unreadable = await invoke(handleOabcWriteInterrupted, fixture, undefined, { runtime });
    assert.equal(unreadable.status, 200, JSON.stringify(unreadable.body));
    const broken = unreadable.body.markers.find((entry: any) => entry.fileName === `${BOT_ID}.json`);
    assert.ok(broken, JSON.stringify(unreadable.body));
    assert.notEqual(broken.status, 'present');
    assert.deepEqual(broken.kept, [{ relativePath: keptRelative, path: 'other.md', status: 'present' }]);
  } finally {
    await disposeFixture(fixture);
  }
});

test('interrupted listing reports kept versions as unknown when the pack belongs to another bot', async () => {
  const fixture = await createFixture('oabc-write-routes-kept-owner-');
  try {
    writeFileSync(botFile(fixture, 'notes.md'), 'original');
    writeFileSync(botFile(fixture, 'other.md'), 'foreign original');
    const ownLock = await withOabcJobLock(fixture.dataDir, async (lease) => createOabcFreshCheckpoint({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      backupId: 'checkpoint-own1', touchedPaths: ['notes.md'], operationLock: lease,
      now: () => Date.UTC(2026, 0, 7),
    }));
    assert.equal(ownLock.ok, true, JSON.stringify(ownLock));
    if (!ownLock.ok || !ownLock.value.ok) return;
    const own = ownLock.value.checkpoint;
    const foreignLock = await withOabcJobLock(fixture.dataDir, async (lease) => createOabcFreshCheckpoint({
      capability: fixture.capability, homeRoot: fixture.home, botId: 'bot_other', botName: 'OtherBot',
      backupId: 'checkpoint-foreign1', touchedPaths: ['other.md'], operationLock: lease,
      now: () => Date.UTC(2026, 0, 8),
    }));
    assert.equal(foreignLock.ok, true, JSON.stringify(foreignLock));
    if (!foreignLock.ok || !foreignLock.value.ok) return;
    const foreign = foreignLock.value.checkpoint;
    const keptRelative = '.oabc-kept/checkpoint-foreign1/f0/0000000000001-11111111-2222-3333-4444-555555555555.part';
    const keptFile = path.join(fixture.home, ...keptRelative.split('/'));
    mkdirSync(path.dirname(keptFile), { recursive: true });
    writeFileSync(keptFile, 'foreign kept bytes');
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: own.backupId, manifestSha256: own.manifestSha256,
    })).ok, true);
    const runtime = makeRuntime(fixture);
    const freshListing = await invoke(handleOabcWriteInterrupted, fixture, undefined, { runtime });
    assert.equal(freshListing.status, 200, JSON.stringify(freshListing.body));
    assert.deepEqual(freshListing.body.markers[0].kept, [{ relativePath: keptRelative, path: null, status: 'unknown-reference' }]);

    const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
    writeFileSync(markerPath, JSON.stringify({ v: 1, before: `${foreign.backupId}:${foreign.manifestSha256}` }));
    const markerListing = await invoke(handleOabcWriteInterrupted, fixture, undefined, { runtime });
    assert.equal(markerListing.status, 200, JSON.stringify(markerListing.body));
    assert.equal(markerListing.body.markers[0].checkpointStatus, 'verified');
    assert.deepEqual(markerListing.body.markers[0].kept, [{ relativePath: keptRelative, path: null, status: 'unknown-reference' }]);
  } finally {
    await disposeFixture(fixture);
  }
});

test('flag wiring maps rules, restore and secret-approval routes to their exact flags', async () => {
  const fixture = await createFixture('oabc-write-routes-flags-');
  try {
    writeFileSync(botFile(fixture), 'notes');
    const rulesOnly = makeRuntime(fixture, { flags: createFeatureFlags({ rulesApply: true }) });
    const restoreOnly = makeRuntime(fixture, { flags: createFeatureFlags({ backupRestore: true }) });
    const runOnly = makeRuntime(fixture, { flags: createFeatureFlags({ backupRun: true }) });
    const blockedRestore = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-none-3' },
    }, { runtime: rulesOnly });
    assert.equal(blockedRestore.status, 403);
    assert.equal(blockedRestore.body.code, 'FEATURE_DISABLED');
    const allowedRules = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID, templateId: 'systems',
    }, { runtime: rulesOnly });
    assert.equal(allowedRules.status, 409);
    assert.equal(allowedRules.body.code, 'rules-store-unavailable');
    const blockedRules = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID, templateId: 'systems',
    }, { runtime: restoreOnly });
    assert.equal(blockedRules.status, 403);
    assert.equal(blockedRules.body.code, 'FEATURE_DISABLED');
    const blockedKeep = await invoke(handleOabcWriteKeep, fixture, { localBotId: BOT_ID }, { runtime: runOnly });
    assert.equal(blockedKeep.status, 403);
    assert.equal(blockedKeep.body.code, 'FEATURE_DISABLED');
    const approval = await invoke(handleOabcWriteSecretApproval, fixture, {
      localBotId: BOT_ID, path: 'notes.md', lineNumbers: [1], action: 'approve',
    }, { runtime: runOnly });
    assert.equal(approval.status, 403);
    assert.equal(approval.body.code, 'OWNER_PASSWORD_REQUIRED');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('rules preview then confirm renders into SOUL.md through the shared plan and transaction', async () => {
  const fixture = await createFixture('oabc-write-routes-rules-');
  try {
    await seedRulesStore({ dataDir: fixture.dataDir });
    const draft = [
      '<!-- oabc:title -->', '# FixtureBot', '',
      '<!-- oabc:preface -->', 'Preface text.', '',
      '<!-- oabc:role -->', '## My department (b)', '', '- Role line.', '',
      '<!-- oabc:work -->', '- Work line.', '',
      '<!-- oabc:never -->', '## Never (a/b)', '', '- Never line.', '',
    ].join('\n');
    writeFileSync(botFile(fixture, 'SOUL.md'), draft);
    const runtime = makeRuntime(fixture, { flags: createFeatureFlags({ rulesApply: true }) });
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID, templateId: 'systems',
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.kind, 'rules');
    assert.equal(preview.body.diff[0].path, 'SOUL.md');
    assert.equal(preview.body.diff[0].status, 'replace');
    assert.equal(preview.body.diff[0].lineDiff.available, true);
    assert.ok(preview.body.diff[0].lineDiff.hunks.length > 0);
    assert.equal(typeof preview.body.diffTruncated, 'boolean');
    assert.equal(preview.body.omissionsTruncated, false);
    assert.equal(typeof preview.body.binding.templateRevision, 'string');
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['SOUL.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.match(readFileSync(botFile(fixture, 'SOUL.md'), 'utf8'), /# FixtureBot/);
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
  } finally {
    await disposeFixture(fixture);
  }
});

test('rules preview and confirm require an explicit templateId instead of defaulting to main-coordinator', async () => {
  const fixture = await createFixture('oabc-write-routes-rules-template-');
  try {
    await seedRulesStore({ dataDir: fixture.dataDir });
    const draft = [
      '<!-- oabc:title -->', '# FixtureBot', '',
      '<!-- oabc:preface -->', 'Preface text.', '',
      '<!-- oabc:role -->', '## My department (b)', '', '- Role line.', '',
      '<!-- oabc:work -->', '- Work line.', '',
      '<!-- oabc:never -->', '## Never (a/b)', '', '- Never line.', '',
    ].join('\n');
    writeFileSync(botFile(fixture, 'SOUL.md'), draft);
    const runtime = makeRuntime(fixture, { flags: createFeatureFlags({ rulesApply: true }) });
    const omitted = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID,
    }, { runtime });
    assert.equal(omitted.status, 400, JSON.stringify(omitted.body));
    assert.equal(omitted.body.code, 'TEMPLATE_ID_REQUIRED');
    assert.match(omitted.body.error, /templateId/);
    assert.equal(readFileSync(botFile(fixture, 'SOUL.md'), 'utf8'), draft);
    const empty = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID, templateId: '',
    }, { runtime });
    assert.equal(empty.status, 400, JSON.stringify(empty.body));
    assert.equal(empty.body.code, 'TEMPLATE_ID_REQUIRED');

    const explicit = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID, templateId: 'systems',
    }, { runtime });
    assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
    assert.equal(explicit.body.binding.templateId, 'systems');
    const missingConfirmTemplate = await invoke(handleOabcWriteConfirm, fixture, {
      binding: { ...explicit.body.binding, templateId: undefined },
      selection: ['SOUL.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(missingConfirmTemplate.status, 400, JSON.stringify(missingConfirmTemplate.body));
    assert.equal(missingConfirmTemplate.body.code, 'TEMPLATE_ID_REQUIRED');
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: explicit.body.binding, selection: ['SOUL.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    const soul = readFileSync(botFile(fixture, 'SOUL.md'), 'utf8');
    assert.match(soul, /I own infrastructure, hosts, services and backups for the project\./);
    assert.equal(soul.includes('I take orders and requirements from the owner'), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('write preview returns accurate bounded line diffs, absence as additions and binary without crashing', async () => {
  const fixture = await createFixture('oabc-write-routes-linediff-');
  try {
    const before = 'alpha\nbeta\ngamma\ndelta\n';
    const after = 'alpha\nbeta changed\ngamma\ndelta\nepsilon\n';
    await addPack(fixture, 'pack-diff-normal1', {
      'notes.md': after, 'new.md': 'new one\nnew two\n', 'bin.md': 'original text\n',
    });
    unlinkSync(botFile(fixture, 'new.md'));
    writeFileSync(botFile(fixture, 'notes.md'), before);
    writeFileSync(botFile(fixture, 'bin.md'), Buffer.from([0xff, 0xfe, 0x00]));
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-diff-normal1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.diffTruncated, false);
    assert.equal(preview.body.omissionsTruncated, false);
    assert.equal(preview.body.manifestTruncated, false);
    const byPath = new Map(preview.body.diff.map((entry: any) => [entry.path, entry]));
    const notes = byPath.get('notes.md') as any;
    assert.equal(notes.status, 'replace');
    assert.equal(notes.lineDiff.available, true);
    assert.equal(notes.lineDiff.truncated, false);
    assert.equal(notes.lineDiff.hunks.length, 1);
    assert.deepEqual(
      notes.lineDiff.hunks[0].lines.map((line: any) => [line.type, line.oldLine, line.newLine, line.text]),
      [
        ['context', 1, 1, 'alpha'],
        ['remove', 2, null, 'beta'],
        ['add', null, 2, 'beta changed'],
        ['context', 3, 3, 'gamma'],
        ['context', 4, 4, 'delta'],
        ['add', null, 5, 'epsilon'],
      ],
    );
    const created = byPath.get('new.md') as any;
    assert.equal(created.status, 'create');
    assert.deepEqual(created.before, { kind: 'absent' });
    assert.deepEqual(
      created.lineDiff.hunks[0].lines.map((line: any) => [line.type, line.oldLine, line.newLine, line.text]),
      [['add', null, 1, 'new one'], ['add', null, 2, 'new two']],
    );
    const binary = byPath.get('bin.md') as any;
    assert.equal(binary.status, 'replace');
    assert.equal(binary.lineDiff.available, false);
    assert.equal(binary.lineDiff.reason, 'binary');
    assert.equal(binary.lineDiff.truncated, false);
    assert.deepEqual(binary.lineDiff.hunks, []);

    const beforeLarge = Array.from({ length: 150 }, (_, index) => `before line ${index}`).join('\n') + '\n';
    const afterLarge = Array.from({ length: 150 }, (_, index) => `after line ${index}`).join('\n') + '\n';
    await addPack(fixture, 'pack-diff-large1', { 'big.md': afterLarge });
    writeFileSync(botFile(fixture, 'big.md'), beforeLarge);
    const large = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-diff-large1' },
    }, { runtime });
    assert.equal(large.status, 200, JSON.stringify(large.body));
    assert.equal(large.body.diffTruncated, true);
    assert.equal(large.body.diff[0].lineDiff.truncated, true);
    assert.equal(large.body.diff[0].lineDiff.reason, 'limit');
    const emitted = large.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.ok(emitted.length > 0);
    assert.ok(emitted.length <= 200);
  } finally {
    await disposeFixture(fixture);
  }
});

test('write and recovery previews hide single-line and multiline secrets even when approved', async () => {
  const fixture = await createFixture('oabc-write-routes-secretdiff-');
  try {
    const before = [
      'safe before', 'token:', '  beforeSecretValue12345',
      'api_key: approvedBeforeSecret67890', 'tail before',
    ].join('\n') + '\n';
    const after = [
      'safe after', 'token:', '  afterSecretValue98765',
      'api_key: approvedAfterSecret67890', 'tail after',
    ].join('\n') + '\n';
    writeFileSync(botFile(fixture, 'notes.md'), after);
    const scan = scanSecretText(after);
    assert.equal(scan.matched, true);
    const approvals = [];
    for (const finding of scan.findings) {
      const created = createSecretApproval({
        botId: BOT_ID, path: 'notes.md', lineSha256: finding.lineSha256, approvedAt: '2026-01-01T00:00:00.000Z',
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      if (created.ok) approvals.push(created.value);
    }
    assert.ok(approvals.length >= 2);
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route secret diff pack', backupId: 'pack-secret1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals, files: ['notes.md'], missingOptional: [],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed));
    const approvalDir = path.join(fixture.dataDir, 'oabc-write');
    mkdirSync(approvalDir, { recursive: true });
    writeFileSync(path.join(approvalDir, 'secret-approvals.json'),
      serializeSecretApprovalStore({ schemaVersion: 1, approvals }));
    writeFileSync(botFile(fixture, 'notes.md'), before);

    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-secret1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const previewJson = JSON.stringify(preview.body);
    for (const secret of [
      'beforeSecretValue12345', 'afterSecretValue98765',
      'approvedBeforeSecret67890', 'approvedAfterSecret67890',
      'token:', 'api_key:',
    ]) {
      assert.equal(previewJson.includes(secret), false, `write preview leaked ${secret}`);
    }
    const previewLines = preview.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.ok(preview.body.diff[0].lineDiff.redactedLines >= 2);
    assert.ok(previewLines.some((line: any) => line.text === 'safe before'));
    assert.ok(previewLines.some((line: any) => line.text === 'safe after'));
    for (const line of previewLines) {
      const hiddenLine = [2, 3, 4].includes(line.oldLine) || [2, 3, 4].includes(line.newLine);
      if (!hiddenLine) continue;
      assert.equal(line.redacted, true);
      assert.equal(Object.prototype.hasOwnProperty.call(line, 'text'), false);
    }

    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-secret1', manifestSha256: 'a'.repeat(64),
    })).ok, true);
    const recovered = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'pre-change', backupId: 'pack-secret1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    const recoveredJson = JSON.stringify(recovered.body);
    for (const secret of [
      'beforeSecretValue12345', 'afterSecretValue98765',
      'approvedBeforeSecret67890', 'approvedAfterSecret67890',
      'token:', 'api_key:',
    ]) {
      assert.equal(recoveredJson.includes(secret), false, `recovery preview leaked ${secret}`);
    }
    assert.equal(recovered.body.diff[0].lineDiff.available, true);
    assert.ok(recovered.body.diff[0].lineDiff.redactedLines >= 2);
  } finally {
    await disposeFixture(fixture);
  }
});

test('write and recovery previews return the manifest omissions truncation flag accurately', async () => {
  const fixture = await createFixture('oabc-write-routes-truncflag-');
  try {
    writeFileSync(botFile(fixture, 'safe.md'), 'safe pack copy\n');
    const lines = Array.from({ length: 9000 }, (_, index) => `password: secretValue${String(index).padStart(6, '0')}`).join('\n');
    writeFileSync(botFile(fixture, 'many.md'), `${lines}\n`);
    const packed = await createBotBackupPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'daily-bots', reason: 'route truncated omissions pack', backupId: 'pack-trunc1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    assert.equal(packed.omissionsTruncated, true);
    writeFileSync(botFile(fixture, 'safe.md'), 'safe changed current\n');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'daily-bots', backupId: 'pack-trunc1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.omissionsTruncated, true);
    assert.equal(preview.body.manifestTruncated, true);
    assert.equal(preview.body.omissions.length, 1);
    assert.equal(preview.body.omissions[0].reason, 'unapproved-secret');
    assert.equal(preview.body.omissions[0].linesTruncated, true);
    assert.equal(JSON.stringify(preview.body).includes('secretValue'), false);
    assert.equal(JSON.stringify(preview.body).includes('password:'), false);

    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-trunc1', manifestSha256: 'a'.repeat(64),
    })).ok, true);
    const recovered = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'daily-bots', backupId: 'pack-trunc1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.omissionsTruncated, true);
    assert.equal(recovered.body.manifestTruncated, true);
    assert.equal(recovered.body.omissions.length, 1);
    assert.equal(recovered.body.omissions[0].linesTruncated, true);
    assert.equal(JSON.stringify(recovered.body).includes('secretValue'), false);
    assert.equal(JSON.stringify(recovered.body).includes('password:'), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('secret-approval route wiring approves and revokes without returning matched secret text', async () => {
  const fixture = await createFixture('oabc-write-routes-approval-', true);
  const server = await startHttp(fixture);
  setOabcFeatureFlags({ backupRun: true });
  const secretValue = 'syntheticRouteSecret12345';
  try {
    writeFileSync(botFile(fixture), `line one\npassword:\n  ${secretValue}\nline four\n`);
    const approve = await postJson(server.baseUrl, server.cookie, '/api/oabc/write/secret-approval', {
      localBotId: BOT_ID, path: 'notes.md', lineNumbers: [2], action: 'approve', currentPassword: TEST_PASSWORD,
    });
    const approveText = await approve.text();
    assert.equal(approve.status, 200, approveText);
    assert.equal(approveText.includes(secretValue), false);
    assert.equal((JSON.parse(approveText) as any).ok, true);
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write', 'secret-approvals.json')), true);
    const revoke = await postJson(server.baseUrl, server.cookie, '/api/oabc/write/secret-approval', {
      localBotId: BOT_ID, path: 'notes.md', lineNumbers: [2], action: 'revoke', currentPassword: TEST_PASSWORD,
    });
    assert.equal(revoke.status, 200, await revoke.text());
    const stored = readFileSync(path.join(fixture.dataDir, 'oabc-write', 'secret-approvals.json'), 'utf8');
    assert.equal(stored.includes(secretValue), false);
  } finally {
    setOabcFeatureFlags({});
    await server.close();
    await disposeFixture(fixture);
  }
});

test('preview masks secret-bearing metadata and round-trips safe confirm selections', async () => {
  const fixture = await createFixture('oabc-write-routes-labelmask-');
  try {
    writeFileSync(botFile(fixture, 'notes.md'), 'pack content\n');
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route label mask pack', backupId: 'pack-labels1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [], files: ['notes.md'], missingOptional: [],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    if (!packed.ok) return;
    const secretOmission = 'ghp_OmissionSecretValue1234567890.md';
    const secretFolder = 'sk-FolderSecretValue1234567890';
    const secretRemoval = 'xoxb-RemovalSecretValue1234567890.md';
    const discardedScope = 'sk-DiscardedScopeSecret1234567890';
    const newSha = rewritePackManifest(packed.directory, (manifest) => {
      manifest.missingOptional = [secretRemoval];
      manifest.omissions = [
        { path: secretOmission, folder: null, reason: 'binary' },
        { path: null, folder: secretFolder, reason: 'name-secret', unrecordable: true },
      ];
      manifest.consistency = 'partial';
    });
    writeFileSync(botFile(fixture, 'notes.md'), 'current before\n');
    writeFileSync(botFile(fixture, secretRemoval), 'removal before\n');
    const runtime = makeRuntime(fixture);
    const maskedRemoval = scanSecretPathLabel(secretRemoval).maskedLabel;
    const maskedOmission = scanSecretPathLabel(secretOmission).maskedLabel;
    const maskedFolder = scanSecretPathLabel(secretFolder).maskedLabel;

    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-labels1' },
      scope: ['notes.md', discardedScope],
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const previewJson = JSON.stringify(preview.body);
    for (const raw of [secretOmission, secretFolder, secretRemoval, discardedScope]) {
      assert.equal(previewJson.includes(raw), false, `write preview leaked ${raw}`);
    }
    assert.deepEqual(preview.body.binding.scope, ['notes.md']);
    assert.equal(preview.body.diff[0].path, 'notes.md');
    assert.deepEqual(preview.body.binding.destinations.map((entry: any) => entry.path), ['notes.md']);
    assert.deepEqual(
      preview.body.binding.mappings.map((entry: any) => [entry.from, entry.to]),
      [['notes.md', 'notes.md']],
    );
    assert.deepEqual(
      preview.body.omissions.map((entry: any) => [entry.path, entry.folder]).sort(),
      [[maskedOmission, null], [null, maskedFolder]].sort(),
    );
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture, 'notes.md'), 'utf8'), 'pack content\n');

    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: packed.backupId, manifestSha256: newSha,
    })).ok, true);
    writeFileSync(botFile(fixture, 'notes.md'), 'current recovery before\n');
    const recovered = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-named', currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    const recoveredJson = JSON.stringify(recovered.body);
    for (const raw of [secretOmission, secretFolder, secretRemoval, discardedScope]) {
      assert.equal(recoveredJson.includes(raw), false, `recovery preview leaked ${raw}`);
    }
    assert.deepEqual(recovered.body.removable, []);
    assert.deepEqual(recovered.body.binding.removable, []);
    assert.equal(recovered.body.diff.some((entry: any) => entry.status === 'remove'), false);
    assert.deepEqual(recovered.body.binding.destinations.map((entry: any) => entry.path), ['notes.md']);
    assert.deepEqual(
      recovered.body.omissions.map((entry: any) => [entry.path, entry.folder]).sort(),
      [[maskedOmission, null], [null, maskedFolder]].sort(),
    );
    const recoverConfirm = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: recovered.body.binding, selection: { restorePaths: ['notes.md'], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(recoverConfirm.status, 200, JSON.stringify(recoverConfirm.body));
    assert.equal(recoverConfirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture, 'notes.md'), 'utf8'), 'pack content\n');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');

    const secretFile = 'sk-TestSecretPathValue1234567890.md';
    writeFileSync(botFile(fixture, 'candidate.md'), 'candidate pack\n');
    const rejectedPack = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route rejected label pack', backupId: 'pack-labels2',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [], files: ['candidate.md'], missingOptional: [],
    });
    assert.equal(rejectedPack.ok, true, JSON.stringify(rejectedPack).slice(0, 300));
    if (!rejectedPack.ok) return;
    rewritePackManifest(rejectedPack.directory, (manifest) => {
      manifest.files[0].path = secretFile;
    });
    const rejectedPayload = path.join(rejectedPack.directory, BACKUP_PAYLOAD_DIR, 'candidate.md');
    renameSync(rejectedPayload, path.join(rejectedPack.directory, BACKUP_PAYLOAD_DIR, ...secretFile.split('/')));
    const rejected = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-labels2' },
    }, { runtime });
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    assert.equal(rejected.body.code, 'unsafe-label');
    assert.equal(JSON.stringify(rejected.body).includes(secretFile), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('preview rejects secret-bearing home and replacement bot names before display', async () => {
  const fixture = await createFixture('oabc-write-routes-namemask-');
  const originalRunner = fixture.cliRunner;
  try {
    const secretHome = 'sk-SecretHomeName1234567890';
    const secretPackBot = 'ghp_SecretReplacementBotName1234567890';
    writeFileSync(botFile(fixture, 'notes.md'), 'pack content\n');
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route bot label pack', backupId: 'pack-botlabel1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [], files: ['notes.md'], missingOptional: [],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    if (!packed.ok) return;
    rewritePackManifest(packed.directory, (manifest) => {
      manifest.botName = secretPackBot;
    });
    const runtime = makeRuntime(fixture);
    const botNameRejected = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-botlabel1' },
    }, { runtime });
    assert.equal(botNameRejected.status, 409, JSON.stringify(botNameRejected.body));
    assert.equal(botNameRejected.body.code, 'unsafe-label');
    assert.equal(JSON.stringify(botNameRejected.body).includes(secretPackBot), false);

    mkdirSync(path.join(fixture.botsRoot, secretHome), { recursive: true });
    fixture.cliRunner = async () => ({
      stdout: JSON.stringify({ bots: [{ id: BOT_ID, name: secretHome, agent: 'opencode', paused: false }] }),
      stderr: '',
    });
    const homeRejected = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-botlabel1' },
    }, { runtime });
    assert.equal(homeRejected.status, 409, JSON.stringify(homeRejected.body));
    assert.equal(homeRejected.body.code, 'unsafe-label');
    assert.equal(JSON.stringify(homeRejected.body).includes(secretHome), false);
    assert.equal(JSON.stringify(homeRejected.body).includes(secretPackBot), false);
  } finally {
    fixture.cliRunner = originalRunner;
    await disposeFixture(fixture);
  }
});

test('alternate recovery round-trips a safe selection beside an unrelated secret missingOptional entry', async () => {
  const fixture = await createFixture('oabc-write-routes-altmapping-');
  try {
    const safeFile = '[masked].md';
    const otherFile = 'other.md';
    const secretMissingOptional = 'sk-MissingSecretValue1234567890.md';
    assert.equal(scanSecretPathLabel(secretMissingOptional).maskedLabel, safeFile);
    writeFileSync(botFile(fixture, safeFile), 'pack masked content\n');
    writeFileSync(botFile(fixture, otherFile), 'pack other content\n');
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route alt mapping pack', backupId: 'pack-altmap1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [],
      files: [safeFile, otherFile], missingOptional: [],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    if (!packed.ok) return;
    rewritePackManifest(packed.directory, (manifest) => {
      manifest.missingOptional = [secretMissingOptional];
      manifest.consistency = 'partial';
    });
    writeFileSync(botFile(fixture, safeFile), 'current masked content\n');
    writeFileSync(botFile(fixture, otherFile), 'current other content\n');
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-altmap1', manifestSha256: 'a'.repeat(64),
    })).ok, true);
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'pre-change', backupId: 'pack-altmap1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const previewJson = JSON.stringify(preview.body);
    assert.equal(previewJson.includes(secretMissingOptional), false);
    assert.deepEqual(preview.body.removable, []);
    assert.deepEqual(
      preview.body.binding.mappings.map((entry: any) => [entry.from, entry.to]),
      [[safeFile, safeFile], [otherFile, otherFile]],
    );
    const confirm = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: preview.body.binding, selection: { restorePaths: [safeFile], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture, safeFile), 'utf8'), 'pack masked content\n');
    assert.equal(readFileSync(botFile(fixture, otherFile), 'utf8'), 'current other content\n');
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
  } finally {
    await disposeFixture(fixture);
  }
});

test('named recovery previews and confirms a checkpoint containing only absent markers', async () => {
  const fixture = await createFixture('oabc-write-routes-markeronly-');
  try {
    const safeMarker = 'removed.md';
    const secretMarker = 'sk-MarkerOnlySecretValue1234567890.md';
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route marker only pack', backupId: 'pack-markeronly1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [], files: [], missingOptional: [safeMarker],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    if (!packed.ok) return;
    const newSha = rewritePackManifest(packed.directory, (manifest) => {
      manifest.missingOptional = [safeMarker, secretMarker];
      manifest.consistency = 'partial';
    });
    writeFileSync(botFile(fixture, safeMarker), 'currently present bytes\n');
    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: packed.backupId, manifestSha256: newSha,
    })).ok, true);
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-named', currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    const previewJson = JSON.stringify(preview.body);
    assert.equal(previewJson.includes(secretMarker), false);
    assert.deepEqual(preview.body.removable, [safeMarker]);
    assert.deepEqual(preview.body.binding.removable, [safeMarker]);
    assert.equal(preview.body.diff.length, 1);
    assert.equal(preview.body.diff[0].path, safeMarker);
    assert.equal(preview.body.diff[0].status, 'remove');
    assert.deepEqual(preview.body.diff[0].before.kind, 'file');
    assert.deepEqual(
      preview.body.binding.mappings.map((entry: any) => [entry.from, entry.to]),
      [[safeMarker, safeMarker]],
    );
    const confirm = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: preview.body.binding, selection: { restorePaths: [], removePaths: [safeMarker] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(existsSync(botFile(fixture, safeMarker)), false);
    assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
  } finally {
    await disposeFixture(fixture);
  }
});

test('rules preview uses an opaque home token and masks absolute paths in binding and diff lines', async () => {
  const fixture = await createFixture('oabc-write-routes-rulepaths-');
  try {
    await seedRulesStore({ dataDir: fixture.dataDir });
    const configuredDouble = `${fixture.backupDir}\\double space suffix\\notes.txt`;
    const configuredSingle = `${path.join(fixture.base, 'workspace')}\\single space suffix\\notes.md`;
    const configuredTick = `${path.join(fixture.base, '.orca', 'jobs')}\\tick space suffix\\notes.txt`;
    const draft = [
      '<!-- oabc:title -->', '# FixtureBot', '',
      '<!-- oabc:preface -->',
      'Preface text /Users/synthetic/owner/notes.txt and /var/lib/private/data.json.',
      "URL https://example.com/callback?next=/var/lib/x and https://example.test/keep/path and https://example.com/o'brien?next=/var/lib/y.",
      'Quoted "/Users/synthetic owner/my dir/notes.txt" and \'/home/synthetic owner/file.md\'.',
      `Configured "${configuredDouble}" and '${configuredSingle}'.`,
      `Configured tick \`${configuredTick}\`.`,
      '',
      '<!-- oabc:role -->', '## My department (b)', '', '- Role line.', '',
      '<!-- oabc:work -->', '- Work line.', '',
      '<!-- oabc:never -->', '## Never (a/b)', '', '- Never line.', '',
    ].join('\n');
    writeFileSync(botFile(fixture, 'SOUL.md'), draft);
    const runtime = makeRuntime(fixture, { flags: createFeatureFlags({ rulesApply: true }) });
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'rules', localBotId: BOT_ID, templateId: 'systems',
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.match(preview.body.binding.physicalHome, /^home_[0-9a-f]{64}$/);
    const json = JSON.stringify(preview.body);
    for (const absolute of [fixture.base, fixture.home, fixture.backupDir]) {
      assert.equal(json.includes(absolute), false, `rules preview leaked ${absolute}`);
    }
    const emitted = preview.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.equal(json.includes('/Users/synthetic/owner/notes.txt'), false);
    assert.equal(json.includes('/var/lib/private/data.json'), false);
    assert.equal(json.includes('synthetic owner'), false);
    assert.equal(json.includes('my dir/notes.txt'), false);
    assert.equal(json.includes('/home/synthetic owner/file.md'), false);
    assert.equal(json.includes('double space suffix'), false);
    assert.equal(json.includes('single space suffix'), false);
    assert.equal(json.includes('tick space suffix'), false);
    assert.equal(json.includes('https://example.com/callback?next=/var/lib/x'), true);
    assert.equal(json.includes("https://example.com/o'brien?next=/var/lib/y"), true);
    assert.ok(emitted.some((line: any) => typeof line.text === 'string' && line.text.includes('[path]')));
    assert.ok(emitted.some((line: any) => typeof line.text === 'string' && line.text.includes('https://example.test/keep/path')));
  } finally {
    await disposeFixture(fixture);
  }
});

test('previews replace physicalHome with an opaque token while confirm still verifies exact home identity', async () => {
  const fixture = await createFixture('oabc-write-routes-hometoken-');
  try {
    await addPack(fixture, 'pack-token1', { 'notes.md': 'token pack copy\n' });
    writeFileSync(botFile(fixture, 'notes.md'), 'token local copy\n');
    const runtime = makeRuntime(fixture);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-token1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.match(preview.body.binding.physicalHome, /^home_[0-9a-f]{64}$/);
    const json = JSON.stringify(preview.body);
    for (const absolute of [fixture.base, fixture.home, fixture.backupDir]) {
      assert.equal(json.includes(absolute), false, `restore preview leaked ${absolute}`);
    }
    const tamperedHome = { ...preview.body.binding, physicalHome: `home_${'0'.repeat(64)}` };
    const denied = await invoke(handleOabcWriteConfirm, fixture, {
      binding: tamperedHome, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(denied.status, 409);
    assert.equal(denied.body.code, 'identity-mismatch');
    assert.equal(readFileSync(botFile(fixture, 'notes.md'), 'utf8'), 'token local copy\n');
    const confirm = await invoke(handleOabcWriteConfirm, fixture, {
      binding: preview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    assert.equal(confirm.body.code, 'done');
    assert.equal(readFileSync(botFile(fixture, 'notes.md'), 'utf8'), 'token pack copy\n');
  } finally {
    await disposeFixture(fixture);
  }
});

test('cross-side multiline secret values stay hidden in 200 previews and 409 stale replies', async () => {
  const fixture = await createFixture('oabc-write-routes-crossside-');
  try {
    const secretValue = 'CrossSideSecretValue12345';
    const before = ['header', 'token:', `  ${secretValue}`, 'footer'].join('\n') + '\n';
    const after = ['header', 'token: xx', `  ${secretValue} appended`, 'footer'].join('\n') + '\n';
    assert.equal(scanSecretText(after).matched, false, 'after fixture must not match the foundation scanner itself');
    writeFileSync(botFile(fixture, 'notes.md'), after);
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route cross side secret pack', backupId: 'pack-crossside1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [], files: ['notes.md'], missingOptional: [],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    if (!packed.ok) return;
    const runtime = makeRuntime(fixture);

    writeFileSync(botFile(fixture, 'notes.md'), before);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-crossside1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(JSON.stringify(preview.body).includes(secretValue), false);
    const previewLines = preview.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.ok(previewLines.some((line: any) => line.type === 'add' && line.redacted === true));
    assert.equal(previewLines.some((line: any) => typeof line.text === 'string' && line.text.includes(secretValue)), false);

    writeFileSync(botFile(fixture, 'notes.md'), 'initial current\n');
    const initialPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-crossside1' },
    }, { runtime });
    assert.equal(initialPreview.status, 200);
    writeFileSync(botFile(fixture, 'notes.md'), before);
    const stale = await invoke(handleOabcWriteConfirm, fixture, {
      binding: initialPreview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'STALE_PREVIEW');
    assert.equal(JSON.stringify(stale.body).includes(secretValue), false);
    const staleLines = stale.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.equal(staleLines.some((line: any) => typeof line.text === 'string' && line.text.includes(secretValue)), false);

    assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, {
      backupId: 'checkpoint-crossside1', manifestSha256: 'a'.repeat(64),
    })).ok, true);
    const recovered = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'pre-change', backupId: 'pack-crossside1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(JSON.stringify(recovered.body).includes(secretValue), false);

    writeFileSync(botFile(fixture, 'notes.md'), 'initial recovery current\n');
    const initialRecovery = await invoke(handleOabcRecoverPreview, fixture, {
      localBotId: BOT_ID, mode: 'restore-other',
      source: { category: 'pre-change', backupId: 'pack-crossside1' }, currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(initialRecovery.status, 200);
    writeFileSync(botFile(fixture, 'notes.md'), before);
    const staleRecovery = await invoke(handleOabcRecoverConfirm, fixture, {
      binding: initialRecovery.body.binding, selection: { restorePaths: ['notes.md'], removePaths: [] },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(staleRecovery.status, 409, JSON.stringify(staleRecovery.body));
    assert.equal(staleRecovery.body.code, 'STALE_PREVIEW');
    assert.equal(JSON.stringify(staleRecovery.body).includes(secretValue), false);
  } finally {
    await disposeFixture(fixture);
  }
});

test('punctuation on a multiline secret value line is hidden without that punctuation in 200 and 409 replies', async () => {
  const fixture = await createFixture('oabc-write-routes-punctsecret-');
  try {
    const secretValue = 'PunctSecretValue12345';
    const before = ['header', 'password:', `  ${secretValue}.`, 'footer'].join('\n') + '\n';
    const after = ['header', 'password: xx', `  ${secretValue}`, 'footer'].join('\n') + '\n';
    assert.equal(scanSecretText(before).matched, true);
    assert.equal(scanSecretText(after).matched, false);
    writeFileSync(botFile(fixture, 'notes.md'), after);
    const packed = await createBotTouchedPack({
      capability: fixture.capability, homeRoot: fixture.home, botId: BOT_ID, botName: 'FixtureBot',
      category: 'pre-change', reason: 'route punctuation secret pack', backupId: 'pack-punct1',
      createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(), approvals: [], files: ['notes.md'], missingOptional: [],
    });
    assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
    if (!packed.ok) return;
    const runtime = makeRuntime(fixture);

    writeFileSync(botFile(fixture, 'notes.md'), before);
    const preview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-punct1' },
    }, { runtime });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(JSON.stringify(preview.body).includes(secretValue), false);
    const previewLines = preview.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.equal(previewLines.some((line: any) => typeof line.text === 'string' && line.text.includes(secretValue)), false);
    assert.ok(previewLines.some((line: any) => line.type === 'add' && line.redacted === true));

    writeFileSync(botFile(fixture, 'notes.md'), 'initial punctuation current\n');
    const initialPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-punct1' },
    }, { runtime });
    assert.equal(initialPreview.status, 200);
    writeFileSync(botFile(fixture, 'notes.md'), before);
    const stale = await invoke(handleOabcWriteConfirm, fixture, {
      binding: initialPreview.body.binding, selection: ['notes.md'], currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.code, 'STALE_PREVIEW');
    assert.equal(JSON.stringify(stale.body).includes(secretValue), false);
    const staleLines = stale.body.diff[0].lineDiff.hunks.flatMap((hunk: any) => hunk.lines);
    assert.equal(staleLines.some((line: any) => typeof line.text === 'string' && line.text.includes(secretValue)), false);
    assert.ok(staleLines.some((line: any) => line.type === 'add' && line.redacted === true));
  } finally {
    await disposeFixture(fixture);
  }
});

test('preview diff refuses a reread pre-image whose digest differs from the bound destination', async () => {
  const fixture = await createFixture('oabc-write-routes-preimagecheck-');
  const backupModule = require('./oabc-backup') as { readStableTextFile: typeof import('./oabc-backup').readStableTextFile };
  const originalRead = backupModule.readStableTextFile;
  try {
    await addPack(fixture, 'pack-preimage1', { 'notes.md': 'pack after\n' });
    writeFileSync(botFile(fixture, 'notes.md'), 'bound before\n');
    let mutated = false;
    backupModule.readStableTextFile = async (absolute, approvedRoot) => {
      if (!mutated && absolute === botFile(fixture, 'notes.md')) {
        mutated = true;
        writeFileSync(absolute, 'unexpected changed during preview\n');
      }
      return originalRead(absolute, approvedRoot);
    };
    let preview: CapturedResponse;
    try {
      preview = await invoke(handleOabcWritePreview, fixture, {
        kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-preimage1' },
      }, { runtime: makeRuntime(fixture) });
    } finally {
      backupModule.readStableTextFile = originalRead;
    }
    assert.equal(mutated, true);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.diff[0].lineDiff, {
      available: false, reason: 'changed', hunks: [], truncated: false, redactedLines: 0,
    });
    assert.equal(JSON.stringify(preview.body).includes('unexpected changed during preview'), false);

    await seedRulesStore({ dataDir: fixture.dataDir });
    const draft = [
      '<!-- oabc:title -->', '# FixtureBot', '',
      '<!-- oabc:preface -->', 'Preface text.', '',
      '<!-- oabc:role -->', '## My department (b)', '', '- Role line.', '',
      '<!-- oabc:work -->', '- Work line.', '',
      '<!-- oabc:never -->', '## Never (a/b)', '', '- Never line.', '',
    ].join('\n');
    writeFileSync(botFile(fixture, 'SOUL.md'), draft);
    let rulesMutated = false;
    backupModule.readStableTextFile = async (absolute, approvedRoot) => {
      if (!rulesMutated && absolute === botFile(fixture, 'SOUL.md')) {
        rulesMutated = true;
        writeFileSync(absolute, draft + '\nchanged across reread\n');
      }
      return originalRead(absolute, approvedRoot);
    };
    let rulesPreview: CapturedResponse;
    try {
      rulesPreview = await invoke(handleOabcWritePreview, fixture, {
        kind: 'rules', localBotId: BOT_ID, templateId: 'systems',
      }, { runtime: makeRuntime(fixture, { flags: createFeatureFlags({ rulesApply: true }) }) });
    } finally {
      backupModule.readStableTextFile = originalRead;
    }
    assert.equal(rulesMutated, true);
    assert.equal(rulesPreview.status, 409);
    assert.equal(rulesPreview.body.code, 'soul-changed');
    assert.equal(JSON.stringify(rulesPreview.body).includes('changed across reread'), false);
  } finally {
    backupModule.readStableTextFile = originalRead;
    await disposeFixture(fixture);
  }
});

test('H-1: sensitive OABC preview and interrupted listing require a short-lived session+operation owner grant', async () => {
  const fixture = await createFixture('oabc-write-routes-h1-');
  try {
    await addPack(fixture, 'pack-h1-1', { 'notes.md': 'from pack' });
    writeFileSync(botFile(fixture), 'old');
    const runtime = makeRuntime(fixture);

    const missingPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-h1-1' },
    }, { runtime, proof: 'none' });
    assert.equal(missingPreview.status, 403);
    assert.equal(missingPreview.body.code, 'OWNER_REAUTH_REQUIRED');

    const missingInterrupted = await invoke(handleOabcWriteInterrupted, fixture, undefined, { runtime, proof: 'none' });
    assert.equal(missingInterrupted.status, 403);
    assert.equal(missingInterrupted.body.code, 'OWNER_REAUTH_REQUIRED');

    // Existing owner-password proof on the ordinary preview stays intact.
    const passwordPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-h1-1' },
      currentPassword: TEST_PASSWORD,
    }, { runtime });
    assert.equal(passwordPreview.status, 200, JSON.stringify(passwordPreview.body));

    const nowMs = 1_700_000_000_000;
    const authA: ApiRouteContext['auth'] = {
      authenticated: true, token: 'session-a', method: 'password', deviceId: null,
    };
    const sessionB: ApiRouteContext['auth'] = {
      authenticated: true, token: 'session-b', method: 'password', deviceId: null,
    };
    const settings = await fixture.store.getSettings();
    const mint = (operation: OabcOwnerReauthOperation, auth = authA, now = nowMs): string => {
      const minted = mintOabcOwnerReauthGrant({
        store: fixture.store, loopbackDirect: true, isRemote: false, auth, now: () => now,
      } as unknown as ApiRouteContext, operation, {
        passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
      });
      assert.ok(minted, 'owner reauth grant must be minted');
      return minted.grant;
    };

    const previewGrant = mint('oabc-write-preview');
    const grantPreview = await invoke(handleOabcWritePreview, fixture, {
      kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-h1-1' },
    }, { runtime, auth: authA, grant: previewGrant, now: () => nowMs });
    assert.equal(grantPreview.status, 200, JSON.stringify(grantPreview.body));

    const wrongOperationGrant = mint('oabc-write-preview');
    const wrongOperation = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
      runtime, auth: authA, grant: wrongOperationGrant, now: () => nowMs,
    });
    assert.equal(wrongOperation.status, 403);
    assert.equal(wrongOperation.body.code, 'OWNER_REAUTH_INVALID');

    const interruptedGrant = mint('oabc-write-interrupted');
    const wrongSession = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
      runtime, auth: sessionB, grant: interruptedGrant, now: () => nowMs,
    });
    assert.equal(wrongSession.status, 403);
    assert.equal(wrongSession.body.code, 'OWNER_REAUTH_INVALID');

    const expired = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
      runtime, auth: authA, grant: interruptedGrant, now: () => nowMs + OABC_OWNER_REAUTH_TTL_MS,
    });
    assert.equal(expired.status, 403);
    assert.equal(expired.body.code, 'OWNER_REAUTH_INVALID');

    const nonLoopback = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
      runtime, auth: authA, grant: mint('oabc-write-interrupted'), loopbackDirect: false, now: () => nowMs,
    });
    assert.equal(nonLoopback.status, 403);
    assert.equal(nonLoopback.body.code, 'OWNER_REAUTH_INVALID');

    const validGrant = mint('oabc-write-interrupted');
    const valid = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
      runtime, auth: authA, grant: validGrant, now: () => nowMs,
    });
    assert.equal(valid.status, 200, JSON.stringify(valid.body));

    // Single-use: replaying the consumed grant within its TTL is rejected.
    const replay = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
      runtime, auth: authA, grant: validGrant, now: () => nowMs,
    });
    assert.equal(replay.status, 403);
    assert.equal(replay.body.code, 'OWNER_REAUTH_INVALID');

    // Passwordless bypass callers have no per-caller session/device identity,
    // so grant issuance (and therefore grant use) is rejected.
    const bypassMint = mintOabcOwnerReauthGrant({
      store: fixture.store, loopbackDirect: true, isRemote: false,
      auth: { authenticated: true, token: null, method: 'loopback-bypass', deviceId: null },
      now: () => nowMs,
    } as unknown as ApiRouteContext, 'oabc-write-interrupted', {
      passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
    });
    assert.equal(bypassMint, null);

    // Credential rotation detected during grant verification is 403.
    const originalGetSettings = fixture.store.getSettings.bind(fixture.store);
    (fixture.store as any).getSettings = async () => ({
      ...(await originalGetSettings()),
      passwordHash: 'e'.repeat(128),
      passwordSalt: 'f'.repeat(32),
    });
    try {
      const rotated = await invoke(handleOabcWriteInterrupted, fixture, undefined, {
        runtime, auth: authA, grant: mint('oabc-write-interrupted'), now: () => nowMs,
      });
      assert.equal(rotated.status, 403);
      assert.equal(rotated.body.code, 'OWNER_REAUTH_INVALID');
    } finally {
      (fixture.store as any).getSettings = originalGetSettings;
    }

    // Credential rotation detected later under the settings guard keeps 403
    // OWNER_REAUTH_INVALID for a grant proof, while the legacy password path
    // still returns 409 OWNER_REAUTH_STALE.
    const changedSettings = {
      ...(await originalGetSettings()),
      passwordHash: 'e'.repeat(128),
      passwordSalt: 'f'.repeat(32),
    };
    const originalGuard = fixture.store.withSettingsMutationGuard.bind(fixture.store);
    (fixture.store as any).withSettingsMutationGuard = async (
      task: (guard: { read: () => Promise<typeof changedSettings>; commit: (...args: any[]) => Promise<any> }) => Promise<any>,
    ) => task({ read: async () => changedSettings, commit: async () => ({ ok: true }) });
    try {
      const rotatedGrant = await invoke(handleOabcWritePreview, fixture, {
        kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-h1-1' },
      }, { runtime, auth: authA, grant: mint('oabc-write-preview'), now: () => nowMs });
      assert.equal(rotatedGrant.status, 403);
      assert.equal(rotatedGrant.body.code, 'OWNER_REAUTH_INVALID');

      const rotatedPassword = await invoke(handleOabcWritePreview, fixture, {
        kind: 'restore', localBotId: BOT_ID, pack: { category: 'pre-change', backupId: 'pack-h1-1' },
        currentPassword: TEST_PASSWORD,
      }, { runtime });
      assert.equal(rotatedPassword.status, 409);
      assert.equal(rotatedPassword.body.code, 'OWNER_REAUTH_STALE');
    } finally {
      (fixture.store as any).withSettingsMutationGuard = originalGuard;
    }
  } finally {
    await disposeFixture(fixture);
  }
});

test('M-4 Low 3: broker quota.write enforces exact 64 lowercase hex expectedRelationRevision', () => {
  const registry = createDefaultOperationRegistry();
  const flags = createFeatureFlags({ brokerInvoke: true, quotaPolicyWrite: true });
  const decide = (relationRevision: unknown) => registry.decide({
    id: 'quota.write',
    args: { operation: 'edit', expectedRevision: 0, expectedRelationRevision: relationRevision },
  }, { flags, ownerPc: true, transport: 'http', confirm: true });
  assert.equal(decide('a'.repeat(64)).ok, true);
  for (const bad of [
    'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), `${'a'.repeat(63)} `, 'a'.repeat(63) + '/',
  ]) {
    const denied = decide(bad);
    assert.equal(denied.ok, false, JSON.stringify(bad));
    if (!denied.ok) assert.equal(denied.code, 'invalid-argument', JSON.stringify(bad));
  }
});

test('H-1: overlapping verification consumes a single-use grant exactly once', async () => {
  const fixture = await createFixture('oabc-write-routes-h1-race-');
  try {
    const runtime = makeRuntime(fixture);
    const nowMs = 1_700_000_000_000;
    const auth: ApiRouteContext['auth'] = {
      authenticated: true, token: 'race-session', method: 'password', deviceId: null,
    };
    const settings = await fixture.store.getSettings();
    const minted = mintOabcOwnerReauthGrant({
      store: fixture.store, loopbackDirect: true, isRemote: false, auth, now: () => nowMs,
    } as unknown as ApiRouteContext, 'oabc-write-interrupted', {
      passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
    });
    assert.ok(minted, 'owner reauth grant must be minted');
    const originalGetSettings = fixture.store.getSettings.bind(fixture.store);
    (fixture.store as any).getSettings = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      return originalGetSettings();
    };
    try {
      const results = await Promise.all(Array.from({ length: 6 }, () =>
        invoke(handleOabcWriteInterrupted, fixture, undefined, {
          runtime, auth, grant: minted.grant, now: () => nowMs,
        })));
      const successes = results.filter((result) => result.status === 200);
      const rejected = results.filter((result) =>
        result.status === 403 && result.body?.code === 'OWNER_REAUTH_INVALID');
      assert.equal(successes.length, 1, JSON.stringify(results.map((result) => result.status)));
      assert.equal(rejected.length, 5, JSON.stringify(results.map((result) => ({
        status: result.status, code: result.body?.code,
      }))));
    } finally {
      (fixture.store as any).getSettings = originalGetSettings;
    }
  } finally {
    await disposeFixture(fixture);
  }
});

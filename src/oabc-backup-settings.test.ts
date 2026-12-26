import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs, {
  existsSync, mkdirSync, readFileSync, rmSync,
} from 'node:fs';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createSuiteTempDir } from './test-temp-dirs';
import { createFeatureFlags, setOabcFeatureFlags } from './oabc-feature-flags';
import type { BackupProtectedRoots } from './oabc-backup-folder';
import type { ApiRouteContext } from './routes';
import type { OabcOwnerReauthOperation, OabcWriteRuntime } from './oabc-write-routes';
import type { Store as StoreInstance } from './store';
import type {
  decideSettingsUpdate as decideSettingsUpdateType,
  defaultBackupSettings as defaultBackupSettingsType,
  migrateBackupSettings as migrateBackupSettingsType,
  oneDriveRootsFromEnv as oneDriveRootsFromEnvType,
  sharedOrSyncedRoots as sharedOrSyncedRootsType,
  validateAndAcceptBackupFolder as validateAndAcceptBackupFolderType,
  validateBackupSettings as validateBackupSettingsType,
  validateBackupSettingsPatch as validateBackupSettingsPatchType,
} from './oabc-backup-settings';
import type { BackupSettings } from './types';
import type {
  defaultSettings as defaultSettingsType, migrateSettings as migrateSettingsType,
} from './migration';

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
const folderModule = localRequire('./oabc-backup-folder') as typeof import('./oabc-backup-folder');
const { validateBackupFolder } = folderModule;
const settingsModule = localRequire('./oabc-backup-settings') as {
  decideSettingsUpdate: typeof decideSettingsUpdateType;
  defaultBackupSettings: typeof defaultBackupSettingsType;
  migrateBackupSettings: typeof migrateBackupSettingsType;
  oneDriveRootsFromEnv: typeof oneDriveRootsFromEnvType;
  sharedOrSyncedRoots: typeof sharedOrSyncedRootsType;
  validateAndAcceptBackupFolder: typeof validateAndAcceptBackupFolderType;
  validateBackupSettings: typeof validateBackupSettingsType;
  validateBackupSettingsPatch: typeof validateBackupSettingsPatchType;
};
const {
  decideSettingsUpdate, defaultBackupSettings, migrateBackupSettings, oneDriveRootsFromEnv, sharedOrSyncedRoots,
  validateAndAcceptBackupFolder, validateBackupSettings, validateBackupSettingsPatch,
} = settingsModule;
const migrationModule = localRequire('./migration') as {
  defaultSettings: typeof defaultSettingsType; migrateSettings: typeof migrateSettingsType;
};
const { defaultSettings, migrateSettings } = migrationModule;
const { Store } = localRequire('./store') as { Store: typeof import('./store').Store };
const routesModule = localRequire('./routes') as typeof import('./routes');
const writeRoutesModule = localRequire('./oabc-write-routes') as typeof import('./oabc-write-routes');
const serverV2Module = localRequire('./server-v2') as typeof import('./server-v2');
const { mintOabcOwnerReauthGrant } = writeRoutesModule;
const {
  API_ROUTES, handleOabcBackupSettingsGet, handleOabcBackupSettingsPost, handleOabcBackupStatus,
  readJsonBody, sendJson, isJsonContentType, UnsupportedMediaTypeError,
} = routesModule;

const PASSWORD = 'Backup-Settings-Test-8841';
const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
  setOabcFeatureFlags({});
  for (const dir of dirs.splice(0)) await rmSync(dir, { recursive: true, force: true });
});

async function tempDir(prefix = 'orca-backup-settings-'): Promise<string> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function rememberEnv(...keys: string[]): void {
  for (const key of keys) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  }
}

interface FakeRequest {
  status: number;
  body: any;
}

async function invoke(
  handler: (ctx: ApiRouteContext, rt: OabcWriteRuntime) => Promise<void>,
  store: StoreInstance,
  payload: unknown,
  options: {
    loopbackDirect?: boolean; runtime?: OabcWriteRuntime; method?: 'GET' | 'POST';
    contentType?: string | null; rawBody?: string;
  } = {},
): Promise<FakeRequest> {
  const text = options.rawBody ?? (payload === undefined ? '' : JSON.stringify(payload));
  const req = Readable.from(text ? [Buffer.from(text)] : []) as unknown as IncomingMessage;
  (req as any).headers = {};
  if (options.contentType !== null && (options.contentType !== undefined || text.length > 0)) {
    (req as any).headers['content-type'] = options.contentType ?? 'application/json';
  }
  (req as any).method = options.method ?? 'POST';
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
    req, res, store, loopbackDirect: options.loopbackDirect ?? true, isRemote: false,
    auth: {
      authenticated: true, token: 'backup-settings-test-session', method: 'password' as const, deviceId: null,
    },
    now: () => Date.now(),
  } as unknown as ApiRouteContext;
  const reauthOperation: OabcOwnerReauthOperation | null = handler === handleOabcBackupSettingsGet
    ? 'oabc-backup-settings'
    : handler === handleOabcBackupStatus ? 'oabc-backup-status' : null;
  if (reauthOperation && (options.loopbackDirect ?? true) && (options.method ?? 'POST') === 'GET') {
    const settings = await store.getOwnerCredentialProof();
    const minted = mintOabcOwnerReauthGrant(ctx, reauthOperation, {
      passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt!,
    });
    assert.ok(minted, 'test owner reauth grant must be issued');
    (req as any).headers['x-oabc-reauth'] = minted.grant;
  }
  await handler(ctx, options.runtime ?? makeRuntime(store));
  return { status, body };
}

function makeRuntime(
  store: StoreInstance,
  options: { flags?: ReturnType<typeof createFeatureFlags>; proof?: 'current' | 'stale'; password?: string } = {},
): OabcWriteRuntime {
  return {
    flags: options.flags ?? createFeatureFlags({ schedulerBackup: true }),
    sameDiskProbe: () => false,
    verifyOwnerReauth: async (ctx, body) => {
      if (!body || typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
        sendJson(ctx.res, 403, { ok: false, code: 'OWNER_PASSWORD_REQUIRED', error: 'owner password required' });
        return null;
      }
      if (body.currentPassword !== (options.password ?? PASSWORD)) {
        sendJson(ctx.res, 403, { ok: false, code: 'OWNER_REAUTH_INVALID', error: 'wrong owner password' });
        return null;
      }
      if (options.proof === 'stale') {
        return { passwordHash: 'a'.repeat(128), passwordSalt: 'b'.repeat(32) };
      }
      const settings = await store.getSettings();
      return { passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt! };
    },
    sendJson, readJsonBody, isJsonContentType, unsupportedMediaType: () => new UnsupportedMediaTypeError(),
  };
}

async function makeStore(): Promise<{ base: string; dataDir: string; store: StoreInstance }> {
  const base = await tempDir();
  const dataDir = path.join(base, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = new Store(dataDir);
  await store.init();
  await store.setupPasswordAtomic(PASSWORD, { requirePasswordOnPc: false });
  return { base, dataDir, store };
}

function makeLiveEnvironment(base: string): { oneDrive: string; botsRoot: string; storage: string } {
  rememberEnv('OneDrive', 'OneDriveConsumer', 'OneDriveCommercial', 'Dropbox', 'GoogleDrive');
  const oneDrive = path.join(base, 'OneDriveFixture');
  const botsRoot = path.join(base, 'bots-placeholder');
  const storage = path.join(base, 'storage');
  for (const dir of [oneDrive, storage]) mkdirSync(dir, { recursive: true });
  process.env.OneDrive = oneDrive;
  delete process.env.OneDriveConsumer;
  delete process.env.OneDriveCommercial;
  delete process.env.Dropbox;
  delete process.env.GoogleDrive;
  return { oneDrive, botsRoot, storage };
}

function backupState(overrides: Partial<BackupSettings> = {}): BackupSettings {
  return {
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [],
    notifyWindowsOnFailure: false,
    ...overrides,
  };
}

async function syntheticRoots(base: string, extraSharedRoots: string[] = []): Promise<BackupProtectedRoots> {
  const bots = path.join(base, 'roots', 'bots');
  const install = path.join(base, 'roots', 'install');
  const checkout = path.join(base, 'roots', 'checkout');
  for (const dir of [bots, install, checkout]) mkdirSync(dir, { recursive: true });
  return {
    botHomes: [bots], install: [install], sharedOrSynced: [...extraSharedRoots], checkout: [checkout],
  };
}

async function acceptCandidate(
  candidate: BackupSettings, roots: BackupProtectedRoots, base: BackupSettings,
): Promise<{ settings: BackupSettings; warnings: readonly string[] }> {
  const result = await validateAndAcceptBackupFolder(candidate, {
    protectedRoots: roots, sameDiskProbe: () => false, base,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error('fixture acceptance failed');
  return { settings: result.settings, warnings: result.warnings };
}

async function ownerProof(store: StoreInstance) {
  const settings = await store.getSettings();
  return { passwordHash: settings.passwordHash!, passwordSalt: settings.passwordSalt! };
}

type StoreUpdateRequest = Parameters<StoreInstance['updateBackupSettings']>[0];

async function updateStore(
  store: StoreInstance,
  request: StoreUpdateRequest,
  options: {
    roots?: BackupProtectedRoots | null; preflightBase?: BackupSettings;
    resolveProtectedRoots?: (candidate: BackupSettings) => BackupProtectedRoots | null;
    sameDiskProbe?: (folder: string, botHome: string) => boolean;
  } = {},
): Promise<Awaited<ReturnType<StoreInstance['updateBackupSettings']>>> {
  const proof = await ownerProof(store);
  return store.updateBackupSettings(request, {
    proof,
    sameDiskProbe: options.sameDiskProbe ?? (() => false),
    ...(options.resolveProtectedRoots
      ? { resolveProtectedRoots: options.resolveProtectedRoots }
      : options.roots !== undefined ? { resolveProtectedRoots: () => options.roots! } : {}),
    ...(options.preflightBase !== undefined ? { preflightBase: options.preflightBase } : {}),
  });
}

function pathLeakForms(sensitive: string): string[] {
  const jsonStringified = JSON.stringify(sensitive);
  return [sensitive, jsonStringified.slice(1, -1), jsonStringified];
}

function structuredStringValues(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return [String(value)];
  }
  if (typeof value === 'symbol') return value.description === undefined ? [] : [value.description];
  if (typeof value === 'function') return value.name ? [value.name] : [];
  if (value === null || typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);
  const strings: string[] = [];
  if (value instanceof Error) {
    strings.push(value.name, value.message);
    if (typeof value.stack === 'string') strings.push(value.stack);
  }
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      strings.push(...structuredStringValues(key, seen), ...structuredStringValues(entry, seen));
    }
  }
  if (value instanceof Set) {
    for (const entry of value) strings.push(...structuredStringValues(entry, seen));
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'string') strings.push(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) {
      strings.push(...structuredStringValues(descriptor.value, seen));
    }
  }
  return strings;
}

function assertNoStructuredPathLeak(value: unknown, label: string, sensitivePaths: readonly string[]): void {
  const strings = structuredStringValues(value);
  for (const sensitive of sensitivePaths) {
    for (const form of pathLeakForms(sensitive)) {
      for (const text of strings) {
        assert.equal(
          text.includes(form), false,
          `${label} leaked path form ${JSON.stringify(form)} in ${JSON.stringify(text)}`,
        );
      }
    }
  }
}

test('backup settings defaults live in machine-local settings and migration', () => {
  const expected = {
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [],
    notifyWindowsOnFailure: false,
  };
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  const folder = path.join(root, 'backup');
  const shared = path.join(root, 'shared');
  assert.deepEqual(defaultBackupSettings(), expected);
  assert.deepEqual(defaultSettings().backup, expected);
  assert.deepEqual(migrateSettings({}).backup, expected);
  assert.deepEqual(migrateBackupSettings(undefined), expected);
  assert.deepEqual(migrateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null,
  }), expected);
  assert.deepEqual(migrateBackupSettings({ folder }), { ...expected, folder });
  assert.deepEqual(migrateBackupSettings({ enabled: false }), expected);
  assert.deepEqual(migrateBackupSettings({
    enabled: true, time: '04:30', cadence: 'weekly', retentionDays: 30, folder, extraSharedRoots: [shared],
    notifyWindowsOnFailure: true,
  }), {
    enabled: true, time: '04:30', cadence: 'weekly', retentionDays: 30, folder, extraSharedRoots: [shared],
    notifyWindowsOnFailure: true,
  });
});

test('backup settings migration rejects malformed stored configuration instead of dropping it', () => {
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  const folder = path.join(root, 'shared', 'folder');
  const base = { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [] };
  assert.throws(() => migrateBackupSettings(null), /stored backup settings are invalid: not-an-object/);
  assert.throws(() => migrateBackupSettings({ ...base, extraSharedRoots: 'not-a-list' }),
    /stored backup settings are invalid: invalid-extra-shared-roots/);
  assert.throws(() => migrateBackupSettings({ ...base, extraSharedRoots: [folder, 7] }),
    /stored backup settings are invalid: invalid-extra-shared-root/);
  assert.throws(() => migrateBackupSettings({ ...base, extraSharedRoots: [folder, ''] }),
    /stored backup settings are invalid: invalid-extra-shared-root/);
  assert.throws(() => migrateBackupSettings({ ...base, extraSharedRoots: ['relative\\folder'] }),
    /stored backup settings are invalid: unsafe-extra-shared-root/);
  assert.throws(() => migrateBackupSettings({ ...base, extraSharedRoots: [folder, folder] }),
    /stored backup settings are invalid: duplicate-extra-shared-root/);
  assert.throws(() => migrateBackupSettings({ ...base, enabled: true }), /stored backup settings are invalid: folder-required/);
  assert.throws(() => migrateBackupSettings({ ...base, folder: '..\\escape' }), /stored backup settings are invalid: unsafe-folder/);
  assert.throws(() => migrateBackupSettings({ ...base, unknown: true }), /stored backup settings are invalid: unknown-field/);
  assert.throws(() => migrateBackupSettings({ ...base, notifyWindowsOnFailure: 'yes' }),
    /stored backup settings are invalid: invalid-notify-windows-on-failure/);
  assert.throws(() => migrateSettings({ backup: { ...base, extraSharedRoots: ['relative\\folder'] } }),
    /stored backup settings are invalid/);
});

test('backup settings validation rejects unknown, invalid and unsafe values', () => {
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  assert.equal(validateBackupSettingsPatch({ unknown: true }).ok, false);
  assert.equal(validateBackupSettingsPatch({ notifyWindowsOnFailure: 'yes' }).ok, false);
  assert.equal(validateBackupSettingsPatch({ notifyWindowsOnFailure: 1 }).ok, false);
  assert.deepEqual(validateBackupSettingsPatch({ notifyWindowsOnFailure: true }),
    { ok: true, patch: { notifyWindowsOnFailure: true } });
  assert.deepEqual(validateBackupSettingsPatch({ notifyWindowsOnFailure: false }),
    { ok: true, patch: { notifyWindowsOnFailure: false } });
  assert.equal(validateBackupSettingsPatch({ time: '3:00' }).ok, false);
  assert.equal(validateBackupSettingsPatch({ time: '24:00' }).ok, false);
  assert.equal(validateBackupSettingsPatch({ cadence: 'monthly' }).ok, false);
  assert.equal(validateBackupSettingsPatch({ retentionDays: 0 }).ok, false);
  assert.equal(validateBackupSettingsPatch({ retentionDays: 366 }).ok, false);
  assert.equal(validateBackupSettingsPatch({ retentionDays: 1.5 }).ok, false);
  assert.equal(validateBackupSettingsPatch({ folder: 7 }).ok, false);
  assert.equal(validateBackupSettingsPatch({ folder: '' }).ok, false);
  assert.equal(validateBackupSettingsPatch({ extraSharedRoots: 'not-a-list' }).ok, false);
  assert.equal(validateBackupSettingsPatch({ extraSharedRoots: ['relative\\folder'] }).ok, false);
  assert.equal(validateBackupSettingsPatch({ extraSharedRoots: ['\\\\server\\share'] }).ok, false);
  assert.equal(validateBackupSettingsPatch({ extraSharedRoots: ['../escape'] }).ok, false);
  const absolute = path.join(root, 'shared');
  assert.equal(validateBackupSettingsPatch({ extraSharedRoots: [absolute, absolute] }).ok, false);
  const validPatch = validateBackupSettingsPatch({
    enabled: true, time: '23:59', cadence: 'weekly', retentionDays: 365, folder: absolute,
    extraSharedRoots: [absolute],
  });
  assert.equal(validPatch.ok, true);

  const full = validateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: absolute,
  });
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.deepEqual(full.settings.extraSharedRoots, []);
    assert.equal(full.settings.notifyWindowsOnFailure, false);
  }
  const fullOn = validateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: absolute,
    notifyWindowsOnFailure: true,
  });
  assert.equal(fullOn.ok, true);
  if (fullOn.ok) assert.equal(fullOn.settings.notifyWindowsOnFailure, true);
  assert.equal(validateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: absolute,
    notifyWindowsOnFailure: 'true',
  }).ok, false);
  assert.equal(validateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14,
  }).ok, false);
  assert.equal(validateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: '..\\escape',
  }).ok, false);
  assert.equal(validateBackupSettings({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extra: true,
  }).ok, false);
});

test('shared/synced roots source reads only OneDrive env vars plus the owner list', async () => {
  const base = await tempDir();
  const oneDrive = path.join(base, 'OneDrive');
  const consumer = path.join(base, 'OneDriveConsumer');
  const commercial = path.join(base, 'OneDriveCommercial');
  const owner = path.join(base, 'OwnerShared');
  for (const dir of [oneDrive, consumer, commercial, owner]) mkdirSync(dir, { recursive: true });

  assert.deepEqual(oneDriveRootsFromEnv({}), []);
  assert.deepEqual(oneDriveRootsFromEnv({
    OneDrive: '', OneDriveConsumer: undefined, OneDriveCommercial: '', Dropbox: owner, GoogleDrive: owner,
  }), []);
  assert.deepEqual(oneDriveRootsFromEnv({
    OneDrive: oneDrive, OneDriveConsumer: consumer, OneDriveCommercial: commercial,
    Dropbox: path.join(base, 'Dropbox'), GoogleDrive: path.join(base, 'GoogleDrive'),
  }), [oneDrive, consumer, commercial]);
  assert.equal(oneDriveRootsFromEnv({ OneDrive: 'relative\\OneDrive' }), null);
  assert.equal(oneDriveRootsFromEnv({ OneDrive: '\\\\server\\share' }), null);

  assert.deepEqual(sharedOrSyncedRoots({ env: {}, extraSharedRoots: [] }), []);
  assert.deepEqual(sharedOrSyncedRoots({ env: {}, extraSharedRoots: [owner] }), [owner]);
  assert.deepEqual(sharedOrSyncedRoots({
    env: { OneDrive: oneDrive, OneDriveCommercial: commercial }, extraSharedRoots: [owner, oneDrive],
  }), [oneDrive, commercial, owner]);
  assert.equal(sharedOrSyncedRoots({ env: {}, extraSharedRoots: ['relative\\owner'] }), null);
  assert.equal(sharedOrSyncedRoots({
    env: { OneDrive: oneDrive }, extraSharedRoots: [owner, '\\\\server\\share'],
  }), null);
});

test('protected roots include shared/synced roots and refuse overlap from env and owner list', async () => {
  const base = await tempDir();
  const bots = path.join(base, 'bots');
  const home = path.join(bots, 'FixtureBot');
  const install = path.join(base, 'install');
  const checkout = path.join(base, 'checkout');
  const oneDrive = path.join(base, 'OneDrive');
  const owner = path.join(base, 'OwnerShared');
  for (const dir of [home, install, checkout, oneDrive, owner]) mkdirSync(dir, { recursive: true });
  const shared = sharedOrSyncedRoots({ env: { OneDrive: oneDrive }, extraSharedRoots: [owner] });
  assert.ok(shared);
  const protectedRoots: BackupProtectedRoots = {
    botHomes: [bots, home], install: [install], sharedOrSynced: shared, checkout: [checkout],
  };
  const backup = path.join(base, 'storage', 'backup');
  mkdirSync(backup, { recursive: true });
  const valid = await validateBackupFolder({ folder: backup, protectedRoots, sameDiskProbe: () => false });
  assert.equal(valid.ok, true, JSON.stringify(valid));

  for (const [parent] of [
    [path.join(oneDrive, 'inside')],
    [path.join(owner, 'inside')],
    [path.join(bots, 'inside')],
    [path.join(home, 'inside')],
    [path.join(install, 'inside')],
  ] as const) {
    mkdirSync(parent, { recursive: true });
    const refused = await validateBackupFolder({ folder: parent, protectedRoots, sameDiskProbe: () => false });
    assert.equal(refused.ok, false, parent);
  }
});

test('packaged install layout protects the whole install tree and fails closed without it', async () => {
  const base = await tempDir();
  const install = path.join(base, 'Orca Console');
  const server = path.join(install, 'server');
  const dist = path.join(server, 'dist');
  mkdirSync(dist, { recursive: true });
  mkdirSync(path.join(server, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'server.js'), '// disposable packaged entry');
  fs.writeFileSync(path.join(server, 'package.json'), '{}');
  fs.writeFileSync(path.join(server, 'public', 'index.html'), '<!doctype html>');
  const packagedEnv = { ORCA_CONSOLE_MODE: 'desktop', ORCA_CONSOLE_DESKTOP_DEV: '0' };
  const installed = routesModule.resolveOabcBackupInstallLayout(dist, packagedEnv);
  assert.deepEqual(installed, { installRoot: install, checkout: [install] });

  const incomplete = path.join(base, 'Incomplete', 'server', 'dist');
  mkdirSync(incomplete, { recursive: true });
  assert.equal(routesModule.resolveOabcBackupInstallLayout(incomplete, packagedEnv), null);
  assert.equal(routesModule.resolveOabcBackupInstallLayout(dist, {
    ORCA_CONSOLE_MODE: 'desktop', ORCA_CONSOLE_DESKTOP_DEV: 'yes',
  }), null);
  assert.equal(routesModule.resolveOabcBackupInstallLayout(dist, {}), null);
  assert.equal(routesModule.resolveOabcBackupInstallLayout(dist, { ORCA_CONSOLE_MODE: 'unknown' }), null);
  assert.equal(routesModule.resolveOabcBackupInstallLayout('relative\\dist', packagedEnv), null);

  const plain = path.join(base, 'plain-checkout');
  mkdirSync(path.join(plain, 'dist'), { recursive: true });
  mkdirSync(path.join(plain, '.git'));
  assert.deepEqual(routesModule.resolveOabcBackupInstallLayout(path.join(plain, 'dist'), {}),
    { installRoot: plain, checkout: [plain] });

  const repo = path.join(base, 'checkout');
  mkdirSync(path.join(repo, 'dist'), { recursive: true });
  mkdirSync(path.join(repo, '.git'));
  assert.deepEqual(routesModule.resolveOabcBackupInstallLayout(path.join(repo, 'dist'), {
    ORCA_CONSOLE_MODE: 'desktop', ORCA_CONSOLE_DESKTOP_DEV: '1',
  }), { installRoot: repo, checkout: [repo] });

  if (!installed) return;
  const roots: BackupProtectedRoots = {
    botHomes: [path.join(base, 'bots')], install: [installed.installRoot],
    sharedOrSynced: [], checkout: installed.checkout,
  };
  const sibling = path.join(install, 'alongside-resources');
  const outside = path.join(base, 'backup-outside-install');
  mkdirSync(sibling, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const refused = await validateBackupFolder({ folder: sibling, protectedRoots: roots, sameDiskProbe: () => false });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, 'folder-invalid');
  const allowed = await validateBackupFolder({ folder: outside, protectedRoots: roots, sameDiskProbe: () => false });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
});

test('Store rejects unvalidated backup enablement and persists only the validated path', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const selected = path.join(live.storage, 'backup');
  mkdirSync(selected, { recursive: true });
  assert.deepEqual((await store.getSettings()).backup, defaultBackupSettings());

  const invalidPatch = { enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [] };
  await assert.rejects(store.saveSettings({ backup: invalidPatch as never }), /backup settings are invalid/);

  const local = {
    enabled: true, time: '04:15', cadence: 'weekly' as const, retentionDays: 21,
    folder: selected, extraSharedRoots: [] as string[], notifyWindowsOnFailure: false,
  };
  const settingsFile = path.join(store.root, 'settings.json');
  const before = readFileSync(settingsFile, 'utf8');
  await assert.rejects(store.saveSettings({ backup: { ...local } }), /backup folder has not been accepted/);
  await assert.rejects(store.withSettingsMutationGuard(async (guard) => {
    const current = await guard.read();
    const proof = { passwordHash: current.passwordHash!, passwordSalt: current.passwordSalt! };
    return guard.commit({ backup: { ...local } }, proof, () => true);
  }), /backup folder has not been accepted/);
  assert.equal(readFileSync(settingsFile, 'utf8'), before);

  const saved = await invoke(handleOabcBackupSettingsPost, store, { currentPassword: PASSWORD, ...local });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.settings, local);
  assert.deepEqual((await store.getSettings()).backup, local);

  const exported = JSON.parse(JSON.stringify(await store.exportBackup()));
  assert.equal(Object.hasOwn(exported.settings, 'backup'), false);

  await store.importBackup({
    schemaVersion: 2,
    settings: {
      ...exported.settings,
      backup: { enabled: true, time: '01:00', cadence: 'daily', retentionDays: 1, folder: selected, extraSharedRoots: [] },
      coordinatorProvider: 'opencode',
    },
  });
  assert.deepEqual((await store.getSettings()).backup, local);
  assert.equal((await store.getSettings()).coordinatorProvider, 'opencode');

  await store.importBackup({ schemaVersion: 2, settings: { ...exported.settings, coordinatorProvider: 'claude' } });
  assert.deepEqual((await store.getSettings()).backup, local);
  await store.importBackup({ schemaVersion: 2, profiles: [] });
  assert.deepEqual((await store.getSettings()).backup, local);
  const rawSaved = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.deepEqual(rawSaved.backup, local);

  const fresh = await makeStore();
  await fresh.store.importBackup({ schemaVersion: 2, settings: { ...exported.settings, backup: { ...local } } });
  assert.deepEqual((await fresh.store.getSettings()).backup, defaultBackupSettings());
});

test('Store rejects a changed accepted folder or settings value and accepts the original a1 receipt', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const selected = path.join(live.storage, 'backup');
  const other = path.join(live.storage, 'other');
  const bots = path.join(base, 'bots-placeholder');
  const install = path.join(base, 'install-placeholder');
  for (const dir of [selected, other, bots, install]) mkdirSync(dir, { recursive: true });
  const shared = sharedOrSyncedRoots({ env: process.env, extraSharedRoots: [] });
  assert.ok(shared);
  const protectedRoots: BackupProtectedRoots = {
    botHomes: [bots], install: [install], sharedOrSynced: shared, checkout: [],
  };
  const acceptance = await validateAndAcceptBackupFolder({
    enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14,
    folder: selected, extraSharedRoots: [],
  }, { protectedRoots, sameDiskProbe: () => false, base: (await store.getSettings()).backup });
  assert.equal(acceptance.ok, true, JSON.stringify(acceptance));
  if (!acceptance.ok) return;
  const accepted = acceptance.settings;
  const settingsFile = path.join(store.root, 'settings.json');
  const before = readFileSync(settingsFile, 'utf8');

  accepted.folder = other;
  await assert.rejects(store.saveSettings({ backup: accepted }), /backup folder has not been accepted/);
  assert.equal(readFileSync(settingsFile, 'utf8'), before);

  accepted.folder = selected;
  accepted.time = '04:30';
  await assert.rejects(store.saveSettings({ backup: accepted }), /backup folder has not been accepted/);
  assert.equal(readFileSync(settingsFile, 'utf8'), before);

  accepted.time = '03:00';
  await store.saveSettings({ backup: accepted });
  assert.deepEqual((await store.getSettings()).backup, {
    enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14,
    folder: selected, extraSharedRoots: [], notifyWindowsOnFailure: false,
  });
});

test('malformed stored owner roots fail closed in live resolution and refuse folders', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const ownerRoot = path.join(base, 'OwnerShared');
  const backupDir = path.join(live.storage, 'backup');
  mkdirSync(ownerRoot, { recursive: true });
  mkdirSync(backupDir, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder: backupDir, extraSharedRoots: [ownerRoot],
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const settingsFile = path.join(store.root, 'settings.json');
  const raw = JSON.parse(readFileSync(settingsFile, 'utf8'));
  raw.backup.extraSharedRoots = [ownerRoot, 7, ''];
  const tampered = JSON.stringify(raw, null, 2);
  fs.writeFileSync(settingsFile, tampered, 'utf8');

  await assert.rejects(store.getSettings(), /stored backup settings are invalid: invalid-extra-shared-root/);
  const get = await invoke(handleOabcBackupSettingsGet, store, undefined, { method: 'GET' });
  assert.equal(get.status, 409);
  assert.equal(get.body.code, 'backup-settings-invalid');
  assert.equal(Object.hasOwn(get.body, 'folder'), false);
  const post = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: false, folder: null,
  });
  assert.equal(post.status, 409);
  assert.equal(post.body.code, 'backup-settings-invalid');
  assert.equal(readFileSync(settingsFile, 'utf8'), tampered);
});

test('malformed stored backup preserves bytes and refuses on the real server boundary without paths', async () => {
  const { base, dataDir } = await makeStore();
  const settingsFile = path.join(dataDir, 'settings.json');
  const raw = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, any>;
  const sentinel = path.join(base, 'OwnerPathSentinel');
  raw.backup = { ...defaultBackupSettings(), extraSharedRoots: [sentinel, 7, ''] };
  const tampered = JSON.stringify(raw, null, 2);
  fs.writeFileSync(settingsFile, tampered, 'utf8');

  const restarted = new Store(dataDir);
  await restarted.init();
  assert.equal(readFileSync(settingsFile, 'utf8'), tampered);
  const session = await restarted.createSession(false, 'web', 'malformed backup boundary', Date.now());
  setOabcFeatureFlags({ schedulerBackup: true });
  const started = await serverV2Module.startServerV2WithOwnership(restarted, async () => {}, {
    publicDir: path.resolve('public'), port: 0,
  });
  try {
    const grantResponse = await fetch(`http://127.0.0.1:${started.port}/api/oabc/owner-reauth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ operation: 'oabc-backup-settings', currentPassword: PASSWORD }),
    });
    const grantText = await grantResponse.text();
    assert.equal(grantResponse.status, 200, grantText);
    const grant = (JSON.parse(grantText) as { grant: string }).grant;
    const response = await fetch(`http://127.0.0.1:${started.port}/api/oabc/backup/settings`, {
      headers: { authorization: `Bearer ${session.token}`, 'x-oabc-reauth': grant },
    });
    const text = await response.text();
    assert.equal(response.status, 409, text);
    const body = JSON.parse(text);
    assert.equal(body.ok, false);
    assert.equal(body.code, 'backup-settings-invalid');
    assert.equal(body.error, 'stored backup settings are invalid');
    assert.equal(body.reason, 'invalid-extra-shared-root');
    assert.equal(Object.hasOwn(body, 'folder'), false);
    assert.equal(text.includes(sentinel), false);
    assert.equal(text.includes(base), false);
    assert.equal(readFileSync(settingsFile, 'utf8'), tampered);
  } finally {
    await new Promise<void>((resolve) => started.server.close(() => resolve()));
  }
});

test('backup settings route table registers only PC loopback auth routes', () => {
  const expected: Array<[string, string, string]> = [
    ['oabc-backup-settings', 'GET', '/api/oabc/backup/settings'],
    ['oabc-backup-settings-save', 'POST', '/api/oabc/backup/settings'],
  ];
  for (const [id, method, pathname] of expected) {
    const route = API_ROUTES.find((entry) => entry.id === id);
    assert.ok(route, id);
    assert.equal(route.method, method, id);
    assert.equal(route.access, 'auth', id);
    assert.equal(route.loopbackOnly, true, id);
    assert.equal(route.pattern.test(pathname), true, id);
  }
});

test('backup settings routes require flag, PC-only and owner password with stale check', async () => {
  const { base, store } = await makeStore();
  makeLiveEnvironment(base);
  const flagsOff = makeRuntime(store, { flags: createFeatureFlags({}) });
  const getOff = await invoke(handleOabcBackupSettingsGet, store, undefined, { method: 'GET', runtime: flagsOff });
  assert.equal(getOff.status, 403);
  assert.equal(getOff.body.code, 'FEATURE_DISABLED');
  const postOff = await invoke(handleOabcBackupSettingsPost, store, { enabled: false }, { runtime: flagsOff });
  assert.equal(postOff.status, 403);
  assert.equal(postOff.body.code, 'FEATURE_DISABLED');

  const getRemote = await invoke(handleOabcBackupSettingsGet, store, undefined, {
    method: 'GET', loopbackDirect: false,
  });
  assert.equal(getRemote.status, 403);
  assert.equal(getRemote.body.code, 'PC_ONLY_ACTION');
  const postRemote = await invoke(handleOabcBackupSettingsPost, store, { enabled: false }, { loopbackDirect: false });
  assert.equal(postRemote.status, 403);
  assert.equal(postRemote.body.code, 'PC_ONLY_ACTION');

  const get = await invoke(handleOabcBackupSettingsGet, store, undefined, { method: 'GET' });
  assert.equal(get.status, 200, JSON.stringify(get.body));
  assert.deepEqual(get.body.settings, defaultBackupSettings());
  assert.deepEqual(get.body.folder, { state: 'unset', folder: null, warnings: [] });

  const badType = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, unknownField: true,
  });
  assert.equal(badType.status, 400);
  assert.equal(badType.body.code, 'INVALID_INPUT');
  const badTime = await invoke(handleOabcBackupSettingsPost, store, { currentPassword: PASSWORD, time: '3:00' });
  assert.equal(badTime.status, 400);
  const badRoot = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, extraSharedRoots: ['relative\\root'],
  });
  assert.equal(badRoot.status, 400);
  await assert.rejects(
    invoke(handleOabcBackupSettingsPost, store, { enabled: false }, { contentType: 'text/plain' }),
    /UnsupportedMediaTypeError/,
  );

  const noPassword = await invoke(handleOabcBackupSettingsPost, store, { enabled: false });
  assert.equal(noPassword.status, 403);
  assert.equal(noPassword.body.code, 'OWNER_PASSWORD_REQUIRED');
  const wrongPassword = await invoke(handleOabcBackupSettingsPost, store, {
    enabled: false, currentPassword: 'wrong-password-1',
  });
  assert.equal(wrongPassword.status, 403);
  assert.equal(wrongPassword.body.code, 'OWNER_REAUTH_INVALID');
  const stale = await invoke(handleOabcBackupSettingsPost, store, {
    enabled: false, currentPassword: PASSWORD,
  }, { runtime: makeRuntime(store, { proof: 'stale' }) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'OWNER_REAUTH_STALE');
  assert.deepEqual((await store.getSettings()).backup, defaultBackupSettings());
});

test('Windows notification switch persists across reload, stays out of portable export and drives backup status', async () => {
  const { dataDir, store } = await makeStore();
  makeLiveEnvironment(path.dirname(dataDir));
  assert.equal((await store.getSettings()).backup.notifyWindowsOnFailure, false);

  const wrongPassword = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: 'wrong-password-1', notifyWindowsOnFailure: true,
  });
  assert.equal(wrongPassword.status, 403);
  assert.equal(wrongPassword.body.code, 'OWNER_REAUTH_INVALID');
  assert.equal((await store.getSettings()).backup.notifyWindowsOnFailure, false);

  const badValue = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, notifyWindowsOnFailure: 'yes',
  });
  assert.equal(badValue.status, 400);
  assert.equal(badValue.body.code, 'INVALID_INPUT');
  assert.equal(badValue.body.reason, 'invalid-notify-windows-on-failure');

  const offStatus = await invoke(handleOabcBackupStatus, store, undefined, { method: 'GET' });
  assert.equal(offStatus.status, 200);
  assert.equal(offStatus.body.status.windowsNotificationsEnabled, false);

  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, notifyWindowsOnFailure: true,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.settings.notifyWindowsOnFailure, true);
  assert.equal(enabled.body.settings.enabled, false);
  assert.equal((await store.getSettings()).backup.notifyWindowsOnFailure, true);
  const raw = JSON.parse(readFileSync(path.join(store.root, 'settings.json'), 'utf8'));
  assert.equal(raw.backup.notifyWindowsOnFailure, true);

  const onStatus = await invoke(handleOabcBackupStatus, store, undefined, { method: 'GET' });
  assert.equal(onStatus.status, 200);
  assert.equal(onStatus.body.status.windowsNotificationsEnabled, true);

  // Full-object Settings backup saves also keep the machine-local switch.
  const current = await store.getSettings();
  await store.saveSettings({ backup: { ...current.backup, notifyWindowsOnFailure: false } });
  assert.equal((await store.getSettings()).backup.notifyWindowsOnFailure, false);
  await store.saveSettings({ backup: { ...current.backup, notifyWindowsOnFailure: true } });
  assert.equal((await store.getSettings()).backup.notifyWindowsOnFailure, true);

  const reloaded = new Store(dataDir);
  await reloaded.init();
  await reloaded.updateBackupSettings({ patch: {} }, { proof: await ownerProof(reloaded) });
  assert.equal((await reloaded.getSettings()).backup.notifyWindowsOnFailure, true);

  // Portable export strips the entire machine-local backup section, including the switch.
  const exported = JSON.parse(JSON.stringify(await store.exportBackup()));
  assert.equal(Object.hasOwn(exported.settings, 'backup'), false);
  assert.equal(JSON.stringify(exported).includes('notifyWindowsOnFailure'), false);
  await store.importBackup({
    schemaVersion: 2,
    settings: {
      ...exported.settings,
      backup: { ...defaultBackupSettings(), notifyWindowsOnFailure: false },
      coordinatorProvider: 'codex',
    },
  });
  assert.equal((await store.getSettings()).backup.notifyWindowsOnFailure, true);
  assert.equal((await store.getSettings()).coordinatorProvider, 'codex');

  // A fresh local store defaults the switch to OFF; persisted true flips via route.
  const disabled = await invoke(handleOabcBackupSettingsPost, reloaded, {
    currentPassword: PASSWORD, notifyWindowsOnFailure: false,
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.settings.notifyWindowsOnFailure, false);
  const offAfterReload = new Store(dataDir);
  await offAfterReload.init();
  assert.equal((await offAfterReload.getSettings()).backup.notifyWindowsOnFailure, false);
  const finalStatus = await invoke(handleOabcBackupStatus, offAfterReload, undefined, {
    method: 'GET', runtime: makeRuntime(offAfterReload),
  });
  assert.equal(finalStatus.status, 200);
  assert.equal(finalStatus.body.status.windowsNotificationsEnabled, false);
});

test('backup settings POST validates folders, confirmCreate, enabling and shared-root refusal', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const ownerRoot = path.join(base, 'OwnerShared');
  const ownerInside = path.join(ownerRoot, 'inside');
  mkdirSync(ownerInside, { recursive: true });

  const enableWithoutFolder = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true,
  });
  assert.equal(enableWithoutFolder.status, 409);
  assert.equal(enableWithoutFolder.body.code, 'folder-required');
  assert.equal((await store.getSettings()).backup.enabled, false);

  const backupDir = path.join(live.storage, 'backup');
  mkdirSync(backupDir, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder: backupDir,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.settings.enabled, true);
  assert.equal(enabled.body.settings.folder, backupDir);
  assert.equal(enabled.body.folder.state, 'ok');
  assert.equal((await store.getSettings()).backup.enabled, true);

  const oneDriveInside = path.join(live.oneDrive, 'inside');
  mkdirSync(oneDriveInside, { recursive: true });
  const refusedOneDrive = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: oneDriveInside,
  });
  assert.equal(refusedOneDrive.status, 409);
  assert.equal(refusedOneDrive.body.code, 'folder-invalid');
  assert.equal((await store.getSettings()).backup.folder, backupDir);

  const addOwnerRoot = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, extraSharedRoots: [ownerRoot], folder: null, enabled: false,
  });
  assert.equal(addOwnerRoot.status, 200, JSON.stringify(addOwnerRoot.body));
  assert.deepEqual(addOwnerRoot.body.settings.extraSharedRoots, [ownerRoot]);
  const refusedOwnerRoot = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: ownerInside, enabled: true,
  });
  assert.equal(refusedOwnerRoot.status, 409);
  assert.equal(refusedOwnerRoot.body.code, 'folder-invalid');

  const missing = path.join(live.storage, 'missing', 'nested');
  const preview = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: missing, enabled: true,
  });
  assert.equal(preview.status, 409);
  assert.equal(preview.body.code, 'folder-missing');
  assert.equal(Object.hasOwn(preview.body, 'folder'), false);
  assert.equal(JSON.stringify(preview.body).includes(missing), false);
  assert.equal(existsSync(missing), false);
  assert.equal((await store.getSettings()).backup.folder, null);

  const created = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: missing, enabled: true, confirmCreate: true,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(existsSync(missing), true);
  assert.equal(created.body.settings.folder, missing);
  assert.equal(created.body.settings.enabled, true);

  const cleared = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: null, enabled: false,
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.settings.folder, null);
  assert.equal(cleared.body.folder.state, 'unset');

  const get = await invoke(handleOabcBackupSettingsGet, store, undefined, { method: 'GET' });
  assert.equal(get.status, 200);
  assert.equal(get.body.settings.folder, null);

  const raw = JSON.parse(readFileSync(path.join(store.root, 'settings.json'), 'utf8'));
  assert.equal(raw.backup.enabled, false);
  assert.equal(raw.backup.folder, null);
  assert.deepEqual(raw.backup.extraSharedRoots, [ownerRoot]);
});

test('disabling backups succeeds with an invalid stored folder while enabling is refused', async () => {
  const routeFixture = await makeStore();
  const routeLive = makeLiveEnvironment(routeFixture.base);
  const routeFolder = path.join(routeLive.storage, 'backup');
  mkdirSync(routeFolder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, routeFixture.store, {
    currentPassword: PASSWORD, enabled: true, folder: routeFolder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  mkdirSync(path.join(routeFolder, '.git'));

  const enableRefused = await invoke(handleOabcBackupSettingsPost, routeFixture.store, {
    currentPassword: PASSWORD, enabled: true, folder: routeFolder,
  });
  assert.equal(enableRefused.status, 409);
  assert.equal(enableRefused.body.code, 'checkout-refused');
  assert.equal((await routeFixture.store.getSettings()).backup.enabled, true);

  const disabled = await invoke(handleOabcBackupSettingsPost, routeFixture.store, {
    currentPassword: PASSWORD, enabled: false,
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.settings.enabled, false);
  assert.equal(disabled.body.settings.folder, routeFolder);
  assert.equal(disabled.body.folder.state, 'checkout-refused');
  assert.equal(disabled.body.folder.folder, routeFolder);
  assert.equal((await routeFixture.store.getSettings()).backup.enabled, false);
  assert.equal((await routeFixture.store.getSettings()).backup.folder, routeFolder);

  const reenable = await invoke(handleOabcBackupSettingsPost, routeFixture.store, {
    currentPassword: PASSWORD, enabled: true,
  });
  assert.equal(reenable.status, 409);
  assert.equal(reenable.body.code, 'checkout-refused');
  assert.equal((await routeFixture.store.getSettings()).backup.enabled, false);
  assert.equal((await routeFixture.store.getSettings()).backup.folder, routeFolder);

  const storeFixture = await makeStore();
  const storeLive = makeLiveEnvironment(storeFixture.base);
  const storeFolder = path.join(storeLive.storage, 'backup');
  mkdirSync(storeFolder, { recursive: true });
  const storeEnabled = await invoke(handleOabcBackupSettingsPost, storeFixture.store, {
    currentPassword: PASSWORD, enabled: true, folder: storeFolder,
  });
  assert.equal(storeEnabled.status, 200, JSON.stringify(storeEnabled.body));
  mkdirSync(path.join(storeFolder, '.git'));
  const current = await storeFixture.store.getSettings();
  await storeFixture.store.saveSettings({ backup: { ...current.backup, enabled: false } });
  assert.equal((await storeFixture.store.getSettings()).backup.enabled, false);
  assert.equal((await storeFixture.store.getSettings()).backup.folder, storeFolder);
  const settingsFile = path.join(storeFixture.store.root, 'settings.json');
  const bytes = readFileSync(settingsFile, 'utf8');
  await assert.rejects(
    storeFixture.store.saveSettings({ backup: { ...current.backup, enabled: true } }),
    /backup folder has not been accepted/,
  );
  assert.equal(readFileSync(settingsFile, 'utf8'), bytes);
});

test('row 1 pure: explicit enabled:true requires a1 even when enabled or legacy; null folder is 409', async () => {
  const base = await tempDir();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const stored = backupState({ enabled: false, folder });
  const first = decideSettingsUpdate(stored, { patch: { enabled: true } });
  assert.equal(first.kind, 'require-a1');
  if (first.kind !== 'require-a1') return;
  assert.deepEqual(first.candidate, backupState({ enabled: true, folder }));
  const already = decideSettingsUpdate(backupState({ enabled: true, folder }), { patch: { enabled: true } });
  assert.equal(already.kind, 'require-a1');
  const legacy = decideSettingsUpdate({ folder }, { patch: { enabled: true } });
  assert.equal(legacy.kind, 'require-a1');
  if (legacy.kind === 'require-a1') {
    assert.deepEqual(legacy.candidate, backupState({ enabled: true, folder }));
  }
  const missing = decideSettingsUpdate(backupState(), { patch: { enabled: true } });
  assert.equal(missing.kind, 'reject');
  if (missing.kind === 'reject') {
    assert.equal(missing.status, 409);
    assert.equal(missing.code, 'folder-required');
    assert.equal(missing.error, 'choose a valid backup folder before enabling backups');
  }
  const receipt = await acceptCandidate(backupState({ enabled: true, folder }), roots, stored);
  const accepted = decideSettingsUpdate(stored, { patch: { enabled: true }, verified: receipt.settings });
  assert.equal(accepted.kind, 'accept');
  if (accepted.kind === 'accept') assert.deepEqual(accepted.settings, backupState({ enabled: true, folder }));
  const clone = decideSettingsUpdate(stored, { patch: { enabled: true }, verified: { ...receipt.settings } });
  assert.equal(clone.kind, 'reject');
  if (clone.kind === 'reject') assert.equal(clone.code, 'stale');
  const mutated = await acceptCandidate(backupState({ enabled: true, folder }), roots, stored);
  mutated.settings.time = '04:00';
  const bad = decideSettingsUpdate(stored, { patch: { enabled: true }, verified: mutated.settings });
  assert.equal(bad.kind, 'reject');
  if (bad.kind === 'reject') assert.equal(bad.code, 'stale');
});

test('row 2 pure: same normalized folder with empty patch accepts without a1', () => {
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  const folder = path.join(root, 'backup');
  for (const stored of [backupState(), backupState({ enabled: true, folder })]) {
    const decision = decideSettingsUpdate(stored, { patch: {} });
    assert.equal(decision.kind, 'accept');
    if (decision.kind === 'accept') assert.deepEqual(decision.settings, stored);
  }
});

test('row 3 pure: explicit enabled:false accepts without a1 and preserves the folder', () => {
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  const folder = path.join(root, 'backup');
  const stored = backupState({ enabled: true, time: '04:00', folder });
  const disabled = decideSettingsUpdate(stored, { patch: { enabled: false } });
  assert.equal(disabled.kind, 'accept');
  if (disabled.kind === 'accept') {
    assert.deepEqual(disabled.settings, backupState({ enabled: false, time: '04:00', folder }));
  }
  const echoed = decideSettingsUpdate(stored, { patch: { enabled: false, folder } });
  assert.equal(echoed.kind, 'accept');
  if (echoed.kind === 'accept') assert.equal(echoed.settings.folder, folder);
  assert.equal(echoed.settings.enabled, false);
});

test('row 4 pure: schedule edits with enabled omitted accept while enabled without a1', () => {
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  const folder = path.join(root, 'backup');
  const stored = backupState({ enabled: true, folder });
  const decision = decideSettingsUpdate(stored, {
    patch: { time: '04:15', cadence: 'weekly', retentionDays: 30 },
  });
  assert.equal(decision.kind, 'accept');
  if (decision.kind === 'accept') {
    assert.deepEqual(decision.settings, backupState({
      enabled: true, time: '04:15', cadence: 'weekly', retentionDays: 30, folder,
    }));
  }
});

test('row 5 pure: a different non-null folder requires a1 even with changes and disable', async () => {
  const base = await tempDir();
  const first = path.join(base, 'storage', 'first');
  const second = path.join(base, 'storage', 'second');
  for (const dir of [first, second]) mkdirSync(dir, { recursive: true });
  const roots = await syntheticRoots(base);
  const stored = backupState({ enabled: true, folder: first });
  const changed = decideSettingsUpdate(stored, {
    patch: { folder: second, enabled: false, time: '05:00' },
  });
  assert.equal(changed.kind, 'require-a1');
  if (changed.kind !== 'require-a1') return;
  assert.deepEqual(changed.candidate, backupState({ enabled: false, time: '05:00', folder: second }));
  const enabled = decideSettingsUpdate(stored, { patch: { folder: second, enabled: true } });
  assert.equal(enabled.kind, 'require-a1');
  const receipt = await acceptCandidate(changed.candidate, roots, stored);
  const accepted = decideSettingsUpdate(stored, {
    patch: { folder: second, enabled: false, time: '05:00' }, verified: receipt.settings,
  });
  assert.equal(accepted.kind, 'accept');
  if (accepted.kind === 'accept') assert.deepEqual(accepted.settings, changed.candidate);
  const clone = decideSettingsUpdate(stored, {
    patch: { folder: second, enabled: false, time: '05:00' }, verified: { ...receipt.settings },
  });
  assert.equal(clone.kind, 'reject');
  if (clone.kind === 'reject') assert.equal(clone.code, 'stale');
});

test('row 6 pure: explicit folder:null clears and forces disabled with other edits', () => {
  const root = path.resolve(path.parse(process.cwd()).root, 'not-used');
  const folder = path.join(root, 'backup');
  const stored = backupState({ enabled: true, folder, extraSharedRoots: [path.join(root, 'shared')] });
  const cleared = decideSettingsUpdate(stored, {
    patch: { folder: null, enabled: true, time: '04:00', retentionDays: 30 },
  });
  assert.equal(cleared.kind, 'accept');
  if (cleared.kind === 'accept') {
    assert.deepEqual(cleared.settings, backupState({
      enabled: false, time: '04:00', retentionDays: 30, folder: null,
      extraSharedRoots: [path.join(root, 'shared')],
    }));
  }
  const alreadyNull = decideSettingsUpdate(backupState({ enabled: true, folder }), { patch: { folder: null } });
  assert.equal(alreadyNull.kind, 'accept');
  if (alreadyNull.kind === 'accept') assert.equal(alreadyNull.settings.enabled, false);
});

test('row 7 pure: explicit same-folder selection without disable runs a1; disable does not', async () => {
  const base = await tempDir();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const stored = backupState({ enabled: true, folder });
  const same = decideSettingsUpdate(stored, { patch: { folder } });
  assert.equal(same.kind, 'require-a1');
  if (same.kind !== 'require-a1') return;
  assert.deepEqual(same.candidate, stored);
  const edited = decideSettingsUpdate(stored, { patch: { folder, time: '04:00' } });
  assert.equal(edited.kind, 'require-a1');
  if (edited.kind !== 'require-a1') return;
  assert.deepEqual(edited.candidate, backupState({ enabled: true, time: '04:00', folder }));
  const disabled = decideSettingsUpdate(stored, { patch: { folder, enabled: false } });
  assert.equal(disabled.kind, 'accept');
  if (disabled.kind === 'accept') {
    assert.deepEqual(disabled.settings, backupState({ enabled: false, folder }));
  }
  const receipt = await acceptCandidate(edited.candidate, roots, stored);
  const accepted = decideSettingsUpdate(stored, {
    patch: { folder, time: '04:00' }, verified: receipt.settings,
  });
  assert.equal(accepted.kind, 'accept');
  if (accepted.kind === 'accept') assert.deepEqual(accepted.settings, edited.candidate);
});

test('row 8 pure: invalid requests reject 400 and malformed stored settings reject path-free 409', async () => {
  const base = await tempDir();
  const folder = path.join(base, 'storage', 'backup');
  const stored = backupState({ folder });
  const invalidRequests = [
    { patch: { unknownField: true } },
    { patch: { enabled: 'yes' } },
    { patch: { time: '3:00' } },
    { patch: { time: '24:00' } },
    { patch: { cadence: 'monthly' } },
    { patch: { retentionDays: 0 } },
    { patch: { retentionDays: 366 } },
    { patch: { retentionDays: 1.5 } },
    { patch: { folder: '..\\escape' } },
    { patch: { folder: '' } },
    { patch: { extraSharedRoots: ['relative\\shared'] } },
    { patch: { extraSharedRoots: [folder, folder] } },
    { patch: {}, confirmCreate: 'yes' },
  ];
  for (const request of invalidRequests) {
    const decision = decideSettingsUpdate(stored, request);
    assert.equal(decision.kind, 'reject', JSON.stringify(request));
    if (decision.kind !== 'reject') continue;
    assert.equal(decision.status, 400, JSON.stringify(request));
    assert.equal(decision.code, 'INVALID_INPUT', JSON.stringify(request));
  }
  const badStored: unknown = {
    ...backupState(), extraSharedRoots: [path.join(base, 'SentinelRoot'), 7],
  };
  const malformed = decideSettingsUpdate(badStored, { patch: { time: '04:00' } });
  assert.equal(malformed.kind, 'reject');
  if (malformed.kind === 'reject') {
    assert.equal(malformed.status, 409);
    assert.equal(malformed.code, 'backup-settings-invalid');
    assert.equal(malformed.reason, 'invalid-extra-shared-root');
    assert.equal(JSON.stringify(malformed).includes(base), false);
  }
});

test('row 9 pure: extraSharedRoots edits gate only when the retained folder stays enabled', async () => {
  const base = await tempDir();
  const folder = path.join(base, 'storage', 'backup');
  const owner = path.join(base, 'OwnerShared');
  for (const dir of [folder, owner]) mkdirSync(dir, { recursive: true });
  const roots = await syntheticRoots(base, [owner]);
  const enabledState = backupState({ enabled: true, folder });
  const gated = decideSettingsUpdate(enabledState, { patch: { extraSharedRoots: [owner] } });
  assert.equal(gated.kind, 'require-a1');
  if (gated.kind !== 'require-a1') return;
  assert.deepEqual(gated.candidate, backupState({
    enabled: true, folder, extraSharedRoots: [owner],
  }));
  const receipt = await acceptCandidate(gated.candidate, roots, enabledState);
  const accepted = decideSettingsUpdate(enabledState, {
    patch: { extraSharedRoots: [owner] }, verified: receipt.settings,
  });
  assert.equal(accepted.kind, 'accept');
  if (accepted.kind === 'accept') assert.deepEqual(accepted.settings, gated.candidate);
  const disabledState = backupState({ enabled: false, folder });
  const disabled = decideSettingsUpdate(disabledState, { patch: { extraSharedRoots: [owner] } });
  assert.equal(disabled.kind, 'accept');
  if (disabled.kind === 'accept') {
    assert.deepEqual(disabled.settings, backupState({
      enabled: false, folder, extraSharedRoots: [owner],
    }));
  }
  const turningOff = decideSettingsUpdate(enabledState, {
    patch: { extraSharedRoots: [owner], enabled: false },
  });
  assert.equal(turningOff.kind, 'accept');
  const clearing = decideSettingsUpdate(enabledState, {
    patch: { extraSharedRoots: [owner], folder: null },
  });
  assert.equal(clearing.kind, 'accept');
  if (clearing.kind === 'accept') {
    assert.deepEqual(clearing.settings, backupState({
      enabled: false, folder: null, extraSharedRoots: [owner],
    }));
  }
});

test('row 10 pure: acceptance decisions use fixed path-free outcomes and keep confirmCreate', async () => {
  const base = await tempDir();
  const missing = path.join(base, 'storage', 'missing', 'nested');
  const stored = backupState({ enabled: false, folder: path.join(base, 'storage') });
  const decision = decideSettingsUpdate(stored, {
    patch: { enabled: true, folder: missing }, confirmCreate: true,
  });
  assert.equal(decision.kind, 'require-a1');
  if (decision.kind !== 'require-a1') return;
  assert.equal(decision.confirmCreate, true);
  assert.equal(decision.candidate.folder, missing);
  const noConfirm = decideSettingsUpdate(stored, { patch: { enabled: true, folder: missing } });
  assert.equal(noConfirm.kind, 'require-a1');
  if (noConfirm.kind === 'require-a1') assert.equal(noConfirm.confirmCreate, false);
  const refused = decideSettingsUpdate(backupState(), { patch: { enabled: true } });
  assert.equal(refused.kind, 'reject');
  if (refused.kind === 'reject') {
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'folder-required');
    assert.equal(JSON.stringify(refused).includes(base), false);
  }
});

test('row 11 pure: changed preflight base recomputes or rejects stale path-free with old receipts', async () => {
  const base = await tempDir();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const oldBase = backupState({ enabled: true, folder, time: '03:00' });
  const current = backupState({ enabled: true, folder, time: '05:00' });
  const oldReceipt = await acceptCandidate(oldBase, roots, oldBase);
  const stale = decideSettingsUpdate(current, {
    patch: { enabled: true }, preflightBase: oldBase, verified: oldReceipt.settings,
  });
  assert.equal(stale.kind, 'reject');
  if (stale.kind === 'reject') {
    assert.equal(stale.status, 409);
    assert.equal(stale.code, 'stale');
    assert.equal(JSON.stringify(stale).includes(base), false);
  }
  const recomputed = decideSettingsUpdate(current, {
    patch: { enabled: true }, preflightBase: oldBase,
  });
  assert.equal(recomputed.kind, 'require-a1');
  if (recomputed.kind === 'require-a1') {
    assert.equal(recomputed.candidate.time, '05:00');
    assert.equal(recomputed.candidate.folder, folder);
  }
  const oldReceiptOnly = decideSettingsUpdate(current, {
    patch: { enabled: true }, verified: oldReceipt.settings,
  });
  assert.equal(oldReceiptOnly.kind, 'reject');
  if (oldReceiptOnly.kind === 'reject') assert.equal(oldReceiptOnly.code, 'stale');
  const noGate = decideSettingsUpdate(current, {
    patch: { time: '04:00' }, preflightBase: oldBase,
  });
  assert.equal(noGate.kind, 'accept');
  if (noGate.kind === 'accept') {
    assert.deepEqual(noGate.settings, backupState({ enabled: true, folder, time: '04:00' }));
  }
});

test('row 1 route: explicit enabled:true requires a1 acceptance or returns folder-required', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const missing = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true,
  });
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'folder-required');
  assert.equal((await store.getSettings()).backup.enabled, false);
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.settings.enabled, true);
  assert.equal(enabled.body.settings.folder, folder);
  assert.equal(enabled.body.folder.state, 'ok');
  const again = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.folder.state, 'ok');
  assert.equal((await store.getSettings()).backup.folder, folder);
});

test('row 2 route: empty patch keeps stored backup settings without a1', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const before = (await store.getSettings()).backup;
  const empty = await invoke(handleOabcBackupSettingsPost, store, { currentPassword: PASSWORD });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body.settings, before);
  assert.equal(empty.body.folder.state, 'ok');
});

test('row 3 route: explicit disable with an invalid unchanged folder succeeds without a1', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  mkdirSync(path.join(folder, '.git'));
  const disabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: false,
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.settings.enabled, false);
  assert.equal(disabled.body.settings.folder, folder);
  assert.equal(disabled.body.folder.state, 'checkout-refused');
  assert.equal((await store.getSettings()).backup.folder, folder);
});

test('row 4 route: schedule-only edit while enabled returns 200 (finding 1)', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const edited = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, time: '04:30', cadence: 'weekly', retentionDays: 30,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.settings.enabled, true);
  assert.equal(edited.body.settings.folder, folder);
  assert.equal(edited.body.settings.time, '04:30');
  assert.equal(edited.body.settings.cadence, 'weekly');
  assert.equal(edited.body.settings.retentionDays, 30);
  assert.equal(edited.body.folder.state, 'ok');
  const stored = (await store.getSettings()).backup;
  assert.equal(stored.enabled, true);
  assert.equal(stored.time, '04:30');
});

test('row 5 route: changed folder with disable and schedule edit requires a1 and commits none on refusal', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  const other = path.join(live.storage, 'other');
  mkdirSync(folder, { recursive: true });
  mkdirSync(other, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  mkdirSync(path.join(other, '.git'));
  const before = readFileSync(path.join(store.root, 'settings.json'), 'utf8');
  const refused = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: other, enabled: false, time: '04:00',
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'checkout-refused');
  assert.equal(refused.body.error, 'backup folder is inside a Git checkout');
  assert.equal(JSON.stringify(refused.body.error).includes(base), false);
  assert.equal(readFileSync(path.join(store.root, 'settings.json'), 'utf8'), before);
  assert.deepEqual((await store.getSettings()).backup, {
    enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder,
    extraSharedRoots: [], notifyWindowsOnFailure: false,
  });
});

test('row 6 route: explicit folder:null clears folder and forces enabled:false with other edits', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const cleared = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: null, enabled: true, time: '04:00', retentionDays: 30,
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.settings.folder, null);
  assert.equal(cleared.body.settings.enabled, false);
  assert.equal(cleared.body.settings.time, '04:00');
  assert.equal(cleared.body.settings.retentionDays, 30);
  assert.deepEqual(cleared.body.folder, { state: 'unset', folder: null, warnings: [] });
  assert.equal(existsSync(folder), true);
  assert.deepEqual((await store.getSettings()).backup, {
    enabled: false, time: '04:00', cadence: 'daily', retentionDays: 30, folder: null,
    extraSharedRoots: [], notifyWindowsOnFailure: false,
  });
});

test('row 7 route: explicit same-folder selection without disable runs a1; echoed disable does not', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  mkdirSync(path.join(folder, '.git'));
  const sameSelection = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder,
  });
  assert.equal(sameSelection.status, 409);
  assert.equal(sameSelection.body.code, 'checkout-refused');
  assert.equal((await store.getSettings()).backup.enabled, true);
  const echoedDisable = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder, enabled: false,
  });
  assert.equal(echoedDisable.status, 200, JSON.stringify(echoedDisable.body));
  assert.equal(echoedDisable.body.settings.enabled, false);
  assert.equal(echoedDisable.body.settings.folder, folder);
  assert.equal(echoedDisable.body.folder.state, 'checkout-refused');
});

test('row 8 route: invalid input rejects 400 without folder I/O and malformed stored is path-free 409', async () => {
  const { base, store } = await makeStore();
  makeLiveEnvironment(base);
  const missing = path.join(base, 'storage', 'missing', 'nested');
  const invalid = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: missing, enabled: true, time: '3:00',
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'INVALID_INPUT');
  assert.equal(existsSync(missing), false);
  const unsafe = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, folder: '..\\escape',
  });
  assert.equal(unsafe.status, 400);
  const badConfirm = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, confirmCreate: 'yes',
  });
  assert.equal(badConfirm.status, 400);
  assert.equal(badConfirm.body.code, 'INVALID_INPUT');
  const settingsFile = path.join(store.root, 'settings.json');
  const raw = JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, any>;
  raw.backup = { ...defaultBackupSettings(), extraSharedRoots: [path.join(base, 'Sentinel'), 7] };
  const tampered = JSON.stringify(raw, null, 2);
  fs.writeFileSync(settingsFile, tampered, 'utf8');
  const stored = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, time: '04:00',
  });
  assert.equal(stored.status, 409);
  assert.equal(stored.body.code, 'backup-settings-invalid');
  assert.equal(stored.body.reason, 'invalid-extra-shared-root');
  assert.equal(JSON.stringify(stored.body).includes(base), false);
  assert.equal(readFileSync(settingsFile, 'utf8'), tampered);
});

test('row 9 route: extraSharedRoots edit on a retained enabled folder gets fresh a1 acceptance', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const ownerRoot = live.storage;
  const folder = path.join(ownerRoot, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const before = readFileSync(path.join(store.root, 'settings.json'), 'utf8');
  const refused = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, extraSharedRoots: [ownerRoot],
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'folder-invalid');
  assert.equal(readFileSync(path.join(store.root, 'settings.json'), 'utf8'), before);
  assert.deepEqual((await store.getSettings()).backup.extraSharedRoots, []);
  const disabledEdit = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: false, extraSharedRoots: [ownerRoot],
  });
  assert.equal(disabledEdit.status, 200, JSON.stringify(disabledEdit.body));
  assert.equal(disabledEdit.body.settings.enabled, false);
  assert.equal(disabledEdit.body.settings.folder, folder);
  assert.deepEqual(disabledEdit.body.settings.extraSharedRoots, [ownerRoot]);
  assert.equal(disabledEdit.body.folder.state, 'folder-invalid');
});

test('row 10 route: missing folder is 409 folder-missing until confirmCreate; refusals stay safe', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const missing = path.join(live.storage, 'missing', 'nested');
  const logs: unknown[][] = [];
  const logMethods = ['log', 'warn', 'error', 'info', 'debug'] as const;
  const mutableConsole = console as unknown as Record<string, (...args: unknown[]) => void>;
  const savedLogs = logMethods.map((method) => mutableConsole[method]);
  for (const method of logMethods) {
    mutableConsole[method] = (...args: unknown[]) => {
      logs.push(args);
    };
  }
  try {
    const preview = await invoke(handleOabcBackupSettingsPost, store, {
      currentPassword: PASSWORD, enabled: true, folder: missing,
    });
    assert.equal(preview.status, 409);
    assert.equal(preview.body.code, 'folder-missing');
    assert.equal(preview.body.error, 'the backup folder does not exist');
    assert.equal(Object.hasOwn(preview.body, 'folder'), false);
    assert.equal(existsSync(missing), false);
    assert.equal((await store.getSettings()).backup.folder, null);
    const invalidFolder = path.join(live.oneDrive, 'invalid-folder');
    mkdirSync(invalidFolder, { recursive: true });
    const invalid = await invoke(handleOabcBackupSettingsPost, store, {
      currentPassword: PASSWORD, enabled: true, folder: invalidFolder,
    });
    assert.equal(invalid.status, 409);
    assert.equal(invalid.body.code, 'folder-invalid');
    assert.equal(invalid.body.error, 'backup folder is invalid');
    assert.match(String(invalid.body.reason), /^[a-z][a-z0-9-]*$/);
    assert.equal(Object.hasOwn(invalid.body, 'folder'), false);
    assert.equal((await store.getSettings()).backup.folder, null);
    const created = await invoke(handleOabcBackupSettingsPost, store, {
      currentPassword: PASSWORD, enabled: true, folder: missing, confirmCreate: true,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(existsSync(missing), true);
    assert.equal(created.body.settings.folder, missing);
    assert.equal(created.body.settings.enabled, true);
    assert.equal(created.body.folder.state, 'ok');
    assert.ok(Array.isArray(created.body.folder.warnings));
    const checkoutFolder = path.join(live.storage, 'checkout-folder');
    mkdirSync(path.join(checkoutFolder, '.git'), { recursive: true });
    const refused = await invoke(handleOabcBackupSettingsPost, store, {
      currentPassword: PASSWORD, folder: checkoutFolder, enabled: true,
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'checkout-refused');
    assert.equal(refused.body.error, 'backup folder is inside a Git checkout');
    assert.equal(Object.hasOwn(refused.body, 'folder'), false);
    assert.equal((await store.getSettings()).backup.folder, missing);
    mkdirSync(path.join(missing, '.git'), { recursive: true });
    const omitted = await invoke(handleOabcBackupSettingsPost, store, {
      currentPassword: PASSWORD, enabled: true,
    });
    assert.equal(omitted.status, 409);
    assert.equal(omitted.body.code, 'checkout-refused');
    assert.equal(omitted.body.error, 'backup folder is inside a Git checkout');
    assert.equal(Object.hasOwn(omitted.body, 'folder'), false);
    assert.equal((await store.getSettings()).backup.folder, missing);
    const sensitivePaths = [missing, invalidFolder, checkoutFolder, base];
    for (const reply of [preview, invalid, refused, omitted]) {
      assertNoStructuredPathLeak(reply.body, `${reply.body.code} response body`, sensitivePaths);
    }
    for (const args of logs) {
      assertNoStructuredPathLeak(args, 'console log argument', sensitivePaths);
    }
  } finally {
    for (let index = 0; index < logMethods.length; index += 1) {
      mutableConsole[logMethods[index]] = savedLogs[index];
    }
  }
  const exported = JSON.parse(JSON.stringify(await store.exportBackup()));
  assert.equal(Object.hasOwn(exported.settings, 'backup'), false);
});

test('row 11 route: B2 lock first, explicit fields apply in lock order, stale credentials refused', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const { withOabcJobLock } = localRequire('./oabc-write') as typeof import('./oabc-write');
  const before = readFileSync(path.join(store.root, 'settings.json'), 'utf8');
  await withOabcJobLock(store.root, async () => {
    const busy = await invoke(handleOabcBackupSettingsPost, store, {
      currentPassword: PASSWORD, time: '04:00',
    });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, 'busy');
  });
  assert.equal(readFileSync(path.join(store.root, 'settings.json'), 'utf8'), before);
  const timeEdit = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, time: '05:00',
  });
  assert.equal(timeEdit.status, 200, JSON.stringify(timeEdit.body));
  const retentionEdit = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, retentionDays: 21,
  });
  assert.equal(retentionEdit.status, 200, JSON.stringify(retentionEdit.body));
  const stored = (await store.getSettings()).backup;
  assert.equal(stored.time, '05:00');
  assert.equal(stored.retentionDays, 21);
  assert.equal(stored.folder, folder);
  assert.equal(stored.enabled, true);
  const stale = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, time: '06:00',
  }, { runtime: makeRuntime(store, { proof: 'stale' }) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'OWNER_REAUTH_STALE');
  assert.equal((await store.getSettings()).backup.time, '05:00');
});

test('row 1 store: updateBackupSettings requires a1 whenever enabled:true is explicit', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const missing = await updateStore(store, { patch: { enabled: true } }, { roots });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 409);
    assert.equal(missing.code, 'folder-required');
  }
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  if (enabled.ok) {
    assert.equal(enabled.settings.enabled, true);
    assert.equal(enabled.settings.folder, folder);
    assert.equal(enabled.folder.state, 'ok');
  }
  const again = await updateStore(store, { patch: { enabled: true } }, { roots });
  assert.equal(again.ok, true, JSON.stringify(again));
  if (again.ok) assert.equal(again.folder.state, 'ok');
  assert.equal((await store.getSettings()).backup.folder, folder);
});

test('row 2 store: empty patch keeps stored backup settings without a1', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  const before = (await store.getSettings()).backup;
  const empty = await updateStore(store, { patch: {} }, { roots });
  assert.equal(empty.ok, true, JSON.stringify(empty));
  if (empty.ok) {
    assert.deepEqual(empty.settings, before);
    assert.equal(empty.folder.state, 'ok');
  }
});

test('row 3 store: explicit disable with an invalid unchanged folder bypasses a1 and roots', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  mkdirSync(path.join(folder, '.git'));
  const disabled = await updateStore(store, {
    patch: { enabled: false, folder },
  }, { resolveProtectedRoots: () => null });
  assert.equal(disabled.ok, true, JSON.stringify(disabled));
  if (disabled.ok) {
    assert.equal(disabled.settings.enabled, false);
    assert.equal(disabled.settings.folder, folder);
    assert.equal(disabled.folder.state, 'unavailable');
  }
  assert.equal((await store.getSettings()).backup.folder, folder);
});

test('row 4 store: full-object schedule edit resolves while enabled (finding 1)', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  mkdirSync(folder, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const current = await store.getSettings();
  const saved = await store.saveSettings({ backup: { ...current.backup, time: '04:30' } });
  assert.equal(saved.backup.time, '04:30');
  assert.equal(saved.backup.enabled, true);
  assert.equal(saved.backup.folder, folder);
  const edited = await updateStore(store, {
    patch: { time: '05:00', cadence: 'weekly', retentionDays: 30 },
  }, { resolveProtectedRoots: () => null });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  if (edited.ok) {
    assert.equal(edited.settings.enabled, true);
    assert.equal(edited.settings.folder, folder);
    assert.equal(edited.settings.time, '05:00');
    assert.equal(edited.settings.cadence, 'weekly');
    assert.equal(edited.settings.retentionDays, 30);
    assert.equal(edited.folder.state, 'unavailable');
  }
  const stored = (await store.getSettings()).backup;
  assert.equal(stored.enabled, true);
  assert.equal(stored.time, '05:00');
});

test('row 5 store: disabling cannot persist an unvalidated replacement folder (finding 2)', async () => {
  const { base, store } = await makeStore();
  const live = makeLiveEnvironment(base);
  const folder = path.join(live.storage, 'backup');
  const other = path.join(live.oneDrive, 'inside');
  mkdirSync(folder, { recursive: true });
  mkdirSync(other, { recursive: true });
  const enabled = await invoke(handleOabcBackupSettingsPost, store, {
    currentPassword: PASSWORD, enabled: true, folder,
  });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const current = await store.getSettings();
  const settingsFile = path.join(store.root, 'settings.json');
  const before = readFileSync(settingsFile, 'utf8');
  await assert.rejects(
    store.saveSettings({ backup: { ...current.backup, enabled: false, folder: other } }),
    /backup folder has not been accepted/,
  );
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  const roots = await syntheticRoots(base, [live.oneDrive]);
  const refused = await updateStore(store, {
    patch: { folder: other, enabled: false, time: '04:00' },
  }, { roots });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'folder-invalid');
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  const validOther = path.join(live.storage, 'valid-other');
  mkdirSync(validOther, { recursive: true });
  const accepted = await updateStore(store, {
    patch: { folder: validOther, enabled: false, time: '04:00' },
  }, { roots });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  if (accepted.ok) {
    assert.equal(accepted.settings.folder, validOther);
    assert.equal(accepted.settings.enabled, false);
    assert.equal(accepted.settings.time, '04:00');
    assert.equal(accepted.folder.state, 'ok');
  }
});

test('row 6 store: explicit folder:null clears, forces disabled and performs no folder I/O', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  const cleared = await updateStore(store, {
    patch: { folder: null, enabled: true, time: '04:00' },
  }, {
    resolveProtectedRoots: () => {
      throw new Error('folder I/O must not run');
    },
  });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  if (cleared.ok) {
    assert.equal(cleared.settings.folder, null);
    assert.equal(cleared.settings.enabled, false);
    assert.equal(cleared.settings.time, '04:00');
    assert.deepEqual(cleared.folder, { state: 'unset', folder: null, warnings: [] });
  }
  assert.equal(existsSync(folder), true);
});

test('row 7 store: explicit same-folder selection without disable runs a1; echoed disable does not', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  mkdirSync(path.join(folder, '.git'));
  const refused = await updateStore(store, { patch: { folder } }, { roots });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'checkout-refused');
  }
  assert.equal((await store.getSettings()).backup.enabled, true);
  const disabled = await updateStore(store, {
    patch: { folder, enabled: false },
  }, { resolveProtectedRoots: () => null });
  assert.equal(disabled.ok, true, JSON.stringify(disabled));
  if (disabled.ok) {
    assert.equal(disabled.settings.enabled, false);
    assert.equal(disabled.settings.folder, folder);
    assert.equal(disabled.folder.state, 'unavailable');
  }
});

test('row 8 store: invalid request is 400 and malformed stored settings are path-free 409', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const settingsFile = path.join(store.root, 'settings.json');
  const clean = readFileSync(settingsFile, 'utf8');
  const invalid = await updateStore(store, { patch: { time: '3:00' } }, { roots });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) {
    assert.equal(invalid.status, 400);
    assert.equal(invalid.code, 'INVALID_INPUT');
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), clean);
  const badConfirm = await updateStore(store, { patch: {}, confirmCreate: 'yes' }, { roots });
  assert.equal(badConfirm.ok, false);
  if (!badConfirm.ok) assert.equal(badConfirm.status, 400);
  const proof = await ownerProof(store);
  const raw = JSON.parse(clean) as Record<string, any>;
  raw.backup = {
    ...defaultBackupSettings(), extraSharedRoots: [path.join(base, 'SentinelRoot'), 7],
  };
  const tampered = JSON.stringify(raw, null, 2);
  fs.writeFileSync(settingsFile, tampered, 'utf8');
  const malformed = await store.updateBackupSettings({ patch: { time: '04:00' } }, {
    proof, sameDiskProbe: () => false, resolveProtectedRoots: () => roots,
  });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) {
    assert.equal(malformed.status, 409);
    assert.equal(malformed.code, 'backup-settings-invalid');
    assert.equal(malformed.reason, 'invalid-extra-shared-root');
    assert.equal(JSON.stringify(malformed).includes(base), false);
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), tampered);
});

test('row 9 store: extraSharedRoots changes gate retained enabled folder and allow disabled edits', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  const ownerRoot = path.join(base, 'storage');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  const settingsFile = path.join(store.root, 'settings.json');
  const before = readFileSync(settingsFile, 'utf8');
  const withOwnerRoot = await syntheticRoots(base, [ownerRoot]);
  const refused = await updateStore(store, {
    patch: { extraSharedRoots: [ownerRoot] },
  }, { roots: withOwnerRoot });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.status, 409);
    assert.equal(refused.code, 'folder-invalid');
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  assert.deepEqual((await store.getSettings()).backup.extraSharedRoots, []);
  const disabled = await updateStore(store, {
    patch: { extraSharedRoots: [ownerRoot], enabled: false },
  }, { resolveProtectedRoots: () => null });
  assert.equal(disabled.ok, true, JSON.stringify(disabled));
  if (disabled.ok) {
    assert.equal(disabled.settings.enabled, false);
    assert.equal(disabled.settings.folder, folder);
    assert.deepEqual(disabled.settings.extraSharedRoots, [ownerRoot]);
  }
});

test('row 10 store: missing folder needs confirmCreate then validates; same-disk fails closed', async () => {
  const { base, store } = await makeStore();
  const roots = await syntheticRoots(base);
  mkdirSync(path.join(base, 'storage'), { recursive: true });
  const missing = path.join(base, 'storage', 'missing', 'nested');
  const preview = await updateStore(store, {
    patch: { enabled: true, folder: missing },
  }, { roots });
  assert.equal(preview.ok, false);
  if (!preview.ok) {
    assert.equal(preview.status, 409);
    assert.equal(preview.code, 'folder-missing');
    assert.equal(preview.error, 'the backup folder does not exist');
    assert.equal(Object.hasOwn(preview, 'folder'), false);
    assert.equal(JSON.stringify(preview).includes(base), false);
    assert.equal(JSON.stringify(preview.error).includes(base), false);
  }
  assert.equal(existsSync(missing), false);
  assert.equal((await store.getSettings()).backup.folder, null);
  const sameDisk = await updateStore(store, {
    patch: { enabled: true, folder: missing }, confirmCreate: true,
  }, { roots, sameDiskProbe: () => true });
  assert.equal(sameDisk.ok, false);
  if (!sameDisk.ok) {
    assert.equal(sameDisk.status, 409);
    assert.equal(sameDisk.code, 'folder-invalid');
    assert.equal(sameDisk.reason, 'same-physical-disk');
    assert.equal(JSON.stringify(sameDisk).includes(base), false);
  }
  assert.equal((await store.getSettings()).backup.folder, null);
  const created = await updateStore(store, {
    patch: { enabled: true, folder: missing }, confirmCreate: true,
  }, { roots, sameDiskProbe: () => false });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (created.ok) {
    assert.equal(existsSync(missing), true);
    assert.equal(created.settings.enabled, true);
    assert.equal(created.settings.folder, missing);
    assert.equal(created.folder.state, 'ok');
    assert.deepEqual(created.folder.warnings, []);
  }
  const raw = JSON.parse(readFileSync(path.join(store.root, 'settings.json'), 'utf8'));
  assert.equal(raw.backup.folder, missing);
  const exported = JSON.parse(JSON.stringify(await store.exportBackup()));
  assert.equal(Object.hasOwn(exported.settings, 'backup'), false);
});

test('row 11 store: concurrent updates serialize, preflight recomputes, commit rechecks proof', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  const oldBase = (await store.getSettings()).backup;
  const [timeResult, retentionResult] = await Promise.all([
    updateStore(store, { patch: { time: '04:00' } }, { roots }),
    updateStore(store, { patch: { retentionDays: 21 } }, { roots }),
  ]);
  assert.equal(timeResult.ok, true, JSON.stringify(timeResult));
  assert.equal(retentionResult.ok, true, JSON.stringify(retentionResult));
  const combined = (await store.getSettings()).backup;
  assert.equal(combined.time, '04:00');
  assert.equal(combined.retentionDays, 21);
  assert.equal(combined.folder, folder);
  assert.equal(combined.enabled, true);
  const recomputed = await updateStore(store, {
    patch: { enabled: true },
  }, { roots, preflightBase: oldBase });
  assert.equal(recomputed.ok, true, JSON.stringify(recomputed));
  if (recomputed.ok) {
    assert.equal(recomputed.settings.time, '04:00');
    assert.equal(recomputed.settings.retentionDays, 21);
    assert.equal(recomputed.settings.folder, folder);
  }
  const staleProof = await store.updateBackupSettings({ patch: { time: '06:00' } }, {
    proof: { passwordHash: 'a'.repeat(128), passwordSalt: 'b'.repeat(32) },
    sameDiskProbe: () => false,
    resolveProtectedRoots: () => roots,
  });
  assert.equal(staleProof.ok, false);
  if (!staleProof.ok) {
    assert.equal(staleProof.status, 409);
    assert.equal(staleProof.code, 'OWNER_REAUTH_STALE');
  }
  assert.equal((await store.getSettings()).backup.time, '04:00');
});

test('row 11 store: receipt is bound to its base and rejected stale after an intervening edit', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  const baseSettings = (await store.getSettings()).backup;
  const receipt = await acceptCandidate({ ...baseSettings, time: '04:00' }, roots, baseSettings);
  await store.saveSettings({ backup: receipt.settings });
  assert.equal((await store.getSettings()).backup.time, '04:00');
  const intervening = await updateStore(store, { patch: { retentionDays: 21 } }, { roots });
  assert.equal(intervening.ok, true, JSON.stringify(intervening));
  const settingsFile = path.join(store.root, 'settings.json');
  const before = readFileSync(settingsFile, 'utf8');
  const storedBefore = (await store.getSettings()).backup;
  assert.equal(storedBefore.time, '04:00');
  assert.equal(storedBefore.retentionDays, 21);
  await assert.rejects(store.saveSettings({ backup: receipt.settings }), /stale/);
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  const stale = await updateStore(store, {
    patch: { enabled: true }, verified: receipt.settings,
  }, { roots });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.status, 409);
    assert.equal(stale.code, 'stale');
    assert.equal(Object.hasOwn(stale, 'settings'), false);
    assert.equal(JSON.stringify(stale).includes(folder), false);
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  const after = (await store.getSettings()).backup;
  assert.deepEqual(after, storedBefore);
  assert.equal(after.time, '04:00');
  assert.equal(after.retentionDays, 21);
});

test('row 11 store: first confirm with an old receipt rejects stale on the base after an intervening edit', async () => {
  const { base, store } = await makeStore();
  const folder = path.join(base, 'storage', 'backup');
  mkdirSync(folder, { recursive: true });
  const roots = await syntheticRoots(base);
  const enabled = await updateStore(store, { patch: { enabled: true, folder } }, { roots });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  const baseSettings = (await store.getSettings()).backup;
  const candidate = { ...baseSettings, time: '04:00', retentionDays: 21 };
  const oldReceipt = await acceptCandidate(candidate, roots, baseSettings);
  const intervening = await updateStore(store, { patch: { retentionDays: 21 } }, { roots });
  assert.equal(intervening.ok, true, JSON.stringify(intervening));
  const settingsFile = path.join(store.root, 'settings.json');
  const before = readFileSync(settingsFile, 'utf8');
  const storedBefore = (await store.getSettings()).backup;
  assert.equal(storedBefore.time, '03:00');
  assert.equal(storedBefore.retentionDays, 21);
  const patch = { enabled: true, time: '04:00', retentionDays: 21 };
  assert.deepEqual({ ...storedBefore, ...patch }, oldReceipt.settings);
  const stale = await updateStore(store, { patch, verified: oldReceipt.settings }, { roots });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.status, 409);
    assert.equal(stale.code, 'stale');
    assert.equal(stale.reason, 'stale');
    assert.equal(Object.hasOwn(stale, 'settings'), false);
    assert.equal(JSON.stringify(stale).includes(folder), false);
  }
  assert.equal(readFileSync(settingsFile, 'utf8'), before);
  assert.deepEqual((await store.getSettings()).backup, storedBefore);
  assert.equal((await store.getSettings()).backup.time, '03:00');
  assert.equal((await store.getSettings()).backup.retentionDays, 21);
});

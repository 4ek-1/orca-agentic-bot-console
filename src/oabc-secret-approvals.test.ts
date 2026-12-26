import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { CliRunner } from './adapters/orca-cli';
import {
  BACKUP_SECRET_SCANNER_REVISION,
  addSecretApproval,
  createSecretApproval,
  parseSecretApprovalStore,
  scanBotBackupHome,
  sha256Hex,
} from './oabc-backup';
import {
  createFeatureFlags,
  defaultFeatureFlags,
  type FeatureFlags,
} from './oabc-feature-flags';
import { acquireProcessLock } from './oabc-locks';
import { seedRulesStore } from './oabc-rules-store';
import {
  handleOabcSecretApprovalRoute,
  loadOabcSecretApprovals,
  saveOabcSecretApprovals,
  type OabcSecretApprovalRouteOptions,
} from './oabc-secret-approvals';
import {
  OABC_B2_JOB_LOCK_NAME,
  OABC_BUSY_TEXT,
  resolveOabcJobLockRoot,
  resolveOabcSecretApprovalsPath,
} from './oabc-write';
import type { ApiRouteContext } from './routes';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

const SECRET_VALUE = 'syntheticSecret12345';
const SECRET_LINE_TEXT = `line one\npassword:\n  ${SECRET_VALUE}\nline four\n`;
const SECRET_LINE_SHA256 = sha256Hex(`password:\n  ${SECRET_VALUE}`);

interface Fixture {
  readonly base: string;
  readonly dataDir: string;
  readonly botsRoot: string;
  readonly home: string;
}

async function createFixture(): Promise<Fixture> {
  const base = await createSuiteTempDir('secret-approvals-');
  const dataDir = path.join(base, 'data');
  const botsRoot = path.join(base, '.orca', 'bots');
  const home = path.join(botsRoot, 'FixtureBot');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { base, dataDir, botsRoot, home };
}

interface Credentials {
  passwordHash: string;
  passwordSalt: string;
}

interface ContextOptions {
  readonly loopbackDirect?: boolean;
  readonly credentials?: Credentials;
  readonly cliRunner?: CliRunner;
}

function createContext(fixture: Fixture, options: ContextOptions = {}) {
  const credentials = options.credentials ?? { passwordHash: 'hash-fixture', passwordSalt: 'salt-fixture' };
  const store = {
    root: fixture.dataDir,
    withSettingsMutationGuard: async (task: (guard: { read: () => Promise<Credentials> }) => Promise<unknown>) => {
      return task({ read: async () => ({ ...credentials }) });
    },
  };
  const cliRunner: CliRunner = options.cliRunner ?? (async () => ({
    stdout: JSON.stringify({
      bots: [{ id: 'bot_fixture', name: 'FixtureBot', agent: 'opencode', paused: false }],
    }),
    stderr: '',
  }));
  const ctx = {
    store,
    loopbackDirect: options.loopbackDirect ?? true,
    cliRunner,
    now: () => Date.UTC(2026, 11, 20, 8, 0, 0),
  } as unknown as ApiRouteContext;
  return { ctx, credentials };
}

function createVerifier(
  credentials: Credentials,
  calls: { count: number },
): OabcSecretApprovalRouteOptions['verifyOwnerReauth'] {
  return async (_ctx, body) => {
    calls.count += 1;
    if (!body || body.currentPassword !== 'fixture-password') return null;
    return { passwordHash: credentials.passwordHash, passwordSalt: credentials.passwordSalt };
  };
}

interface RunOptions {
  readonly flags?: FeatureFlags;
  readonly loopbackDirect?: boolean;
  readonly credentials?: Credentials;
  readonly verify?: OabcSecretApprovalRouteOptions['verifyOwnerReauth'];
}

async function runApproval(fixture: Fixture, body: unknown, options: RunOptions = {}) {
  const credentials = options.credentials ?? { passwordHash: 'hash-fixture', passwordSalt: 'salt-fixture' };
  const { ctx } = createContext(fixture, {
    credentials,
    ...(options.loopbackDirect === undefined ? {} : { loopbackDirect: options.loopbackDirect }),
  });
  const calls = { count: 0 };
  const verifyOwnerReauth = options.verify ?? createVerifier(credentials, calls);
  const flags = options.flags ?? createFeatureFlags({ rulesApply: true });
  const result = await handleOabcSecretApprovalRoute(ctx, body, {
    flags,
    verifyOwnerReauth,
    approvedBotsRoot: fixture.botsRoot,
    dataDir: fixture.dataDir,
    now: () => Date.UTC(2026, 11, 20, 8, 0, 0),
  });
  return { result, calls, credentials };
}

function approveBody(overrides: Record<string, unknown> = {}) {
  return {
    localBotId: 'bot_fixture',
    path: 'notes.md',
    lineNumbers: [2],
    action: 'approve',
    currentPassword: 'fixture-password',
    ...overrides,
  };
}

test('approval store stays empty until first save, creates oabc-write via path guard, and leaves rules seedable', async () => {
  const dataDir = await createSuiteTempDir('secret-approvals-store-');
  try {
    const writeDir = path.join(dataDir, 'oabc-write');
    assert.equal(existsSync(writeDir), false);
    const empty = await loadOabcSecretApprovals(dataDir);
    assert.equal(empty.ok, true);
    if (!empty.ok) return;
    assert.deepEqual(empty.store.approvals, []);
    assert.equal(existsSync(writeDir), false);
    const record = createSecretApproval({
      botId: 'bot_fixture',
      path: 'notes.md',
      lineSha256: SECRET_LINE_SHA256,
      approvedAt: '2026-12-20T08:00:00.000Z',
    });
    assert.equal(record.ok, true);
    if (!record.ok) return;
    const added = addSecretApproval(empty.store, {
      botId: 'bot_fixture',
      path: 'notes.md',
      lineSha256: record.value.lineSha256,
      approvedAt: '2026-12-20T08:00:00.000Z',
    });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    const saved = await saveOabcSecretApprovals(dataDir, added.value);
    assert.equal(saved.ok, true);
    assert.equal(existsSync(writeDir), true);
    const raw = readFileSync(resolveOabcSecretApprovalsPath(dataDir), 'utf8');
    assert.equal(raw.includes(SECRET_VALUE), false);
    assert.equal(raw.includes('password:'), false);
    const loaded = await loadOabcSecretApprovals(dataDir);
    assert.equal(loaded.ok, true);
    if (loaded.ok) {
      assert.equal(loaded.store.approvals.length, 1);
      assert.equal(loaded.store.approvals[0].botId, 'bot_fixture');
      assert.equal(loaded.store.approvals[0].path, 'notes.md');
      assert.equal(loaded.store.approvals[0].scannerRevision, BACKUP_SECRET_SCANNER_REVISION);
      assert.equal(loaded.store.approvals[0].lineSha256, SECRET_LINE_SHA256);
    }
    const seeded = await seedRulesStore({ dataDir });
    assert.equal(seeded.catalogSha256.length, 64);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('approval store fails closed when oabc-write is a file or a link', async () => {
  const dataDir = await createSuiteTempDir('secret-approvals-file-');
  try {
    writeFileSync(path.join(dataDir, 'oabc-write'), 'not a folder', 'utf8');
    const loaded = await loadOabcSecretApprovals(dataDir);
    assert.equal(loaded.ok, false);
    const saved = await saveOabcSecretApprovals(dataDir, { schemaVersion: 1, approvals: [] });
    assert.equal(saved.ok, false);
    assert.equal(existsSync(path.join(dataDir, 'oabc-write', 'secret-approvals.json')), false);
    assert.equal(readFileSync(path.join(dataDir, 'oabc-write'), 'utf8'), 'not a folder');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
  const linkedBase = await createSuiteTempDir('secret-approvals-link-');
  const outside = await createSuiteTempDir('secret-approvals-outside-');
  try {
    const linkPath = path.join(linkedBase, 'oabc-write');
    try {
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
      throw error;
    }
    const loaded = await loadOabcSecretApprovals(linkedBase);
    assert.equal(loaded.ok, false);
    const saved = await saveOabcSecretApprovals(linkedBase, { schemaVersion: 1, approvals: [] });
    assert.equal(saved.ok, false);
    assert.equal(existsSync(path.join(outside, 'secret-approvals.json')), false);
  } finally {
    try {
      rmdirSync(path.join(linkedBase, 'oabc-write'));
    } catch {
      // Best effort removal of the test link before cleaning its parent.
    }
    await cleanupSuiteTempDir(linkedBase);
    await cleanupSuiteTempDir(outside);
  }
});

test('route approves multiline matches by server hash, preserves unrelated edits, invalidates edits and revokes', async () => {
  const fixture = await createFixture();
  try {
    const notesPath = path.join(fixture.home, 'notes.md');
    writeFileSync(notesPath, SECRET_LINE_TEXT, 'utf8');
    const approve = await runApproval(fixture, approveBody({ lineNumbers: [2] }));
    assert.equal(approve.result?.status, 200);
    assert.equal(approve.result?.body?.ok, true);
    assert.equal(approve.result?.body?.action, 'approve');
    assert.equal(approve.result?.body?.localBotId, 'bot_fixture');
    assert.equal(approve.result?.body?.path, 'notes.md');
    assert.deepEqual(approve.result?.body?.lineNumbers, [2, 3]);
    const responseText = JSON.stringify(approve.result);
    assert.equal(responseText.includes(SECRET_VALUE), false);
    assert.equal(responseText.includes('password:'), false);
    const storedText = readFileSync(resolveOabcSecretApprovalsPath(fixture.dataDir), 'utf8');
    assert.equal(storedText.includes(SECRET_VALUE), false);
    assert.equal(storedText.includes('password:'), false);
    const parsedStore = parseSecretApprovalStore(JSON.parse(storedText));
    assert.equal(parsedStore.ok, true);
    if (!parsedStore.ok) return;
    assert.equal(parsedStore.value.approvals.length, 1);
    const record = parsedStore.value.approvals[0];
    assert.equal(record.botId, 'bot_fixture');
    assert.equal(record.path, 'notes.md');
    assert.equal(record.scannerRevision, BACKUP_SECRET_SCANNER_REVISION);
    assert.equal(record.lineSha256, SECRET_LINE_SHA256);
    assert.deepEqual(Object.keys(record).sort(), ['approvedAt', 'botId', 'lineSha256', 'path', 'scannerRevision']);
    const approvedScan = await scanBotBackupHome({
      homeRoot: fixture.home,
      botId: 'bot_fixture',
      botName: 'FixtureBot',
      approvals: parsedStore.value.approvals,
    });
    assert.equal(approvedScan.ok, true);
    if (approvedScan.ok) {
      const file = approvedScan.files.find((entry) => entry.path === 'notes.md');
      assert.ok(file);
      assert.deepEqual(file.secretLines, [2, 3]);
    }
    writeFileSync(notesPath, `edited first line\npassword:\n  ${SECRET_VALUE}\nline four\n`, 'utf8');
    const unrelatedScan = await scanBotBackupHome({
      homeRoot: fixture.home,
      botId: 'bot_fixture',
      botName: 'FixtureBot',
      approvals: parsedStore.value.approvals,
    });
    assert.equal(unrelatedScan.ok, true);
    if (unrelatedScan.ok) {
      assert.ok(unrelatedScan.files.some((entry) => entry.path === 'notes.md'));
    }
    writeFileSync(notesPath, 'line one\npassword:\n  syntheticSecret99999\nline four\n', 'utf8');
    const changedScan = await scanBotBackupHome({
      homeRoot: fixture.home,
      botId: 'bot_fixture',
      botName: 'FixtureBot',
      approvals: parsedStore.value.approvals,
    });
    assert.equal(changedScan.ok, true);
    if (changedScan.ok) {
      assert.equal(changedScan.files.some((entry) => entry.path === 'notes.md'), false);
      assert.ok(changedScan.omissions.some(
        (entry) => entry.path === 'notes.md' && entry.reason === 'unapproved-secret',
      ));
    }
    writeFileSync(notesPath, SECRET_LINE_TEXT, 'utf8');
    const revoke = await runApproval(fixture, approveBody({ lineNumbers: [2, 3], action: 'revoke' }));
    assert.equal(revoke.result?.status, 200);
    assert.equal(revoke.result?.body?.action, 'revoke');
    const afterRevoke = await loadOabcSecretApprovals(fixture.dataDir);
    assert.equal(afterRevoke.ok, true);
    if (afterRevoke.ok) assert.deepEqual(afterRevoke.store.approvals, []);
    const noMatch = await runApproval(fixture, approveBody({ lineNumbers: [2, 4] }));
    assert.equal(noMatch.result?.status, 400);
    assert.equal(noMatch.result?.body?.code, 'NO_SECRET_MATCH');
    const stillEmpty = await loadOabcSecretApprovals(fixture.dataDir);
    assert.equal(stillEmpty.ok, true);
    if (stillEmpty.ok) assert.deepEqual(stillEmpty.store.approvals, []);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('route is PC-only, needs one write flag, and requires fresh owner password proof', async () => {
  const fixture = await createFixture();
  try {
    writeFileSync(path.join(fixture.home, 'notes.md'), SECRET_LINE_TEXT, 'utf8');
    const body = approveBody({ lineNumbers: [2, 3] });
    const disabled = await runApproval(fixture, body, { flags: defaultFeatureFlags() });
    assert.equal(disabled.result?.status, 403);
    assert.equal(disabled.result?.body?.code, 'FEATURE_DISABLED');
    assert.equal(disabled.calls.count, 0);
    const unrelatedFlag = await runApproval(fixture, body, { flags: createFeatureFlags({ backupPurge: true }) });
    assert.equal(unrelatedFlag.result?.status, 403);
    assert.equal(unrelatedFlag.result?.body?.code, 'FEATURE_DISABLED');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    for (const flag of ['rulesApply', 'backupRestore', 'backupRun'] as const) {
      const enabled = await runApproval(
        fixture,
        approveBody({ lineNumbers: [] }),
        { flags: createFeatureFlags({ [flag]: true }) },
      );
      assert.equal(enabled.result?.status, 400, flag);
      assert.equal(enabled.result?.body?.code, 'INVALID_INPUT', flag);
    }
    const remote = await runApproval(fixture, body, { loopbackDirect: false });
    assert.equal(remote.result?.status, 403);
    assert.equal(remote.result?.body?.code, 'OABC_SECRET_APPROVAL_PC_ONLY');
    assert.equal(remote.calls.count, 0);
    const wrong = await runApproval(fixture, approveBody({ currentPassword: 'wrong-password' }));
    assert.equal(wrong.calls.count, 1);
    assert.equal(wrong.result, null);
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    const missingPassword = await runApproval(fixture, approveBody({ currentPassword: undefined }));
    assert.equal(missingPassword.result, null);
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    const stale = await runApproval(fixture, body, {
      verify: async () => ({ passwordHash: 'old-hash', passwordSalt: 'old-salt' }),
    });
    assert.equal(stale.result?.status, 409);
    assert.equal(stale.result?.body?.code, 'OWNER_REAUTH_STALE');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    const valid = await runApproval(fixture, body);
    assert.equal(valid.result?.status, 200);
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write', 'secret-approvals.json')), true);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('stored proof is rejected when credentials change before the settings guard', async () => {
  const fixture = await createFixture();
  try {
    writeFileSync(path.join(fixture.home, 'notes.md'), SECRET_LINE_TEXT, 'utf8');
    const credentials: Credentials = { passwordHash: 'hash-before', passwordSalt: 'salt-before' };
    const changed = await runApproval(fixture, approveBody(), {
      credentials,
      verify: async () => {
        const proof = { passwordHash: credentials.passwordHash, passwordSalt: credentials.passwordSalt };
        credentials.passwordHash = 'hash-after';
        credentials.passwordSalt = 'salt-after';
        return proof;
      },
    });
    assert.equal(changed.result?.status, 409);
    assert.equal(changed.result?.body?.code, 'OWNER_REAUTH_STALE');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('route rejects excluded paths, secret-like names, unsafe files and missing matches without writing', async () => {
  const fixture = await createFixture();
  try {
    writeFileSync(path.join(fixture.home, '.env'), 'SAFE=1\n', 'utf8');
    const excluded = await runApproval(fixture, approveBody({ path: '.env', lineNumbers: [1] }));
    assert.equal(excluded.result?.status, 400);
    assert.equal(excluded.result?.body?.code, 'PATH_NOT_ALLOWED');
    const token = `ghp_${'a'.repeat(30)}`;
    mkdirSync(path.join(fixture.home, 'data'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'data', `${token}.md`), `password:\n  ${SECRET_VALUE}\n`, 'utf8');
    const nameSecret = await runApproval(fixture, approveBody({ path: `data/${token}.md`, lineNumbers: [1, 2] }));
    assert.equal(nameSecret.result?.status, 400);
    assert.equal(nameSecret.result?.body?.code, 'NAME_SECRET');
    assert.equal(JSON.stringify(nameSecret.result).includes(token), false);
    const missing = await runApproval(fixture, approveBody({ path: 'missing.md', lineNumbers: [1] }));
    assert.equal(missing.result?.status, 404);
    assert.equal(missing.result?.body?.code, 'FILE_NOT_FOUND');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
    writeFileSync(path.join(fixture.home, 'binary.md'), Buffer.from([0xff, 0xfe, 0x00]));
    const binary = await runApproval(fixture, approveBody({ path: 'binary.md', lineNumbers: [1] }));
    assert.equal(binary.result?.status, 400);
    assert.equal(binary.result?.body?.code, 'FILE_NOT_TEXT');
    writeFileSync(path.join(fixture.home, 'plain.md'), 'nothing secret here\n', 'utf8');
    const noSecret = await runApproval(fixture, approveBody({ path: 'plain.md', lineNumbers: [1] }));
    assert.equal(noSecret.result?.status, 400);
    assert.equal(noSecret.result?.body?.code, 'NO_SECRET_MATCH');
    const unknownBot = await runApproval(fixture, approveBody({ localBotId: 'bot_missing', path: 'plain.md', lineNumbers: [1] }));
    assert.equal(unknownBot.result?.status, 404);
    assert.equal(unknownBot.result?.body?.code, 'BOT_NOT_RESOLVED');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('route refuses a linked bot file and leaves the store untouched', async () => {
  const fixture = await createFixture();
  try {
    const outside = path.join(fixture.base, 'outside.md');
    writeFileSync(outside, SECRET_LINE_TEXT, 'utf8');
    const linked = path.join(fixture.home, 'linked.md');
    try {
      linkSync(outside, linked);
    } catch (error) {
      try {
        symlinkSync(outside, linked, 'file');
      } catch (symlinkError) {
        if ((symlinkError as NodeJS.ErrnoException).code === 'EPERM') return;
        throw symlinkError;
      }
    }
    const result = await runApproval(fixture, approveBody({ path: 'linked.md' }));
    assert.equal(result.result?.status, 400);
    assert.equal(result.result?.body?.code, 'FILE_UNSAFE');
    assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('route fails closed when the approval folder is not usable', async () => {
  const fixture = await createFixture();
  try {
    writeFileSync(path.join(fixture.home, 'notes.md'), SECRET_LINE_TEXT, 'utf8');
    writeFileSync(path.join(fixture.dataDir, 'oabc-write'), 'not a folder', 'utf8');
    const result = await runApproval(fixture, approveBody({ lineNumbers: [2, 3] }));
    assert.equal(result.result?.status, 409);
    assert.equal(result.result?.body?.code, 'APPROVAL_STORE_UNAVAILABLE');
    assert.equal(readFileSync(path.join(fixture.dataDir, 'oabc-write'), 'utf8'), 'not a folder');
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('approve and revoke return busy with the store unchanged while the B2 job lock is held', async () => {
  const fixture = await createFixture();
  try {
    writeFileSync(path.join(fixture.home, 'notes.md'), SECRET_LINE_TEXT, 'utf8');
    const body = approveBody({ lineNumbers: [2, 3] });
    const approved = await runApproval(fixture, body);
    assert.equal(approved.result?.status, 200);
    const storePath = resolveOabcSecretApprovalsPath(fixture.dataDir);
    const before = readFileSync(storePath, 'utf8');
    const held = await acquireProcessLock({
      root: resolveOabcJobLockRoot(fixture.dataDir),
      name: OABC_B2_JOB_LOCK_NAME,
      kind: 'process',
      label: 'test-holder',
      timeoutMs: 0,
    });
    assert.equal(held.ok, true);
    if (!held.ok) return;
    try {
      const blockedApprove = await runApproval(fixture, body);
      assert.equal(blockedApprove.result?.status, 409);
      assert.deepEqual(blockedApprove.result?.body, {
        code: 'busy', locations: [], marker: null, text: OABC_BUSY_TEXT,
      });
      assert.equal(readFileSync(storePath, 'utf8'), before);
      const blockedRevoke = await runApproval(fixture, approveBody({ lineNumbers: [2, 3], action: 'revoke' }));
      assert.equal(blockedRevoke.result?.status, 409);
      assert.deepEqual(blockedRevoke.result?.body, {
        code: 'busy', locations: [], marker: null, text: OABC_BUSY_TEXT,
      });
      assert.equal(readFileSync(storePath, 'utf8'), before);
    } finally {
      const released = await held.lease.release();
      assert.equal(released.ok, true);
    }
    const revoke = await runApproval(fixture, approveBody({ lineNumbers: [2, 3], action: 'revoke' }));
    assert.equal(revoke.result?.status, 200);
    const after = await loadOabcSecretApprovals(fixture.dataDir);
    assert.equal(after.ok, true);
    if (after.ok) assert.deepEqual(after.store.approvals, []);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});
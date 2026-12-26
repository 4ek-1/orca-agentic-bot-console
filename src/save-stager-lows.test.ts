import assert from 'node:assert/strict';
import { saveProfileForFixture } from './store-test-support';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Server } from 'node:http';
import { createServerV2 } from './server-v2';
import {
  NativeStagerUnreapedError,
  NativeStagingFailedError,
  ProfileRollbackError,
  ProfileSaveNotStartedError,
  Store,
  defaultProfile,
} from './store';
import { createSuiteTempDir } from './test-temp-dirs';

const PASSWORD = 'P3-low-test-password-1';
const NEW_RULE = { id: 'low-new-rule', provider: '*', model: '*', effort: '*', reason: 'staged' };
const NOT_STARTED_MESSAGE = 'บันทึกโปรไฟล์ไม่สำเร็จ แต่โปรไฟล์เดิมและข้อมูล active ไม่ถูกเปลี่ยน';

async function tempStore(): Promise<Store> {
  const dir = await createSuiteTempDir('orca-save-stager-low-');
  const store = new Store(dir);
  await store.init();
  return store;
}

/** Every `.json` file byte, keyed by its path relative to the data root. */
async function captureJsonFiles(root: string): Promise<Map<string, Buffer>> {
  const captured = new Map<string, Buffer>();
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) {
        captured.set(path.relative(root, full), await fsp.readFile(full));
      }
    }
  };
  await walk(root);
  return captured;
}

function assertSameBytes(before: Map<string, Buffer>, after: Map<string, Buffer>, label: string): void {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), `${label}: same files`);
  for (const [name, bytes] of before) {
    assert.equal(Buffer.compare(after.get(name)!, bytes), 0, `${label}: ${name} keeps its exact bytes`);
  }
}

type StagerChild = ReturnType<typeof spawn>;

/**
 * Observe the captured child object's real exit. Never probe or signal a numeric
 * PID read from disk: that PID can belong to another process after reuse.
 */
function waitForChildExit(child: StagerChild, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(value);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

/**
 * Reap a leaked fixture through the ChildProcess object returned by the spawn
 * seam. The child stays identifiable even when it never wrote its PID marker, and
 * cleanup can never signal an unrelated process that reused a recorded PID.
 */
async function reapChild(child: StagerChild | null, label: string): Promise<void> {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone; the exit observation below is still authoritative.
  }
  assert.equal(await waitForChildExit(child, 5_000), true, `${label}: the fixture child was reaped`);
}

/**
 * Independent watchdog: a regression that leaves `init()` pending fails the test
 * instead of hanging the suite, and reaps the fixture before failing.
 */
function withTestWatchdog<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout: () => Promise<void>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void onTimeout()
        .catch(() => undefined)
        .then(() => reject(new Error(`${label}: watchdog fired after ${timeoutMs} ms`)));
    }, timeoutMs);
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function waitForFileGone(file: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fsp.lstat(file);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function startServer(store: Store): Promise<{ base: string; cookie: string; server: Server }> {
  const server = createServerV2(store, { publicDir: path.resolve('public') });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const setup = await fetch(`${base}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(setup.status, 200, await setup.text());
  const cookie = setup.headers.get('set-cookie');
  assert.ok(cookie, 'setup returns the PC session cookie');
  return { base, cookie: cookie.split(';')[0], server };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function postProfile(base: string, cookie: string, profile: unknown): Promise<Response> {
  return fetch(`${base}/api/profiles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(profile),
  });
}

async function recoveryFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.rollback-recovery')) found.push(path.relative(root, full));
    }
  };
  await walk(root);
  return found;
}

// ---------------------------------------------------------------------------
// Low 1: a native stager that never exits is bounded, killed and reported.
// ---------------------------------------------------------------------------

test('P3-low native stager timeout: hangs are bounded, the child is reaped, lock released and data untouched', async () => {
  const dir = await createSuiteTempDir('orca-stager-timeout-');
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  const legacySettings = {
    schemaVersion: 1,
    optionsPath: path.join(dir, 'options.json'),
    coordinatorProvider: 'claude',
    passwordHash: 'aa'.repeat(64),
    passwordSalt: 'bb'.repeat(16),
    server: { port: 3100 },
    desktop: { autoStart: true, minimizeToTray: true, autoCheckUpdates: true },
    globalBlocked: [],
  };
  await fsp.writeFile(path.join(dir, 'settings.json'), JSON.stringify(legacySettings));
  const before = await captureJsonFiles(dir);

  // Synthetic non-terminating stager: records its PID, then never exits on its
  // own even after stdin closes (only an external kill can end it).
  const marker = path.join(dir, 'hang-stager.pid');
  const script = path.join(dir, 'hang-stager.cjs');
  await fsp.writeFile(script, [
    "const fs = require('node:fs');",
    'fs.writeFileSync(process.argv[2], String(process.pid));',
    'process.stdin.resume();',
    "process.stdin.on('data', () => {});",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));

  // Capture the real ChildProcess through the store's spawn seam. The watchdog,
  // exit observation and final cleanup all use this object, never a PID from disk,
  // so the fixture is reaped even if it never gets to write its marker.
  let stagerChild: StagerChild | null = null;
  let stagerExited: Promise<boolean> | null = null;
  const store = new Store(dir, {
    nativeStager: { command: process.execPath, args: [script, marker] },
    nativeStagerTimeoutMs: 2_000,
    spawnNativeStager: ((command: string, args: string[], options: object) => {
      const child = spawn(command, args, options as Parameters<typeof spawn>[2]);
      stagerChild = child;
      stagerExited = waitForChildExit(child, 30_000);
      return child;
    }) as unknown as typeof spawn,
  });
  try {
    const startedAt = Date.now();
    const error = await withTestWatchdog(
      store.init().then(() => null, (caught: unknown) => caught),
      20_000,
      'native stager timeout',
      async () => reapChild(stagerChild, 'native stager timeout watchdog'),
    );
    const elapsed = Date.now() - startedAt;

    assert.ok(error instanceof NativeStagingFailedError, `bounded failure, got ${String(error)}`);
    assert.equal((error as NativeStagingFailedError).code, 'NATIVE_STAGING_FAILED');
    assert.ok(elapsed < 30_000, `startup returned after a bounded wait (${elapsed} ms)`);

    assert.ok(stagerChild, 'the spawn seam captured the stager ChildProcess');
    const child = stagerChild as StagerChild;
    assert.ok(typeof child.pid === 'number' && child.pid > 0, 'the stager actually ran');
    assert.equal(Number(await fsp.readFile(marker, 'utf8')), child.pid,
      'the marker belongs to the captured child');
    assert.equal(await stagerExited, true, 'the child exit was observed through the captured child object');
    assert.ok(child.exitCode !== null || child.signalCode !== null,
      'the captured child is no longer running');

    await assert.rejects(fsp.lstat(path.join(dir, 'settings.lock')), { code: 'ENOENT' },
      'settings.lock is released before the failure returns');
    await assert.rejects(fsp.lstat(path.join(dir, 'backups')), { code: 'ENOENT' },
      'no backup directory was created by this fixture');
    assertSameBytes(before, await captureJsonFiles(dir), 'timeout leaves the legacy data unchanged');
  } finally {
    await reapChild(stagerChild, 'native stager timeout cleanup');
  }
});

// ---------------------------------------------------------------------------
// Medium: a failed kill is not an exit; the lock stays held until exit.
// ---------------------------------------------------------------------------

class FakeUnkillableStager extends EventEmitter {
  readonly pid = 424_242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = Object.assign(new EventEmitter(), {
    end: () => undefined,
  });
  killAttempts = 0;
  exited = false;

  constructor() {
    super();
  }

  /** Emitted only after the Store has attached its listeners. */
  start(): void {
    process.nextTick(() => this.emit('spawn'));
  }

  /** Every signal delivery fails with EPERM and the process stays alive. */
  kill(): boolean {
    this.killAttempts += 1;
    this.emit('error', Object.assign(new Error('injected kill EPERM'), { code: 'EPERM' }));
    return false;
  }

  /** The fixture finally exits when the test reaps it. */
  finish(): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = 0;
    this.emit('exit', 0, null);
    this.emit('close', 0, null);
  }
}

test('P3-low native stager failed termination: lock is retained until the child really exits', async () => {
  const dir = await createSuiteTempDir('orca-stager-unkillable-');
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  const legacySettings = {
    schemaVersion: 1,
    optionsPath: path.join(dir, 'options.json'),
    coordinatorProvider: 'claude',
    passwordHash: 'aa'.repeat(64),
    passwordSalt: 'bb'.repeat(16),
    server: { port: 3100 },
    desktop: { autoStart: true, minimizeToTray: true, autoCheckUpdates: true },
    globalBlocked: [],
  };
  await fsp.writeFile(path.join(dir, 'settings.json'), JSON.stringify(legacySettings));
  const before = await captureJsonFiles(dir);
  const lockPath = path.join(dir, 'settings.lock');
  const fake = new FakeUnkillableStager();
  const store = new Store(dir, {
    nativeStager: { command: 'fake-stager', args: [] },
    nativeStagerTimeoutMs: 20,
    nativeStagerKillWaitMs: 300,
    nativeStagerKillRetryMs: 20,
    spawnNativeStager: (() => {
      fake.start();
      return fake;
    }) as never,
  });
  let error: unknown = null;
  try {
    error = await withTestWatchdog(
      store.init().then(() => null, (caught: unknown) => caught),
      20_000,
      'native stager failed termination',
      async () => fake.finish(),
    );

    assert.ok(error instanceof NativeStagingFailedError, `bounded failure, got ${String(error)}`);
    assert.equal((error as NativeStagingFailedError).code, 'NATIVE_STAGING_FAILED');
    assert.ok(error instanceof NativeStagerUnreapedError, `the failed termination is reported distinctly (got ${(error as Error)?.constructor?.name}: ${String(error)})`);
    assert.ok(fake.killAttempts > 0, 'the stager child was signalled at least once');
    assert.ok((error as NativeStagerUnreapedError).terminationFailures > 0,
      'the failed kill result was recorded instead of treated as an exit');
    await fsp.lstat(lockPath);
    assertSameBytes(before, await captureJsonFiles(dir), 'failed termination leaves the legacy data unchanged');
  } finally {
    fake.finish();
  }
  assert.equal(await waitForFileGone(lockPath, 5_000), true,
    'settings.lock is released only after the child really exited');
});

// ---------------------------------------------------------------------------
// Low 2: Save stopped before any write vs an incomplete rollback.
// ---------------------------------------------------------------------------

test('P3-low Save not started: a recovery-copy failure is distinct and changes no bytes', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Save not started', {}));
  await store.setActive(profile);
  const before = await captureJsonFiles(store.root);
  const originalWrite = (store as any).atomicWriteBytes;
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file).endsWith('.rollback-recovery')) {
      throw Object.assign(new Error('injected recovery copy failure'), { code: 'EIO' });
    }
    return originalWrite.call(store, file, data);
  };
  try {
    const error = await saveProfileForFixture(store, { ...profile, blocked: [NEW_RULE] })
      .then(() => null, (caught: unknown) => caught);
    assert.ok(error instanceof ProfileSaveNotStartedError, `distinct class, got ${String(error)}`);
    assert.equal((error as ProfileSaveNotStartedError).code, 'PROFILE_SAVE_NOT_STARTED');
    // Backward-compatible with the bounded store diagnostic, still a rollback class.
    assert.ok(error instanceof ProfileRollbackError);
    assert.equal((error as Error).message, 'PROFILE_ROLLBACK_FAILED');
    assert.equal((error as Error).message.includes(store.root), false, 'no path is exposed');
  } finally {
    (store as any).atomicWriteBytes = originalWrite;
  }
  assertSameBytes(before, await captureJsonFiles(store.root), 'not-started save');
  assert.deepEqual(await recoveryFiles(store.root), [],
    'the aborted stage leaves no recovery copy behind');
});

test('P3-low incomplete rollback: the partial case keeps the rollback class, not the not-started one', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('Rollback partial', {}));
  await store.setActive(profile);
  const profilesDir = path.join(store.root, 'profiles');
  const targetName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
  assert.ok(targetName);
  const targetFile = path.join(profilesDir, targetName!);
  const originalWrite = (store as any).atomicWriteBytes;
  const originalSetActive = store.setActive.bind(store);
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file) === targetFile && !String(data).includes(NEW_RULE.id)) {
      throw Object.assign(new Error('injected restore failure'), { code: 'EIO' });
    }
    return originalWrite.call(store, file, data);
  };
  store.setActive = async () => {
    throw new Error('injected active refresh failure');
  };
  try {
    const error = await saveProfileForFixture(store, { ...profile, blocked: [NEW_RULE] })
      .then(() => null, (caught: unknown) => caught);
    assert.ok(error instanceof ProfileRollbackError, `rollback reported, got ${String(error)}`);
    assert.equal(error instanceof ProfileSaveNotStartedError, false,
      'the partial rollback is not mislabelled as an untouched save');
    assert.equal((error as Error).message, 'PROFILE_ROLLBACK_FAILED');
  } finally {
    store.setActive = originalSetActive;
    (store as any).atomicWriteBytes = originalWrite;
  }
});

test('P3-low HTTP Save not started: the PC body says the profile was NOT changed', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('HTTP save not started', {}));
  await store.setActive(profile);
  const { base, cookie, server } = await startServer(store);
  const before = await captureJsonFiles(store.root);
  const originalWrite = (store as any).atomicWriteBytes;
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file).endsWith('.rollback-recovery')) {
      throw Object.assign(new Error('injected recovery copy failure'), { code: 'EIO' });
    }
    return originalWrite.call(store, file, data);
  };
  try {
    const response = await postProfile(base, cookie, { ...profile, ...{ expectedRevision: store.profileRevision(profile) }, blocked: [NEW_RULE] });
    const body = await response.json() as { error?: unknown; code?: unknown };
    assert.equal(response.status, 400);
    assert.equal(body.code, 'PROFILE_SAVE_NOT_STARTED');
    assert.equal(body.error, NOT_STARTED_MESSAGE);
    assert.equal(String(body.error).includes('ยังไม่มีการเขียนไฟล์'), false,
      'the PC message must not claim that no file was written');
  } finally {
    (store as any).atomicWriteBytes = originalWrite;
    await closeServer(server);
  }
  assertSameBytes(before, await captureJsonFiles(store.root), 'HTTP not-started save');
});

test('P3-low HTTP Save not started after the target sidecar was published keeps the unchanged-profile wording', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('HTTP staged target', {}));
  await store.setActive(profile);
  const profilesDir = path.join(store.root, 'profiles');
  const targetName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
  assert.ok(targetName);
  const targetFile = path.join(profilesDir, targetName!);
  const targetRecovery = `${targetFile}.rollback-recovery`;
  const activeRecovery = `${path.join(store.root, 'active-profile.json')}.rollback-recovery`;
  const targetBefore = await fsp.readFile(targetFile);
  const activeFile = path.join(store.root, 'active-profile.json');
  const activeBefore = await fsp.readFile(activeFile);
  const { base, cookie, server } = await startServer(store);
  const before = await captureJsonFiles(store.root);
  const originalWrite = (store as any).atomicWriteBytes;
  const originalRm = fsp.rm;
  let targetSidecarWrites = 0;
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file) === activeRecovery) {
      throw Object.assign(new Error('injected active recovery failure'), { code: 'EIO' });
    }
    if (String(file) === targetRecovery) targetSidecarWrites += 1;
    return originalWrite.call(store, file, data);
  };
  // The failure path cannot remove the already-published target sidecar.
  (fsp as any).rm = async (target: unknown, options?: unknown) => {
    if (String(target) === targetRecovery) {
      throw Object.assign(new Error('injected recovery cleanup failure'), { code: 'EACCES' });
    }
    return (originalRm as any)(target, options);
  };
  try {
    const response = await postProfile(base, cookie, { ...profile, ...{ expectedRevision: store.profileRevision(profile) }, blocked: [NEW_RULE] });
    const body = await response.json() as { error?: unknown; code?: unknown };
    assert.equal(response.status, 400);
    assert.equal(body.code, 'PROFILE_SAVE_NOT_STARTED');
    assert.equal(body.error, NOT_STARTED_MESSAGE);
    assert.equal(targetSidecarWrites, 1, 'the target sidecar was published before the active staging failed');
    assert.equal(Buffer.compare(await fsp.readFile(targetRecovery), targetBefore), 0,
      'the published target sidecar keeps the exact before-image');
    assert.equal(Buffer.compare(await fsp.readFile(targetFile), targetBefore), 0,
      'the existing profile file was not changed');
    assert.equal(Buffer.compare(await fsp.readFile(activeFile), activeBefore), 0,
      'the active data was not changed');
  } finally {
    (store as any).atomicWriteBytes = originalWrite;
    (fsp as any).rm = originalRm;
    await closeServer(server);
  }
  assert.deepEqual((await recoveryFiles(store.root)).sort(), [path.relative(store.root, targetRecovery)],
    'the unremovable target sidecar is the only residue');
  assertSameBytes(before, await captureJsonFiles(store.root), 'route not-started after target staging');
});

test('P3-low HTTP incomplete rollback: the PC body still warns the profile may be partly changed', async () => {
  const store = await tempStore();
  const profile = await saveProfileForFixture(store, defaultProfile('HTTP rollback partial', {}));
  await store.setActive(profile);
  const profilesDir = path.join(store.root, 'profiles');
  const targetName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
  assert.ok(targetName);
  const targetFile = path.join(profilesDir, targetName!);
  const { base, cookie, server } = await startServer(store);
  const originalWrite = (store as any).atomicWriteBytes;
  const originalSetActive = store.setActive.bind(store);
  (store as any).atomicWriteBytes = async (file: string, data: Buffer) => {
    if (String(file) === targetFile && !String(data).includes(NEW_RULE.id)) {
      throw Object.assign(new Error('injected restore failure'), { code: 'EIO' });
    }
    return originalWrite.call(store, file, data);
  };
  store.setActive = async () => {
    throw new Error('injected active refresh failure');
  };
  try {
    const response = await postProfile(base, cookie, { ...profile, ...{ expectedRevision: store.profileRevision(profile) }, blocked: [NEW_RULE] });
    const body = await response.json() as { error?: unknown; code?: unknown };
    assert.equal(response.status, 400);
    assert.equal(body.code, 'PROFILE_ROLLBACK_FAILED');
    assert.equal(body.error, 'บันทึกโปรไฟล์ไม่สำเร็จ และกู้คืนไฟล์เดิมไม่ครบ โปรไฟล์อาจถูกเปลี่ยนบางส่วน');
  } finally {
    store.setActive = originalSetActive;
    (store as any).atomicWriteBytes = originalWrite;
    await closeServer(server);
  }
});

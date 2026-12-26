// Windows filesystem evidence for the documented Save/backup recovery model.
//
// Every directory here is a synthetic suite temp directory. These tests never
// touch real data and never change machine policy: the case-sensitive probe asks
// `fsutil` only for the temp directory, and the symlink probe records `EPERM`
// instead of trying to enable Developer Mode or another privilege.
import { afterEach, test } from 'node:test';
import { saveProfileForFixture } from './store-test-support';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { Store, defaultProfile, ProfileRollbackRecoveryPendingError } from './store';
import type { Profile } from './types';
import {
  loadBackupModuleWithSyntheticAcl,
} from './oabc-backup-test-support';

const dirs: string[] = [];
const managedChildren: Array<{ child: ChildProcessWithoutNullStreams; label: string }> = [];
/**
 * Fixture directories cleanup must keep because a Save could not be confirmed
 * settled inside them. Removing such a directory would delete live storage under
 * a running write, so it is reported by the test that retains it and released
 * only once that Save has actually settled. The helper created these
 * directories through `createSuiteTempDir`, so they are still tracked by the
 * suite temp registry and removed when this process exits; retention never
 * becomes a suite temp leak.
 */
const retainedDirs = new Set<string>();

type ExitRecord = { code: number | null; signal: NodeJS.Signals | null };
type SetupResult = { ok: true } | { ok: false; reason: string };
type ExternalWriteEvidence = { writes: number; overlappingWrites: number };
type DrainOutcome<T> =
  | { status: 'settled'; value: T }
  | { status: 'failed'; error: unknown }
  | { status: 'unsettled'; error: unknown };

afterEach(async () => {
  const errors: string[] = [];
  // Children are torn down before any fixture directory is deleted, on every
  // path (pass, assertion failure, handshake timeout). Registration happens in
  // spawnManaged() immediately after spawn.
  try {
    await terminateManagedChildren();
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  const cleanup = await cleanupFixtures();
  errors.push(...cleanup.errors);
  if (errors.length > 0) throw new Error(`evidence cleanup failed: ${errors.join('; ')}`);
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps a fixture directory for an operator because a Save may still be inside it. */
function retainFixture(dir: string): void {
  retainedDirs.add(dir);
}

/** Allows fixture cleanup again once the Save inside the directory has settled. */
function releaseFixture(dir: string): void {
  retainedDirs.delete(dir);
  if (!dirs.includes(dir)) dirs.push(dir);
}

/**
 * The cleanup step every test goes through (the `afterEach` hook calls this).
 *
 * A retained directory is never removed: a timed-out drain only stops waiting, it
 * does not cancel the Save, so the directory may still receive writes and the
 * caller reports the path instead of deleting it.
 */
async function cleanupFixtures(): Promise<{ removed: string[]; retained: string[]; errors: string[] }> {
  const removed: string[] = [];
  const retained: string[] = [];
  const errors: string[] = [];
  await Promise.all(dirs.splice(0).map(async (dir) => {
    if (retainedDirs.has(dir)) {
      retained.push(dir);
      return;
    }
    try {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      removed.push(dir);
    } catch (error) {
      errors.push(`remove ${dir}: ${errorMessage(error)}`);
    }
  }));
  return { removed, retained, errors };
}

async function tmpDir(prefix: string): Promise<string> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  return dir;
}

/** Spawns a child and registers termination + exit confirmation immediately. */
function spawnManaged(label: string, script: string, args: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  managedChildren.push({ child, label });
  return child;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs = 15_000): Promise<ExitRecord> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`child did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      resolve({ code, signal });
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    function cleanup(): void {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
    }
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

/** Waits for one marker and returns the stdout seen by that waiter. */
function waitForOutput(child: ChildProcessWithoutNullStreams, marker: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`child did not print ${marker}; stdout=${stdout}; stderr=${stderr}`));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      stdout += chunk.toString('utf8');
      if (stdout.includes(marker)) {
        cleanup();
        resolve(stdout);
      }
    };
    const onError = (chunk: Buffer): void => { stderr += chunk.toString('utf8'); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      reject(new Error(`child exited before ${marker}: code=${code} signal=${signal}; stdout=${stdout}; stderr=${stderr}`));
    };
    function cleanup(): void {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onError);
      child.off('exit', onExit);
    }
    child.stdout.on('data', onData);
    child.stderr.on('data', onError);
    child.once('exit', onExit);
  });
}

/**
 * Marks a waiter's rejection as observed from the moment it is created. A
 * waiter that is abandoned by a later synchronous assertion or throw (for
 * example a `kill()` that reports `false`) would otherwise surface its timeout
 * as an unhandled rejection. Callers still await the original promise, so the
 * failure is reported normally; the pre-attached handler only makes sure the
 * rejection is never unobserved.
 */
function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

function watchExit(child: ChildProcessWithoutNullStreams, timeoutMs = 15_000): Promise<ExitRecord> {
  return observed(waitForExit(child, timeoutMs));
}

function watchOutput(child: ChildProcessWithoutNullStreams, marker: string, timeoutMs = 20_000): Promise<string> {
  return observed(waitForOutput(child, marker, timeoutMs));
}

/**
 * Sends one stdin line and settles the paired waiters as a single operation.
 *
 * The combined waiter is observed BEFORE the write: `stdin.write` can throw
 * synchronously (for example `ERR_STREAM_DESTROYED` once the child's stdin is
 * gone), and a caller that throws before awaiting would otherwise abandon the
 * combined promise so both waiter rejections surface as unhandled. A write that
 * fails later arrives as an `error` event on the stdin stream, which is recorded
 * here instead of becoming an uncaught exception, and re-raised once the waiters
 * have settled.
 */
async function sendLineAndAwait<T extends readonly Promise<unknown>[]>(
  child: ChildProcessWithoutNullStreams,
  line: string,
  waiters: T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const combined = observed(Promise.all(waiters));
  let streamError: unknown = null;
  const onStreamError = (error: unknown): void => { streamError ??= error; };
  child.stdin.on('error', onStreamError);
  let waitersSettled = false;
  try {
    child.stdin.write(line);
    const results = await combined;
    waitersSettled = true;
    if (streamError !== null) {
      throw new Error(`stdin write failed: ${errorMessage(streamError)}`);
    }
    return results as { [K in keyof T]: Awaited<T[K]> };
  } finally {
    // On the failure paths the listener stays attached for the rest of the
    // child's life: a dying child can still emit `error`, which must not crash
    // this process while the fixture is being torn down.
    if (waitersSettled) child.stdin.off('error', onStreamError);
  }
}

/**
 * Drains a Save that was started before a test returned.
 *
 * `withTimeout` rejects the wait without cancelling the Save, so a timeout says
 * nothing about the Save itself. When the deadline passes while the Save is
 * still unsettled, the fixture directory is retained (the caller reports the
 * path) so the cleanup hook cannot delete live storage under a running write;
 * `status: 'unsettled'` reports exactly that. A Save that settles with an error
 * is `'failed'`, which is safe to clean up because the write has finished.
 */
async function drainStartedSave<T>(
  savePromise: Promise<T>,
  isSettled: () => boolean,
  fixtureDir: string,
  timeoutMs: number,
): Promise<DrainOutcome<T>> {
  try {
    const value = await withTimeout(savePromise, timeoutMs, `the started Save did not settle within ${timeoutMs}ms`);
    // Tripwire for the ordering itself: the awaited promise has settled, so the
    // flag must be set by the time the cleanup hook can run.
    assert.equal(isSettled(), true, 'the started Save must settle before the fixture cleanup hook runs');
    return { status: 'settled', value };
  } catch (error) {
    if (!isSettled()) {
      retainFixture(fixtureDir);
      return { status: 'unsettled', error };
    }
    return { status: 'failed', error };
  }
}

function parseCount(output: string, pattern: RegExp, label: string): number {
  const match = output.match(pattern);
  assert.ok(match, `missing ${label} in child output: ${output}`);
  return Number(match[1]);
}

function assertRunning(child: ChildProcessWithoutNullStreams, reason: string): void {
  assert.equal(child.exitCode, null, `${reason}: child exited with code ${child.exitCode}`);
  assert.equal(child.signalCode, null, `${reason}: child was already terminated by ${child.signalCode}`);
}

/** Kills a checkpointed child and proves the expected signal ended it. */
async function killAndConfirm(child: ChildProcessWithoutNullStreams, expectedSignal: NodeJS.Signals): Promise<void> {
  assertRunning(child, 'checkpoint must keep the child alive');
  // The waiter is observed before `kill()`/its assertion: a failed kill claim
  // must not abandon the waiter's eventual timeout.
  const exitPromise = watchExit(child);
  const killed = child.kill('SIGKILL');
  assert.equal(killed, true, 'kill() must report that the checkpointed child was terminated');
  const exit = await exitPromise;
  assert.equal(exit.code, null, `killed child reported exit code ${exit.code}`);
  assert.equal(exit.signal, expectedSignal, `killed child reported signal ${exit.signal}, expected ${expectedSignal}`);
}

async function terminateManagedChildren(): Promise<void> {
  const errors: string[] = [];
  for (const { child, label } of managedChildren.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try {
      const exitPromise = watchExit(child);
      const killed = child.kill('SIGKILL');
      if (!killed && child.exitCode === null && child.signalCode === null) {
        throw new Error(`${label}: kill() returned false while the child was still running`);
      }
      await exitPromise;
    } catch (error) {
      errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join('; '));
}

function assertExternalWriteEvidence(evidence: ExternalWriteEvidence): void {
  assert.ok(evidence.writes > 0, `expected at least one external write, got ${evidence.writes}`);
  assert.ok(evidence.overlappingWrites > 0, `expected an external write during an in-flight Save, got ${evidence.overlappingWrites}`);
}

/** Writes a CommonJS child script under the synthetic temp root. */
async function writeChildScript(dir: string, name: string, body: string): Promise<string> {
  const script = path.join(dir, name);
  await fsp.writeFile(script, body, 'utf8');
  return script;
}

function profileWith(id: string, name: string): Profile {
  return {
    schemaVersion: 2,
    id,
    name,
    blocked: [],
    departments: {},
  };
}

/**
 * Enables case sensitivity on one synthetic directory without assuming English
 * `fsutil` output. The behavior proof is the wrong-case ENOENT assertion below.
 */
function tryEnableCaseSensitive(dir: string): SetupResult {
  try {
    execFileSync('fsutil', ['file', 'setCaseSensitiveInfo', dir, 'enable'], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return { ok: true };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { status?: number | null; signal?: NodeJS.Signals | null };
    if (failure.code === 'ENOENT') return { ok: false, reason: 'fsutil is not available on this machine' };
    if (failure.code === 'EPERM' || failure.code === 'EACCES') {
      return { ok: false, reason: `fsutil setup denied (${failure.code})` };
    }
    if (failure.status === 1) {
      return { ok: false, reason: 'fsutil reported the case-sensitive setup unsupported or denied (exit 1)' };
    }
    throw error;
  }
}

test('6a: per-directory case sensitivity is enabled on the temp dir only and Store round-trips there', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-case-');
  const setup = tryEnableCaseSensitive(dir);
  if (!setup.ok) {
    t.diagnostic(`case-sensitive directory not proven: ${setup.reason}`);
    t.skip('case-sensitive setup is unsupported or denied; recorded, not worked around');
    return;
  }

  // Prove the flag really changes name resolution, not just the attribute. This
  // check does not depend on the localized text (or success text) of fsutil.
  await fsp.writeFile(path.join(dir, 'CaseProbe.txt'), 'x', 'utf8');
  await assert.rejects(fsp.readFile(path.join(dir, 'caseprobe.txt')), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');

  const store = new Store(dir);
  await store.init();
  const saved = await saveProfileForFixture(store, profileWith('aaaaaaaa-1111-4111-8111-111111111111', 'Case Sensitive'));
  const listed = await store.listProfiles();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, saved.id);
  assert.equal(listed[0].name, 'Case Sensitive');
  t.diagnostic(`case-sensitive Store round-trip: id=${saved.id} file=${path.basename((await fsp.readdir(path.join(dir, 'profiles'))).find((name) => name.endsWith('.json')) ?? '')}`);
});

test('6b: a killed Save leaves the old bytes and the exact recovery sidecar, blocks the next Save until manual removal', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-save-crash-');
  const storeModule = path.join(__dirname, 'store.js');
  const supportModule = path.join(__dirname, 'store-test-support.js');
  const script = await writeChildScript(dir, 'save-crash-child.cjs', `
const fs = require('node:fs');
const fsp = fs.promises;
const { Store, defaultProfile } = require(${JSON.stringify(storeModule)});
const { saveProfileForFixture } = require(${JSON.stringify(supportModule)});
const dir = process.argv[2];
const originalRename = fsp.rename;
let armed = false;
let hung = false;
fsp.rename = async function (from, to) {
  if (armed && !hung && typeof to === 'string' && to.endsWith('.json') && String(from).endsWith('.tmp')) {
    hung = true;
    process.stdout.write('PAUSED\\n');
    // A real timer keeps this child alive at the checkpoint; an unresolved
    // promise alone would let Node exit normally.
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
  return originalRename.call(fsp, from, to);
};
(async () => {
  const store = new Store(dir);
  await store.init();
  const profile = defaultProfile('Crash Save', []);
  profile.id = 'bbbbbbbb-2222-4222-8222-222222222222';
  await saveProfileForFixture(store, profile);
  process.stdout.write('READY\\n');
  process.stdin.once('data', async () => {
    armed = true;
    await saveProfileForFixture(store, profile);
    process.stdout.write('DONE\\n');
  });
  process.stdin.resume();
})().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\\n');
  process.exitCode = 1;
});
`);
  const child = spawnManaged('save-crash-child', script, [dir]);
  await waitForOutput(child, 'READY');

  const profilesDir = path.join(dir, 'profiles');
  const jsonName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
  assert.ok(jsonName, 'base profile exists before the crash');
  const profileFile = path.join(profilesDir, jsonName);
  const baseBytes = await fsp.readFile(profileFile);

  const paused = watchOutput(child, 'PAUSED');
  child.stdin.write('go\n');
  await paused;
  await killAndConfirm(child, 'SIGKILL');

  // The live entry is still the exact pre-crash bytes; the forward rename never
  // happened. The pre-staged recovery copy is the same exact before-image.
  assert.deepEqual(await fsp.readFile(profileFile), baseBytes);
  t.diagnostic(`profiles after crash: ${(await fsp.readdir(profilesDir)).join(', ')}`);
  const sidecar = `${profileFile}.rollback-recovery`;
  assert.deepEqual(await fsp.readFile(sidecar), baseBytes);
  const orphanTemps = (await fsp.readdir(profilesDir)).filter((name) => name.endsWith('.tmp'));
  assert.equal(orphanTemps.length, 1, 'the killed writer leaves its unpublished temp behind');
  t.diagnostic(`crash evidence: live profile intact, sidecar=${path.basename(sidecar)} (${baseBytes.length} bytes), orphan temp=${orphanTemps[0]}`);

  const store = new Store(dir);
  await store.init();
  await assert.rejects(
    saveProfileForFixture(store, profileWith('bbbbbbbb-2222-4222-8222-222222222222', 'Refused')),
    (error: unknown) => error instanceof ProfileRollbackRecoveryPendingError
      && (error as Error).message === 'PROFILE_ROLLBACK_RECOVERY_PENDING',
  );

  // This is the documented manual-recovery state: an operator inspects and
  // removes the exact sidecar, then Save proceeds. Nothing auto-consumes it.
  await fsp.rm(sidecar, { force: true });
  const saved = await saveProfileForFixture(store, profileWith('bbbbbbbb-2222-4222-8222-222222222222', 'Recovered'));
  assert.equal(saved.name, 'Recovered');
  const listed = await store.listProfiles();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'Recovered');
  // The orphan temp is ignored by listing/Save; an operator removes it during
  // the same manual recovery pass once the exact before-image is resolved.
  for (const name of orphanTemps) await fsp.rm(path.join(profilesDir, name), { force: true });
  const leftovers = (await fsp.readdir(profilesDir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.rollback-recovery'));
  assert.deepEqual(leftovers, []);
});

test('6b: a killed backup staging write leaves only an unpublished .partial attempt and refuses to reuse it', { timeout: 90_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const root = await tmpDir('orca-fs-backup-crash-');
  const supportModule = path.join(__dirname, 'oabc-backup-test-support.js');
  const script = await writeChildScript(root, 'backup-crash-child.cjs', `
const fs = require('node:fs');
const path = require('node:path');
const fsp = fs.promises;
const { loadBackupModuleWithSyntheticAcl } = require(${JSON.stringify(supportModule)});
const backup = loadBackupModuleWithSyntheticAcl();
const root = process.argv[2];
const originalOpen = fsp.open;
let armed = false;
fsp.open = async function (file, flags, mode) {
  const handle = await originalOpen.call(fsp, file, flags, mode);
  if (armed && String(file).includes('.partial') && flags === 'wx') {
    armed = false;
    return {
      writeFile: async (data) => {
        const buffer = Buffer.from(data);
        await handle.writeFile(buffer.subarray(0, Math.min(buffer.length, 16)));
        process.stdout.write('PAUSED\\n');
        // A real timer keeps this child alive at the checkpoint.
        await new Promise((resolve) => setTimeout(resolve, 60_000));
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  }
  return handle;
};
(async () => {
  const volumeRoot = path.parse(root).root;
  const capability = await backup.validateBackupRoot({
    root,
    protectedRoots: {
      botHomes: [path.join(volumeRoot, 'orca-evidence-protected-bots')],
      install: [path.join(volumeRoot, 'orca-evidence-protected-install')],
      sharedOrSynced: [],
      checkout: [path.join(volumeRoot, 'orca-evidence-protected-checkout')],
    },
  });
  if (!capability.ok) throw new Error(capability.reason);
  armed = true;
  const result = await backup.createBackupSnapshot({
    capability: capability.capability,
    category: 'daily-bots',
    reason: 'synthetic crash recovery',
    files: [{ kind: 'markdown', path: 'notes/item.md', content: 'abcdefghijklmnopqrstuvwxyz' }],
    backupId: 'cccccccc3333444488889999aaaabbbb',
    slug: 'daily-bots',
    createdAt: '2026-12-12T00:00:00.000Z',
  });
  process.stdout.write(JSON.stringify(result) + '\\n');
})().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\\n');
  process.exitCode = 1;
});
`);
  const child = spawnManaged('backup-crash-child', script, [root]);
  await waitForOutput(child, 'PAUSED');
  await killAndConfirm(child, 'SIGKILL');

  const staging = path.join(root, '.staging');
  const attempts = (await fsp.readdir(staging)).filter((name) => name.endsWith('.partial'));
  assert.equal(attempts.length, 1, 'exactly one unpublished staging attempt remains');
  const partialPayload = path.join(staging, attempts[0], 'payload', 'notes', 'item.md');
  const partialBytes = await fsp.readFile(partialPayload);
  assert.equal(partialBytes.length, 16, 'the crash happened inside the payload write');
  const published = await fsp.readdir(path.join(root, 'daily-bots'));
  assert.deepEqual(published, [], 'no snapshot directory was published');
  t.diagnostic(`crash evidence: ${attempts[0]} holds a ${partialBytes.length}-byte payload, no published snapshot`);

  const backup = loadBackupModuleWithSyntheticAcl();
  const volumeRoot = path.parse(root).root;
  const capability = await backup.validateBackupRoot({
    root,
    protectedRoots: {
      botHomes: [path.join(volumeRoot, 'orca-evidence-protected-bots')],
      install: [path.join(volumeRoot, 'orca-evidence-protected-install')],
      sharedOrSynced: [],
      checkout: [path.join(volumeRoot, 'orca-evidence-protected-checkout')],
    },
  });
  assert.ok(capability.ok);
  const options = {
    capability: capability.capability,
    category: 'daily-bots' as const,
    reason: 'synthetic crash recovery',
    files: [{ kind: 'markdown' as const, path: 'notes/item.md', content: 'abcdefghijklmnopqrstuvwxyz' }],
    backupId: 'cccccccc3333444488889999aaaabbbb',
    slug: 'daily-bots',
    createdAt: '2026-12-12T00:00:00.000Z',
  };
  const refused = await backup.createBackupSnapshot(options);
  assert.equal(refused.ok, false);
  assert.equal((refused as { reason: string }).reason, 'staging-exists');

  // Documented manual recovery: inspect the stale attempt, remove it, retry.
  await fsp.rm(path.join(staging, attempts[0]), { recursive: true, force: true });
  const recovered = await backup.createBackupSnapshot(options);
  assert.equal(recovered.ok, true);
  const verified = await backup.verifySnapshotDirectory(capability.capability, (recovered as { directory: string }).directory);
  assert.equal(verified.manifest.backupId, options.backupId);
  t.diagnostic('manual recovery: removed the inspected .partial attempt, retry published and verified the snapshot');
});

test('6c: a real external write overlaps an in-flight Save and the result is inspected before any extra Save', { timeout: 90_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-concurrent-');
  const store = new Store(dir);
  await store.init();
  const id = 'dddddddd-3333-4333-8333-333333333333';
  await saveProfileForFixture(store, profileWith(id, 'Concurrent Profile'));
  const profilesDir = path.join(dir, 'profiles');
  const jsonName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
  assert.ok(jsonName);
  const profileFile = path.join(profilesDir, jsonName);

  const script = await writeChildScript(dir, 'external-writer-child.cjs', `
const fs = require('node:fs');
const path = require('node:path');
const dir = process.argv[2];
const name = process.argv[3];
const id = process.argv[4];
const target = path.join(dir, 'profiles', name);
let writes = 0;
function body(index) {
  return JSON.stringify({ schemaVersion: 2, id, name: 'External ' + index, blocked: [], departments: {} }, null, 2);
}
process.stdout.write('READY\\n');
process.stdin.on('data', async (chunk) => {
  const command = chunk.toString('utf8').trim();
  try {
    if (command === 'write') {
      await fs.promises.writeFile(target, body(writes));
      writes += 1;
      process.stdout.write('WROTE ' + writes + '\\n');
    } else if (command === 'stop') {
      process.stdout.write('STOPPED ' + writes + '\\n');
      process.exit(0);
    }
  } catch (error) {
    process.stderr.write(String(error && error.stack ? error.stack : error) + '\\n');
    process.exit(1);
  }
});
process.stdin.resume();
`);
  const child = spawnManaged('external-writer-child', script, [dir, jsonName, id]);
  await waitForOutput(child, 'READY');

  // Pause the real Store Save at its publication rename. The external child
  // then writes the live target while the Save is genuinely in flight.
  let releasePublish!: () => void;
  let markPublishReached!: () => void;
  const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
  const publishReached = new Promise<void>((resolve) => { markPublishReached = resolve; });
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      releasePublish();
    }
  };
  const originalRename = fsp.rename;
  (fsp as unknown as { rename: typeof fsp.rename }).rename = async (from, to) => {
    if (to === profileFile && String(from).endsWith('.tmp')) {
      markPublishReached();
      await publishGate;
    }
    return originalRename.call(fsp, from, to);
  };

  let saveSettled = false;
  const savePromise = saveProfileForFixture(store, profileWith(id, 'Concurrent Profile')).then(
    (profile) => { saveSettled = true; return profile; },
    (error) => { saveSettled = true; throw error; },
  );
  // The failure path is asserted/cleaned up below; mark the promise handled so a
  // checkpoint failure cannot surface as an unhandled rejection.
  savePromise.catch(() => undefined);
  const saveFinished = savePromise.then(() => 'settled' as const, () => 'settled' as const);

  let primaryError: unknown = null;
  try {
    const reached = await withTimeout(
      Promise.race([publishReached.then(() => 'reached' as const), saveFinished]),
      15_000,
      'Save did not reach its publication checkpoint',
    );
    assert.equal(reached, 'reached', 'Save settled before the external-write checkpoint');
    assert.equal(saveSettled, false, 'Save must still be in flight at the checkpoint');

    const [writerOutput] = await sendLineAndAwait(child, 'write\n', [watchOutput(child, 'WROTE')] as const);
    const writes = parseCount(writerOutput, /WROTE (\d+)/, 'WROTE count');
    assert.equal(saveSettled, false, 'the external write must overlap the still-in-flight Save');
    assertExternalWriteEvidence({ writes, overlappingWrites: 1 });

    release();
    const saved = await savePromise;
    assert.equal(saved.name, 'Concurrent Profile');

    // Inspect the settled result before any subsequent Save.
    const raw = await fsp.readFile(profileFile, 'utf8');
    const parsed = JSON.parse(raw) as Profile;
    assert.equal(parsed.id, id);
    assert.equal(parsed.name, 'Concurrent Profile');

    // The stop write and both waiters settle as one observed operation: a
    // synchronous write failure fails this step and still leaves no waiter
    // rejection unobserved.
    const [stoppedOutput, exit] = await sendLineAndAwait(child, 'stop\n', [watchOutput(child, 'STOPPED'), watchExit(child)] as const);
    assert.equal(exit.code, 0, `writer exited with code ${exit.code}`);
    assert.equal(exit.signal, null);
    const stoppedWrites = parseCount(stoppedOutput, /STOPPED (\d+)/, 'STOPPED count');
    assert.equal(stoppedWrites, writes, 'every reported external write was completed');
    assertExternalWriteEvidence({ writes: stoppedWrites, overlappingWrites: 1 });
    t.diagnostic(`external writer evidence: writes=${stoppedWrites}, overlappingWrites=1, Save result inspected before any extra Save`);
  } catch (error) {
    primaryError = error;
  } finally {
    // Release the publication gate first, then drain the started Save BEFORE
    // this test returns: `afterEach` removes the fixture after the body, and a
    // Save still paused (or resumed) at its publication rename must never see
    // its directory deleted underneath it. A failing assertion above therefore
    // still waits here instead of racing the cleanup.
    release();
    (fsp as unknown as { rename: typeof fsp.rename }).rename = originalRename;
    const drain = await drainStartedSave(savePromise, () => saveSettled, dir, 20_000);
    if (drain.status === 'unsettled') {
      // The Save is still inside the fixture: the directory is retained and
      // reported instead of being deleted, because a timed-out drain cannot
      // cancel the write.
      t.diagnostic(`retained fixture ${dir}: the started Save did not settle within the 20,000 ms drain deadline (${errorMessage(drain.error)})`);
    }
    if (drain.status !== 'settled') {
      if (primaryError === null) primaryError = drain.error;
      else t.diagnostic(`Save drain also failed after the primary failure: ${errorMessage(drain.error)}`);
    }
  }
  if (primaryError !== null) throw primaryError;

  const leftovers = (await fsp.readdir(profilesDir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.rollback-recovery'));
  assert.deepEqual(leftovers, []);
});

test('6c negative control: a fake writer that only reports STOPPED 0 fails the evidence assertion', { timeout: 30_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-concurrent-negative-');
  const script = await writeChildScript(dir, 'fake-writer-child.cjs', `
process.stdout.write('READY\\n');
process.stdin.on('data', () => {
  process.stdout.write('STOPPED 0\\n');
  process.exit(0);
});
process.stdin.resume();
`);
  const child = spawnManaged('fake-writer-child', script, []);
  await waitForOutput(child, 'READY');
  const [stoppedOutput, exit] = await sendLineAndAwait(child, 'stop\n', [watchOutput(child, 'STOPPED'), watchExit(child)] as const);
  assert.equal(exit.code, 0);
  const writes = parseCount(stoppedOutput, /STOPPED (\d+)/, 'STOPPED count');
  assert.equal(writes, 0);
  assert.throws(
    () => assertExternalWriteEvidence({ writes, overlappingWrites: 0 }),
    /expected at least one external write/,
  );
  t.diagnostic('negative control: the old fake STOPPED 0 writer is rejected');
});

test('6c failure control: the retired waiters leak an unhandled rejection when a child ignores stop, the paired waiters do not', { timeout: 90_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-waiters-control-');
  // The grandchild is the exact failure shape from the review: it prints READY,
  // then never answers `stop` and never exits on its own.
  await writeChildScript(dir, 'ignore-stop-child.cjs', `
process.stdout.write('READY\\n');
process.stdin.on('data', () => {});
process.stdin.resume();
`);
  const script = await writeChildScript(dir, 'waiter-control-child.cjs', `
const { spawn } = require('node:child_process');
const path = require('node:path');
const mode = process.argv[2];
const unhandled = [];
process.on('unhandledRejection', (reason) => {
  unhandled.push(reason && reason.message ? String(reason.message) : String(reason));
});
const child = spawn(process.execPath, [path.join(__dirname, 'ignore-stop-child.cjs')], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function waitForOutput(target, marker, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => { finish(); reject(new Error('OUTPUT_TIMEOUT')); }, timeoutMs);
    const onData = (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes(marker)) { finish(); resolve(stdout); }
    };
    const onExit = () => { finish(); reject(new Error('EXITED_BEFORE_' + marker)); };
    function finish() { clearTimeout(timer); target.stdout.off('data', onData); target.off('exit', onExit); }
    target.stdout.on('data', onData);
    target.once('exit', onExit);
  });
}
function waitForExit(target, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { finish(); reject(new Error(label + '_TIMEOUT')); }, timeoutMs);
    const onExit = (code, signal) => { finish(); resolve({ code, signal }); };
    function finish() { clearTimeout(timer); target.off('exit', onExit); }
    target.once('exit', onExit);
  });
}
(async () => {
  await waitForOutput(child, 'READY', 10_000);
  if (mode === 'sequential') {
    // The retired shape: the exit waiter rejects at 300 ms while the 1,200 ms
    // output waiter is awaited first, so nothing observes it.
    const exitPromise = waitForExit(child, 300, 'EXIT');
    const outputPromise = waitForOutput(child, 'STOPPED', 1200);
    child.stdin.write('stop\\n');
    let outputOutcome = 'resolved';
    try { await outputPromise; } catch (error) { outputOutcome = error.message; }
    let exitOutcome = 'resolved';
    try { await exitPromise; } catch (error) { exitOutcome = error.message; }
    await sleep(150);
    process.stdout.write('RESULT sequential output=' + outputOutcome + ' exit=' + exitOutcome + ' unhandled=' + JSON.stringify(unhandled) + '\\n');
  } else if (mode === 'combined') {
    // The fixed shape: both waiters are awaited together, so the first failure
    // is handled at once and the slower waiter is still observed.
    const exitPromise = waitForExit(child, 300, 'EXIT');
    const outputPromise = waitForOutput(child, 'STOPPED', 1200);
    const both = Promise.all([outputPromise, exitPromise]);
    child.stdin.write('stop\\n');
    let outcome = 'resolved';
    try { await both; } catch (error) { outcome = error.message; }
    await sleep(1300);
    process.stdout.write('RESULT combined outcome=' + outcome + ' unhandled=' + JSON.stringify(unhandled) + '\\n');
  } else if (mode === 'kill') {
    // A waiter created just before a synchronous assertion that throws is
    // abandoned exactly like the reviewed kill path; the pre-observed waiter is
    // the fix. Both time out against the still-running child.
    const abandoned = waitForExit(child, 300, 'ABANDONED_EXIT');
    void abandoned;
    const watched = waitForExit(child, 400, 'WATCHED_EXIT');
    watched.catch(() => undefined);
    try { throw new Error('kill() returned false'); } catch {}
    await sleep(700);
    process.stdout.write('RESULT kill unhandled=' + JSON.stringify(unhandled) + '\\n');
  } else {
    throw new Error('unknown mode ' + mode);
  }
  child.kill('SIGKILL');
  process.exit(0);
})().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\\n');
  child.kill('SIGKILL');
  process.exit(1);
});
`);
  const run = async (mode: string): Promise<string> => {
    const child = spawnManaged(`waiter-control-${mode}`, script, [mode]);
    const output = await waitForOutput(child, 'RESULT ', 60_000);
    const exit = await waitForExit(child);
    assert.equal(exit.code, 0, `${mode} control exited with code ${exit.code}; stderr output was not captured`);
    const line = output.split('\n').find((entry) => entry.startsWith(`RESULT ${mode} `));
    assert.ok(line, `${mode} control printed no result line: ${output}`);
    return line;
  };

  // Red: the reviewed sequential shape and the reviewed kill path each leave
  // exactly one unhandled exit-timeout rejection behind.
  const sequential = await run('sequential');
  assert.match(sequential, /output=OUTPUT_TIMEOUT exit=EXIT_TIMEOUT/, sequential);
  assert.match(sequential, /unhandled=\["EXIT_TIMEOUT"\]/, sequential);
  const kill = await run('kill');
  assert.match(kill, /unhandled=\["ABANDONED_EXIT_TIMEOUT"\]/, kill);

  // Green: awaiting both waiters together (and pre-observing the kill waiter)
  // leaves nothing unhandled, even after the slower waiter times out too.
  const combined = await run('combined');
  assert.match(combined, /outcome=EXIT_TIMEOUT/, combined);
  assert.match(combined, /unhandled=\[\]/, combined);
  t.diagnostic('waiter control: sequential=1 unhandled (EXIT_TIMEOUT), killed-path waiter=1 unhandled (ABANDONED_EXIT_TIMEOUT), combined=0 unhandled');
});

test('6c failure control: a throw from the stop write leaves the paired waiters observed, not unhandled', { timeout: 30_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const unhandled: string[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(errorMessage(reason)); };
  process.on('unhandledRejection', onUnhandled);
  const rejectAfter = (ms: number, message: string): Promise<never> =>
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error(message)), ms);
    });
  try {
    // The reviewed shape: the actual stop write throws synchronously, so the
    // combined waiter is never awaited. Without observing it before the write,
    // both waiter rejections below surface as unhandled once they time out.
    const child = { stdin: new EventEmitter() } as unknown as ChildProcessWithoutNullStreams;
    (child.stdin as unknown as { write: (line: string) => void }).write = () => {
      throw new Error('STDIN_WRITE_FAILED');
    };
    await assert.rejects(
      sendLineAndAwait(child, 'stop\n', [rejectAfter(30, 'STOPPED_TIMEOUT'), rejectAfter(60, 'EXIT_TIMEOUT')] as const),
      /STDIN_WRITE_FAILED/,
    );
    // Wait past both deadlines: the fixed shape hands every rejection to an
    // observer at creation time, so nothing is left unhandled.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.deepEqual(unhandled, [], 'a synchronous stop-write throw must not leave an unhandled rejection');
    t.diagnostic('write-throw control: the synchronous stop write failed and both waiter rejections stayed observed');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('6c failure control: removing the fixture while a publication-delayed Save is in flight fails it, draining first keeps it intact', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const id = 'abababab-6666-4666-8666-666666666666';

  /** Runs one Save that is paused at its publication rename until the gate opens. */
  const runDelayedSave = async (order: 'drain-then-cleanup' | 'remove-while-paused'): Promise<void> => {
    const dir = await tmpDir('orca-fs-drain-control-');
    const store = new Store(dir);
    await store.init();
    await saveProfileForFixture(store, profileWith(id, 'Drain Control'));
    const profilesDir = path.join(dir, 'profiles');
    const jsonName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
    assert.ok(jsonName, 'base profile exists before the delayed publication');
    const profileFile = path.join(profilesDir, jsonName);

    let releasePublish!: () => void;
    let markPublishReached!: () => void;
    const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
    const publishReached = new Promise<void>((resolve) => { markPublishReached = resolve; });
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        releasePublish();
      }
    };
    let fixtureAtResume: boolean | null = null;
    const originalRename = fsp.rename;
    (fsp as unknown as { rename: typeof fsp.rename }).rename = async (from, to) => {
      if (to === profileFile && String(from).endsWith('.tmp')) {
        markPublishReached();
        await publishGate;
        // Probed while the Save is resuming: did its fixture survive the wait?
        fixtureAtResume = existsSync(profileFile);
      }
      return originalRename.call(fsp, from, to);
    };

    let saveSettled = false;
    const savePromise = saveProfileForFixture(store, profileWith(id, 'Drain Control')).then(
      (profile) => { saveSettled = true; return profile; },
      (error) => { saveSettled = true; throw error; },
    );
    savePromise.catch(() => undefined);

    try {
      await withTimeout(publishReached, 15_000, 'Save did not reach its publication checkpoint');
      if (order === 'remove-while-paused') {
        // The reviewed cleanup order: the fixture is removed while the Save is
        // still paused at its publication rename, i.e. mid-Save.
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        assert.equal(saveSettled, false, 'the fixture is removed while the Save is still in flight');
        release();
        const outcome = await withTimeout(
          savePromise.then(() => 'saved' as const, () => 'failed' as const),
          20_000,
          'the Save did not settle after its fixture was removed',
        );
        assert.equal(fixtureAtResume, false, 'the resumed Save observes that its fixture is gone');
        assert.equal(outcome, 'failed', 'a Save whose fixture disappeared mid-flight must not report success');
        t.diagnostic('drain control: removing the fixture while Save was paused made the resumed Save fail');
        return;
      }
      // The fixed order: release, drain the Save, and only then let cleanup run.
      // The drain also protects the fixture: if the Save misses the deadline the
      // directory is retained rather than deleted under the running write.
      release();
      const drain = await drainStartedSave(savePromise, () => saveSettled, dir, 20_000);
      assert.equal(drain.status, 'settled', `the drained Save must settle: ${drain.status === 'settled' ? '' : errorMessage(drain.error)}`);
      assert.equal(saveSettled, true, 'the started Save is settled before cleanup runs');
      assert.equal(fixtureAtResume, true, 'the drained Save resumes against the intact fixture');
      t.diagnostic('drain control: the drained Save resumed against the intact fixture and settled before cleanup');
    } finally {
      release();
      (fsp as unknown as { rename: typeof fsp.rename }).rename = originalRename;
    }
  };

  await runDelayedSave('drain-then-cleanup');
  await runDelayedSave('remove-while-paused');
});

test('6c failure control: a Save that misses the drain deadline keeps its fixture so cleanup cannot delete it mid-write', { timeout: 90_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-drain-deadline-');
  const id = 'cdcdcdcd-7777-4777-8777-777777777777';
  const store = new Store(dir);
  await store.init();
  await saveProfileForFixture(store, profileWith(id, 'Drain Deadline'));
  const profilesDir = path.join(dir, 'profiles');
  const jsonName = (await fsp.readdir(profilesDir)).find((name) => name.endsWith('.json'));
  assert.ok(jsonName, 'base profile exists before the delayed publication');
  const profileFile = path.join(profilesDir, jsonName);

  let releasePublish!: () => void;
  let markPublishReached!: () => void;
  const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
  const publishReached = new Promise<void>((resolve) => { markPublishReached = resolve; });
  let fixtureAtResume: boolean | null = null;
  const originalRename = fsp.rename;
  (fsp as unknown as { rename: typeof fsp.rename }).rename = async (from, to) => {
    if (to === profileFile && String(from).endsWith('.tmp')) {
      markPublishReached();
      await publishGate;
      // Probed after the drain deadline passed and the gate opened, before the
      // publication rename: retention, not luck, must have kept this fixture.
      fixtureAtResume = existsSync(profileFile);
    }
    return originalRename.call(fsp, from, to);
  };

  let saveSettled = false;
  const savePromise = saveProfileForFixture(store, profileWith(id, 'Drain Deadline')).then(
    (profile) => { saveSettled = true; return profile; },
    (error) => { saveSettled = true; throw error; },
  );
  savePromise.catch(() => undefined);

  try {
    await withTimeout(publishReached, 15_000, 'Save did not reach its publication checkpoint');

    // Miss the drain deadline on purpose: the gate is still closed, so waiting
    // past the deadline cannot settle this Save.
    const drain = await drainStartedSave(savePromise, () => saveSettled, dir, 300);
    assert.equal(drain.status, 'unsettled', `the drain must time out while the gate is closed, got ${drain.status}`);
    assert.equal(retainedDirs.has(dir), true, 'a Save that misses the drain deadline retains its fixture');
    assert.equal(saveSettled, false, 'the Save is still in flight at the missed deadline');

    // Run the real cleanup step the afterEach hook runs. The retained directory
    // must survive it: deleting it would delete storage under a live write.
    const cleanup = await cleanupFixtures();
    assert.deepEqual(cleanup.retained, [dir], 'the cleanup step reports the retained fixture');
    assert.deepEqual(cleanup.removed, [], 'the cleanup step removes nothing while the Save is unsettled');
    assert.equal(existsSync(profileFile), true, 'the fixture survives the real cleanup step');

    // The retained Save resumes and finishes against its own intact fixture.
    releasePublish();
    const resumed = await withTimeout(savePromise, 20_000, 'the retained Save did not settle after the gate was released');
    assert.equal(resumed.name, 'Drain Deadline');
    assert.equal(fixtureAtResume, true, 'the retained Save resumed against the intact fixture');
    t.diagnostic('drain deadline control: the missed deadline retained the fixture, the cleanup step skipped it, and the resumed Save finished against it');
  } finally {
    releasePublish();
    (fsp as unknown as { rename: typeof fsp.rename }).rename = originalRename;
    // Only a settled Save may be cleaned up; an unsettled one keeps its fixture
    // retained for an operator instead of being deleted under the write.
    if (saveSettled) releaseFixture(dir);
  }
});

test('6d: file symlink creation is attempted without changing privileges; EPERM is recorded and links are never followed', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only evidence');
    return;
  }
  const dir = await tmpDir('orca-fs-symlink-');
  const outside = await tmpDir('orca-fs-symlink-outside-');
  const outsideFile = path.join(outside, 'Outside.json');
  const outsideProfile = profileWith('eeeeeeee-4444-4444-8444-444444444444', 'Outside Profile');
  await fsp.writeFile(outsideFile, JSON.stringify(outsideProfile, null, 2), 'utf8');

  const store = new Store(dir);
  await store.init();
  await saveProfileForFixture(store, profileWith('ffffffff-5555-4555-8555-555555555555', 'Link Base'));
  const linkPath = path.join(dir, 'profiles', 'Linked.json');
  try {
    await fsp.symlink(outsideFile, linkPath, 'file');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      t.diagnostic(`symlink evidence: ${code} without Developer Mode/elevation; link path was not exercised`);
      assert.equal((await fsp.readdir(path.join(dir, 'profiles'))).includes('Linked.json'), false);
      return;
    }
    throw error;
  }

  // If the rights allow it, the production listing must skip the link rather
  // than follow it to the outside file.
  const listed = await store.listProfiles();
  assert.deepEqual(listed.map((entry) => entry.id), ['ffffffff-5555-4555-8555-555555555555']);
  t.diagnostic('symlink evidence: file symlink created, Store.listProfiles skipped it');
});

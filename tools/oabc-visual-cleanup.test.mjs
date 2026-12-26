import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  childIsRunning,
  removeTempRoot,
  reportCleanupFailures,
  runExitCode,
  stopChild,
} from './oabc-visual-cleanup.mjs';
import { createSuiteTempDir } from './suite-temp-dirs.mjs';

// These checks are deterministic and never start Chrome, a server or any other
// process: fake child objects simulate a cooperative exit, an unresponsive
// process, a failing kill and a kill that returns false, and an injected remover
// simulates a failed or timed-out temporary-profile removal. They prove that an
// incomplete cleanup is reported as an error and that the runner's exit code is
// non-zero, while a normal cleanup still exits 0.

function fakeChild({ exitOnKill = true, killError = null, killResult = true, exitBeforeKillReturns = false, exitDuringWait = false } = {}) {
  const state = { exitCode: null, signalCode: null };
  const listeners = new Set();
  // Mirrors Node: a signalled child sets `signalCode`, an exited child sets
  // `exitCode`, and `childIsRunning` is false in both cases.
  const markExited = (signal = null) => {
    if (state.exitCode !== null || state.signalCode !== null) return false;
    if (signal) state.signalCode = signal;
    else state.exitCode = 0;
    return true;
  };
  const emitExit = (signal = null) => {
    if (markExited(signal)) for (const listener of listeners) listener(0, state.signalCode);
  };
  const child = {
    killCalls: [],
    pipesDestroyed: 0,
    unrefCalls: 0,
    get exitCode() { return state.exitCode; },
    get signalCode() { return state.signalCode; },
    once(event, listener) {
      if (event === 'exit') listeners.add(listener);
      return child;
    },
    kill(signal) {
      child.killCalls.push(signal ?? 'SIGTERM');
      if (killError) throw killError;
      // `exitBeforeKillReturns` simulates the race where the process exits
      // between the `childIsRunning` check and the kill call.
      if (exitOnKill) emitExit(signal ?? 'SIGTERM');
      else if (exitBeforeKillReturns) markExited();
      else if (exitDuringWait) queueMicrotask(() => emitExit());
      return killResult;
    },
    stdout: { destroy() { child.pipesDestroyed += 1; } },
    stderr: { destroy() { child.pipesDestroyed += 1; } },
    unref() { child.unrefCalls += 1; },
  };
  return child;
}

test('stopChild reports no error and releases stdio when the child exits', async () => {
  const child = fakeChild();
  assert.equal(childIsRunning(child), true);
  const errors = await stopChild(child, { timeoutMs: 200, killGraceMs: 50, label: 'fake server' });
  assert.deepEqual(errors, []);
  assert.equal(childIsRunning(child), false);
  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(child.pipesDestroyed, 2);
  assert.equal(child.unrefCalls, 0);
});

test('stopChild reports a child that ignores both kill signals', async () => {
  const child = fakeChild({ exitOnKill: false });
  const errors = await stopChild(child, { timeoutMs: 20, killGraceMs: 20, label: 'headless Chrome' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /headless Chrome: still running 40 ms after the shutdown deadline/);
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL']);
  assert.equal(child.pipesDestroyed, 2, 'pipes are released even when the child survives');
  assert.equal(child.unrefCalls, 1, 'a surviving child is unreferenced so it cannot hold the event loop');
});

test('stopChild reports failed kill calls instead of ignoring them', async () => {
  const child = fakeChild({ exitOnKill: false, killError: new Error('EPERM: operation not permitted') });
  const errors = await stopChild(child, { timeoutMs: 20, killGraceMs: 20, label: 'temporary fixture server' });
  assert.equal(errors.length, 3);
  assert.match(errors[0], /graceful kill failed \(EPERM: operation not permitted\)/);
  assert.match(errors[1], /forced kill failed \(EPERM: operation not permitted\)/);
  assert.match(errors[2], /still running 40 ms after the shutdown deadline/);
});

test('stopChild reports a false kill result even when the child exits during the wait', async () => {
  const child = fakeChild({ exitOnKill: false, killResult: false, exitDuringWait: true });
  const errors = await stopChild(child, { timeoutMs: 200, killGraceMs: 50, label: 'temporary fixture server' });
  assert.deepEqual(errors, ['temporary fixture server: graceful kill failed (kill() returned false)']);
  assert.equal(childIsRunning(child), false, 'the child did exit during the wait, so the error is not the survival check');
  assert.deepEqual(child.killCalls, ['SIGTERM'], 'no forced kill is attempted once the child reports exit');
  assert.equal(child.pipesDestroyed, 2);
  assert.equal(child.unrefCalls, 0);
});

test('stopChild treats a false kill result for an already exited child as already gone', async () => {
  const child = fakeChild({ exitOnKill: false, killResult: false, exitBeforeKillReturns: true });
  const errors = await stopChild(child, { timeoutMs: 200, killGraceMs: 50, label: 'headless Chrome' });
  assert.deepEqual(errors, []);
  assert.deepEqual(child.killCalls, ['SIGTERM']);
});

test('stopChild is a no-op for a missing or already exited child', async () => {
  assert.deepEqual(await stopChild(null), []);
  const exited = fakeChild();
  exited.kill();
  assert.deepEqual(await stopChild(exited), []);
  assert.deepEqual(exited.killCalls, ['SIGTERM'], 'an exited child is not killed again');
});

test('stopChild treats ESRCH as an already-gone process', async () => {
  const child = fakeChild({ exitOnKill: false, killError: Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }) });
  const errors = await stopChild(child, { timeoutMs: 20, killGraceMs: 20, label: 'headless Chrome' });
  assert.deepEqual(errors, []);
  assert.deepEqual(child.killCalls, ['SIGTERM'], 'no forced kill is attempted for a process that is already gone');
});

test('removeTempRoot removes a real temporary directory without errors', async () => {
  const root = await createSuiteTempDir('oabc-visual-cleanup-test-');
  await mkdir(path.join(root, 'chrome-profile'), { recursive: true });
  await writeFile(path.join(root, 'chrome-profile', 'DevToolsActivePort'), '1\n');
  const errors = await removeTempRoot(root, { timeoutMs: 5000 });
  assert.deepEqual(errors, []);
  assert.equal(existsSync(root), false);
});

test('removeTempRoot reports a failed removal', async () => {
  const errors = await removeTempRoot('ignored-by-injected-remover', {
    timeoutMs: 5000,
    remove: async () => { throw new Error('EBUSY: resource busy or locked'); },
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /temporary profile: removal failed \(EBUSY: resource busy or locked\)/);
});

test('removeTempRoot reports a removal timeout', async () => {
  const errors = await removeTempRoot('ignored-by-injected-remover', {
    timeoutMs: 20,
    remove: () => new Promise(() => {}),
  });
  assert.deepEqual(errors, ['temporary profile: removal did not finish within 20 ms']);
});

test('reportCleanupFailures prints every cleanup error and nothing on success', () => {
  const lines = [];
  reportCleanupFailures([], (line) => lines.push(line));
  assert.deepEqual(lines, []);

  reportCleanupFailures(['headless Chrome: still running'], (line) => lines.push(line));
  const output = lines.join('');
  assert.match(output, /cleanup incomplete \(1 error\); the run cannot be reported as successful/);
  assert.match(output, /headless Chrome: still running/);
  assert.match(output, /leftover process may still hold the temporary profile/);
});

test('runExitCode only reports success for a completed run with a clean cleanup', () => {
  assert.equal(runExitCode({ completed: true, cleanupErrors: [] }), 0);
  assert.equal(runExitCode({ completed: true, checkFailure: new Error('check failed'), cleanupErrors: [] }), 1);
  assert.equal(runExitCode({ completed: true, cleanupErrors: ['headless Chrome: still running'] }), 1);
  assert.equal(runExitCode({ completed: false, cleanupErrors: [] }), 1);
});

test('a simulated cleanup failure leaves the temporary file behind, proving the error is real', async () => {
  const root = await createSuiteTempDir('oabc-visual-cleanup-test-');
  await writeFile(path.join(root, 'keep.txt'), 'locked');
  const errors = await removeTempRoot(root, {
    timeoutMs: 5000,
    remove: async () => { throw new Error('EBUSY'); },
  });
  assert.equal(errors.length, 1);
  assert.equal(await readFile(path.join(root, 'keep.txt'), 'utf8'), 'locked');
  await removeTempRoot(root, { timeoutMs: 5000 });
  assert.equal(existsSync(root), false);
});

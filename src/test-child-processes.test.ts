import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  closeFixtureResources,
  closeFixtureServer,
  stopTestChild,
  testChildExitedBeforeStop,
  trackTestChild,
} from './test-child-processes-test-support';
import {
  cleanupSuiteTempDirs,
  createSuiteTempDir,
  diagnosticErrorCode,
} from './test-temp-dirs';

after(async () => {
  await cleanupSuiteTempDirs();
});

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ code: child.exitCode, timedOut: true });
    }, timeoutMs);
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
  });
}

function assertOwnProcessAlive(child: ChildProcess): void {
  assert.ok(child.pid, 'the test decoy must have a pid');
  let alive = true;
  try {
    process.kill(child.pid!, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, true, 'the independent test decoy must survive');
  assert.equal(child.exitCode, null, 'the decoy has no exit code');
  assert.equal(child.signalCode, null, 'the decoy has no signal code');
}

/** Keeps a real child process alive long enough for a stop attempt, then ends on its own. */
function finiteNodeChild(extraArgs: string[] = []): ChildProcess {
  return spawn(process.execPath, [
    '-e',
    'setTimeout(() => process.exit(0), 30000);',
    ...extraArgs,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function startNestedRunner(fixture: string): { child: ChildProcess; output: () => string } {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, ['--test', fixture], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: childEnv,
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += String(chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { output += String(chunk); });
  return { child, output: () => output };
}

test('a normal child is stopped through its handle with one SIGKILL and memoized', async () => {
  const child = trackTestChild(finiteNodeChild());
  const originalKill = child.kill.bind(child);
  const signals: Array<string | number | undefined> = [];
  (child as unknown as { kill: (signal?: string | number) => boolean }).kill = (signal) => {
    signals.push(signal);
    return originalKill(signal as never);
  };
  try {
    const first = await stopTestChild(child);
    assert.deepEqual(first, { stopped: true, exited: true });
    assert.ok(signals.length === 1 && signals[0] === 'SIGKILL', 'only one force kill through the original handle');
    const second = await stopTestChild(child);
    assert.deepEqual(second, first, 'the memoized result is shared');
    assert.equal(signals.length, 1, 'a repeated stop sends nothing');
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'the child really exited');
    assert.equal(testChildExitedBeforeStop(child), false, 'a stop-driven exit is not unexpected');
  } finally {
    if (child.exitCode === null && child.signalCode === null) originalKill('SIGKILL');
  }
});

test('an already exited child sends zero kills', async () => {
  const child = trackTestChild(spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore', windowsHide: true,
  }));
  await waitForExit(child, 20_000);
  assert.equal(testChildExitedBeforeStop(child), true, 'the exit arrived before any stop request');
  let killCalls = 0;
  (child as unknown as { kill: (signal?: string | number) => boolean }).kill = () => {
    killCalls += 1;
    return false;
  };
  const result = await stopTestChild(child);
  assert.deepEqual(result, { stopped: true, exited: true });
  assert.equal(killCalls, 0, 'an exit already delivered is never signalled');
  assert.equal(testChildExitedBeforeStop(child), true, 'the early exit remains recorded after the stop');
});

test('closeFixtureResources fails an unexpected early Chrome exit at the fixture boundary', async () => {
  const child = trackTestChild(spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore', windowsHide: true,
  }));
  await waitForExit(child, 20_000);
  assert.equal(testChildExitedBeforeStop(child), true, 'the child exited before teardown');
  const result = await closeFixtureResources({ chromeChild: child });
  assert.equal(result.chromeStopped, true, 'the already exited child needs no kill');
  assert.deepEqual(result.failures, ['headless Chrome exited unexpectedly before teardown']);
});

test('an unconfirmed live main fails the stop instead of claiming success', async () => {
  const child = trackTestChild(finiteNodeChild());
  const originalKill = child.kill.bind(child);
  (child as unknown as { kill: (signal?: string | number) => boolean }).kill = () => true;
  try {
    const result = await stopTestChild(child);
    assert.deepEqual(result, { stopped: false, exited: false },
      'a live child whose kill does nothing must not be reported stopped');
    assert.equal(child.exitCode, null, 'the main process was not actually stopped');
  } finally {
    (child as unknown as { kill: (signal?: string | number) => boolean }).kill = originalKill as never;
    try { originalKill('SIGKILL'); } catch { /* already gone */ }
    await waitForExit(child, 10_000);
  }
});

test('a pending exit on a stopped Windows main passes ESRCH and a reused-number decoy survives',
  { skip: process.platform !== 'win32' }, async () => {
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', 'orca-reuse-decoy'], {
      stdio: 'ignore', windowsHide: true,
    });
    const child = trackTestChild(finiteNodeChild());
    // Suppress this test's exit listener so the helper sees the exit event as
    // pending after the OS has ended the process. Point the exposed pid at the
    // decoy to model a reused process number.
    child.removeAllListeners('exit');
    Object.defineProperty(child, 'pid', { value: decoy.pid, configurable: true });
    try {
      assertOwnProcessAlive(decoy);
      const result = await stopTestChild(child);
      assert.deepEqual(result, { stopped: true, exited: false },
        'the held-handle ESRCH check passes a pending exit without waiting for Node');
      assertOwnProcessAlive(decoy);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      try { decoy.kill('SIGKILL'); } catch { /* already gone */ }
      await waitForExit(decoy, 10_000);
    }
  });

test('a reused process number never kills an independent decoy', async () => {
  const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', 'orca-reuse-decoy'], {
    stdio: 'ignore', windowsHide: true,
  });
  const child = trackTestChild(spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore', windowsHide: true,
  }));
  try {
    await waitForExit(child, 20_000);
    Object.defineProperty(child, 'pid', { value: decoy.pid, configurable: true });
    const result = await stopTestChild(child);
    assert.deepEqual(result, { stopped: true, exited: true });
    assertOwnProcessAlive(decoy);
  } finally {
    try { decoy.kill('SIGKILL'); } catch { /* already gone */ }
    await waitForExit(decoy, 10_000);
  }
});

test('a failed browser stop still closes the server and lets the file exit with a summary', async () => {
  const dir = await createSuiteTempDir('orca-teardown-');
  const fixtureFile = path.join(dir, 'teardown.test.cjs');
  const readyFile = path.join(dir, 'ready.json');
  const childPidFile = path.join(dir, 'child.pid');
  const reportFile = path.join(dir, 'report.json');
  const supportPath = path.resolve(__dirname, 'test-child-processes-test-support.js');
  writeFileSync(fixtureFile, [
    "const { after, test } = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const { createServer } = require('node:http');",
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    `const support = require(${JSON.stringify(supportPath)});`,
    'const server = createServer((req, res) => { res.writeHead(200); res.end("ok"); });',
    "const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000);'], {",
    "  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,",
    '});',
    'support.trackTestChild(child);',
    `writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));`,
    'const originalKill = child.kill.bind(child);',
    'child.kill = () => true;',
    "test('injected assertion failure after the fixture connected', async () => {",
    '  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));',
    `  writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ pid: child.pid }));`,
    "  assert.fail('injected assertion failure after the fixture connected');",
    '});',
    'after(async () => {',
    '  const report = { aliveBeforeRelease: null, chromeStopped: null, failures: [], listeningAfter: null };',
    '  report.aliveBeforeRelease = child.exitCode === null && child.signalCode === null;',
    '  const { failures, chromeStopped } = await support.closeFixtureResources({ chromeChild: child, server });',
    '  report.chromeStopped = chromeStopped;',
    '  report.failures = failures;',
    '  report.listeningAfter = server.listening;',
    "  const exited = new Promise((resolve) => child.once('exit', resolve));",
    "  originalKill('SIGKILL');",
    '  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 250))]);',
    `  writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report));`,
    "  process.stderr.write('FIXTURE_SERVER_CLOSED\\n');",
    '  if (failures.length) throw new Error(failures.join("; "));',
    '});',
  ].join('\n'), 'utf8');
  const run = startNestedRunner(fixtureFile);
  const result = await waitForExit(run.child, 90_000);
  try {
    assert.equal(result.timedOut, false, 'the file must exit even when the browser stop fails');
    assert.notEqual(result.code, 0, 'the injected assertion and failed stop must fail the file');
    assert.ok(run.output().includes('injected assertion failure after the fixture connected'));
    assert.ok(run.output().includes('headless Chrome did not exit'),
      `the unconfirmed stop must be reported:\n${run.output()}`);
    assert.match(run.output(), /^ℹ fail [1-9]/m, 'the runner must print its summary');
    assert.match(run.output(), /FIXTURE_SERVER_CLOSED/, 'the fixture server was closed after the failed stop');
    const report = JSON.parse(readFileSync(reportFile, 'utf8')) as {
      aliveBeforeRelease: boolean; chromeStopped: boolean; failures: string[]; listeningAfter: boolean;
    };
    assert.equal(report.aliveBeforeRelease, true, 'the child was alive before the stop attempt');
    assert.equal(report.chromeStopped, false, 'the unconfirmed stop is reported as not stopped');
    assert.deepEqual(report.failures, ['headless Chrome did not exit']);
    assert.equal(report.listeningAfter, false, 'the fixture server must be closed');
    assert.ok(Number(readFileSync(childPidFile, 'utf8')) > 0);
  } finally {
    if (result.timedOut) {
      try { run.child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
});

test('closeFixtureServer reports a server that does not finish closing within the bound', async () => {
  const fakeServer = {
    listening: true,
    close() { /* never calls the callback */ },
    closeAllConnections() {},
  };
  const failures = await closeFixtureServer(fakeServer as never, { timeoutMs: 25 });
  assert.deepEqual(failures, ['fixture HTTP server still listening after the shutdown deadline']);
});

test('diagnostic codes are bounded to the allowlist', () => {
  for (const code of ['ENOENT', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EIO']) {
    assert.equal(diagnosticErrorCode({ code }), code, `the allowlisted code ${code} must survive`);
  }
  assert.equal(diagnosticErrorCode({ code: 'ERR_SYNTHETIC' }), 'UNKNOWN');
  assert.equal(diagnosticErrorCode({ code: 42 }), 'UNKNOWN');
  assert.equal(diagnosticErrorCode({ code: 'C:\\synthetic\\profile' }), 'UNKNOWN');
  assert.equal(diagnosticErrorCode({ code: '/synthetic/profile' }), 'UNKNOWN');
  assert.equal(diagnosticErrorCode(new Error('synthetic failure')), 'UNKNOWN');
  assert.equal(diagnosticErrorCode(undefined), 'UNKNOWN');
});

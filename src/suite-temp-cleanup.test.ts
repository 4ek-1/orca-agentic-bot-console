import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SUITE_TEMP_RUN_ID,
  getSuiteTempRoot,
  cleanupSuiteTempDir,
  cleanupSuiteTempDirs,
  createSuiteTempDir,
  listSuiteTempDirEntries,
} from './test-temp-dirs';

after(async () => {
  await cleanupSuiteTempDirs();
});

async function waitForRemoval(dir: string): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      await stat(dir);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

test('suite temp dirs are removed when a test exits without running its cleanup', async () => {
  const root = getSuiteTempRoot();
  const helper = path.join(__dirname, 'test-temp-dirs.js');
  const script = [
    `const { createSuiteTempDir } = require(${JSON.stringify(helper)});`,
    `createSuiteTempDir('oabc-suite-check-exit-').then((dir) => { console.log(dir); process.exit(0); });`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    env: { ...process.env, OABC_SUITE_TEMP_ROOT: root, OABC_SUITE_TEMP_RUN_ID: SUITE_TEMP_RUN_ID },
  });
  assert.equal(result.status, 0, `the child must exit cleanly: ${result.stderr}`);
  const dir = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  assert.ok(dir, 'the child must report the directory it created');
  assert.ok(dir.startsWith(getSuiteTempRoot()), 'the directory must be inside this run root');
  assert.equal(await waitForRemoval(dir), true, `the process-exit cleanup must remove ${dir}`);

  const leftovers = (await listSuiteTempDirEntries())
    .filter((entry) => path.basename(entry).startsWith('oabc-suite-check-exit-'));
  assert.deepEqual(leftovers, [], `suite temp dirs left behind: ${leftovers.join(', ')}`);
});

test('the suite temp-dir check lists a leaked directory created by this run', async () => {
  const leaked = await createSuiteTempDir('oabc-suite-check-manual-');
  try {
    const found = await listSuiteTempDirEntries();
    assert.ok(found.includes(leaked), `the check must list ${leaked}; found ${found.join(', ')}`);
  } finally {
    await cleanupSuiteTempDir(leaked);
  }
});

const repoRoot = path.resolve(__dirname, '..');
const suiteTempModuleUrl = pathToFileURL(path.join(repoRoot, 'tools', 'suite-temp-dirs.mjs')).href;
const testTempDirsHelper = path.join(__dirname, 'test-temp-dirs.js');

function cleanSuiteEnv(tempRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMP: tempRoot,
    TEMP: tempRoot,
    TMPDIR: tempRoot,
  };
  delete env.OABC_SUITE_TEMP_ROOT;
  delete env.OABC_SUITE_TEMP_RUN_ID;
  delete env.OABC_SUITE_TEMP_OWNER_TOKEN;
  delete env.OABC_SUITE_TEMP_JOURNAL;
  delete env.OABC_SUITE_TEMP_WRAPPER;
  return env;
}

function runReaper(tempRoot: string): { status: number | null; stderr: string; stdout: string } {
  const script = `process.stderr.on('error', () => {}); import(${JSON.stringify(suiteTempModuleUrl)}).then((module) => module.reapOldSuiteRoots(), () => { process.exitCode = 1; });`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env: cleanSuiteEnv(tempRoot),
    timeout: 30_000,
    windowsHide: true,
  });
  return { status: result.status, stderr: result.stderr || '', stdout: result.stdout || '' };
}

function writeMarkedRoot(
  tempRoot: string,
  runId: string,
  { old = true, markerRunId = runId, token = 'a'.repeat(32), alias = false } = {},
): string {
  const root = path.join(tempRoot, `orca-suite-${runId}${alias ? '.old' : ''}`);
  mkdirSync(root);
  const marker = path.join(root, '.orca-suite-owner');
  writeFileSync(marker, `${markerRunId}\n${token}\nwrapper\n`);
  writeFileSync(path.join(root, 'payload.txt'), 'owned test payload');
  if (old) {
    const when = new Date(Date.now() - 48 * 60 * 60_000);
    utimesSync(root, when, when);
    utimesSync(marker, when, when);
  }
  return root;
}

const windowsReaperSkip = process.platform !== 'win32' ? 'reapOldSuiteRoots runs only on Windows' : false;

test('reapOldSuiteRoots removes old marked roots and resumes both interrupted aliases', { skip: windowsReaperSkip }, async () => {
  const tempRoot = await createSuiteTempDir('reap-clean-');
  const oldRun = '00000000000000a1';
  const resumedRun = '00000000000000a2';
  const emptyAliasRun = '00000000000000a3';
  const nonemptyAliasRun = '00000000000000a4';
  const freshRun = '00000000000000a5';
  const unmarkedRun = '00000000000000a6';
  const mismatchRun = '00000000000000a7';
  const linkedRun = '00000000000000a8';
  const oldRoot = writeMarkedRoot(tempRoot, oldRun);
  const resumedAlias = writeMarkedRoot(tempRoot, resumedRun, { alias: true });
  const emptyAlias = path.join(tempRoot, `orca-suite-${emptyAliasRun}.old`);
  mkdirSync(emptyAlias);
  const nonemptyAlias = path.join(tempRoot, `orca-suite-${nonemptyAliasRun}.old`);
  mkdirSync(nonemptyAlias);
  writeFileSync(path.join(nonemptyAlias, 'keep.txt'), 'unmarked alias stays');
  const freshRoot = writeMarkedRoot(tempRoot, freshRun, { old: false });
  const unmarkedRoot = path.join(tempRoot, `orca-suite-${unmarkedRun}`);
  mkdirSync(unmarkedRoot);
  writeFileSync(path.join(unmarkedRoot, 'keep.txt'), 'unmarked root stays');
  const oldWhen = new Date(Date.now() - 48 * 60 * 60_000);
  utimesSync(unmarkedRoot, oldWhen, oldWhen);
  const mismatchRoot = writeMarkedRoot(tempRoot, mismatchRun, { markerRunId: '00000000000000ff' });
  const linkTarget = await createSuiteTempDir('reap-link-target-');
  writeFileSync(path.join(linkTarget, 'target.txt'), 'target stays');
  const linkedRoot = path.join(tempRoot, `orca-suite-${linkedRun}`);
  symlinkSync(linkTarget, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const result = runReaper(tempRoot);
    assert.equal(result.status, 0, `the reaper must exit cleanly: ${result.stderr}`);
    assert.equal(result.stderr, '', 'eligible and skipped roots need no warning');
    assert.equal(existsSync(oldRoot), false, 'the old marked root is renamed and removed');
    assert.equal(existsSync(resumedAlias), false, 'a marked .old root resumes deletion');
    assert.equal(existsSync(emptyAlias), false, 'an empty unmarked .old alias is finished with rmdir');
    assert.equal(existsSync(nonemptyAlias), true, 'a nonempty unmarked alias is kept');
    assert.equal(existsSync(freshRoot), true, 'a marked root younger than 24 h is kept');
    assert.equal(existsSync(unmarkedRoot), true, 'an unmarked root is kept');
    assert.equal(existsSync(mismatchRoot), true, 'a marker for another run id is not trusted');
    assert.equal(existsSync(linkedRoot), true, 'a linked root is refused');
    assert.equal(readFileSync(path.join(linkTarget, 'target.txt'), 'utf8'), 'target stays',
      'a junction target is never traversed');
  } finally {
    try { rmdirSync(linkedRoot); } catch { /* already removed */ }
    await cleanupSuiteTempDir(tempRoot);
    await cleanupSuiteTempDir(linkTarget);
  }
});

test('reapOldSuiteRoots warns and leaves a locked old root or occupied alias, then reaps after release', { skip: windowsReaperSkip }, async () => {
  const tempRoot = await createSuiteTempDir('reap-locked-');
  const lockedRun = '00000000000000b1';
  const occupiedRun = '00000000000000b2';
  const lockedRoot = writeMarkedRoot(tempRoot, lockedRun);
  const heldPath = path.join(lockedRoot, 'payload.txt');
  const heldFd = openSync(heldPath, 'r');
  const occupiedRoot = writeMarkedRoot(tempRoot, occupiedRun);
  const occupiedAlias = path.join(tempRoot, `orca-suite-${occupiedRun}.old`);
  mkdirSync(occupiedAlias);
  writeFileSync(path.join(occupiedAlias, 'other.txt'), 'occupied');
  try {
    const first = runReaper(tempRoot);
    assert.equal(first.status, 0, 'retention warnings never fail the pass');
    assert.match(first.stderr,
      new RegExp(`suite temporary directory retained: (?:ENOENT|EPERM|EBUSY|ETIMEDOUT|EACCES|EEXIST|ENOTEMPTY|EIO|UNKNOWN) run ${lockedRun} entry orca-suite-${lockedRun}`),
      'a locked old root warns with an allowlisted code, run ID and relative entry');
    assert.match(first.stderr, new RegExp(`run ${occupiedRun} entry orca-suite-${occupiedRun}`),
      'an occupied alias warns for the base root');
    assert.equal(existsSync(lockedRoot), true, 'the locked old root stays');
    assert.equal(readFileSync(heldPath, 'utf8'), 'owned test payload');
    assert.equal(existsSync(occupiedRoot), true, 'the base root with an occupied alias stays');
    assert.equal(readFileSync(path.join(occupiedAlias, 'other.txt'), 'utf8'), 'occupied');
    closeSync(heldFd);
    // Free the occupied alias so the next pass can rename the base root.
    await rm(occupiedAlias, { recursive: true, force: true });
    const second = runReaper(tempRoot);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(existsSync(lockedRoot), false, 'the unlocked old root is reaped on a later pass');
    assert.equal(existsSync(occupiedRoot), false, 'the base root is reaped once the alias is free');
  } finally {
    try { closeSync(heldFd); } catch { /* already closed */ }
    await cleanupSuiteTempDir(tempRoot);
  }
});

test('reapOldSuiteRoots leaves an old standalone MJS root alone', { skip: windowsReaperSkip }, async () => {
  const tempRoot = await createSuiteTempDir('reap-standalone-');
  const creatorScript = [
    `import fs from 'node:fs';`,
    `import path from 'node:path';`,
    `const module = await import(${JSON.stringify(suiteTempModuleUrl)});`,
    `const root = module.getSuiteTempRoot();`,
    `process.removeAllListeners('exit');`,
    `fs.writeFileSync(path.join(root, 'payload.txt'), 'standalone MJS root stays');`,
    `const marker = fs.readFileSync(path.join(root, '.orca-suite-owner'), 'utf8');`,
    `fs.writeSync(1, JSON.stringify({ root, marker }));`,
  ].join('\n');
  // Only the wrapper flag is inherited: a real direct creator must still write
  // standalone two-line provenance, so the stale pass cannot reap its root.
  const creator = spawnSync(process.execPath, ['--input-type=module', '--eval', creatorScript], {
    encoding: 'utf8',
    env: { ...cleanSuiteEnv(tempRoot), OABC_SUITE_TEMP_WRAPPER: '1' },
    timeout: 30_000,
    windowsHide: true,
  });
  try {
    assert.equal(creator.status, 0, `the standalone creator must succeed: ${creator.stderr}`);
    const created = JSON.parse((creator.stdout || '').trim()) as { root: string; marker: string };
    const runId = path.basename(created.root).replace(/^orca-suite-/, '');
    assert.equal(path.dirname(created.root), tempRoot, 'the standalone creator must create a direct root');
    const markerLines = created.marker.split('\n');
    assert.equal(markerLines.length, 3, 'a direct creator always writes two provenance lines plus final newline');
    assert.equal(markerLines[0], runId, 'the marker starts with the run id');
    assert.match(markerLines[1], /^[A-Za-z0-9_-]{16,128}$/, 'the second line is the owner token');
    assert.equal(markerLines[2], '', 'the direct marker is two lines ending in a newline, never wrapper provenance');
    const markerPath = path.join(created.root, '.orca-suite-owner');
    const when = new Date(Date.now() - 48 * 60 * 60_000);
    utimesSync(created.root, when, when);
    utimesSync(markerPath, when, when);
    const result = runReaper(tempRoot);
    assert.equal(result.status, 0, `the reaper must exit cleanly: ${result.stderr}`);
    assert.equal(result.stderr, '', 'a standalone root is skipped without a warning');
    assert.equal(existsSync(created.root), true, 'a standalone MJS root with standalone provenance is never reaped');
    assert.equal(readFileSync(markerPath, 'utf8'), created.marker, 'the standalone marker is unchanged');
    assert.equal(readFileSync(path.join(created.root, 'payload.txt'), 'utf8'), 'standalone MJS root stays');
  } finally {
    await cleanupSuiteTempDir(tempRoot);
  }
});

test('a locked current-run directory warns and keeps the test result green', {
  skip: process.platform !== 'win32'
    ? 'an open working directory blocks directory deletion only on Windows'
    : false,
}, async () => {
  const tempRoot = await createSuiteTempDir('cleanup-warn-');
  const runId = 'currentcleanup';
  const script = [
    `const fs = require('node:fs');`,
    `const { spawn } = require('node:child_process');`,
    `const { createSuiteTempDir, cleanupSuiteTempDir } = require(${JSON.stringify(testTempDirsHelper)});`,
    `(async () => {`,
    `  const dir = await createSuiteTempDir('locked-run-');`,
    `  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { cwd: dir, stdio: 'ignore', windowsHide: true });`,
    `  await new Promise((resolve) => setTimeout(resolve, 300));`,
    `  await cleanupSuiteTempDir(dir);`,
    `  process.stdout.write(JSON.stringify({ dir, exists: fs.existsSync(dir) }));`,
    `  holder.kill('SIGKILL');`,
    `  await new Promise((resolve) => holder.once('exit', resolve));`,
    `  process.exit(0);`,
    `})().catch((error) => { process.stderr.write(String(error)); process.exit(2); });`,
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...cleanSuiteEnv(tempRoot), OABC_SUITE_TEMP_RUN_ID: runId },
    timeout: 30_000,
    windowsHide: true,
  });
  try {
    assert.equal(result.status, 0, `cleanup must not fail the process: ${result.stderr}`);
    const reported = JSON.parse(result.stdout.trim()) as { dir: string; exists: boolean };
    assert.equal(reported.exists, true, 'the locked directory stays');
    assert.match(result.stderr,
      new RegExp(`suite temporary directory retained: (?:ENOENT|EPERM|EBUSY|ETIMEDOUT|EACCES|EEXIST|ENOTEMPTY|EIO|UNKNOWN) run ${runId} entry ${path.basename(reported.dir)}`),
      'the warning names an allowlisted code, the run ID and the relative entry');
  } finally {
    await cleanupSuiteTempDir(tempRoot);
  }
});

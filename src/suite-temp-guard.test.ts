import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { createSuiteTempDir } from './test-temp-dirs';

const helper = path.join(__dirname, 'test-temp-dirs.js');

function runHelper(script: string, overrides: NodeJS.ProcessEnv) {
  const env = { ...process.env, ...overrides };
  return spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8', env, timeout: 20_000, windowsHide: true,
  });
}

test('SUITE-TEMP: rejects a run id with parent segments before creating a root', async () => {
  const owner = await createSuiteTempDir('suite-temp-id-');
  const temp = path.join(owner, 'level-a', 'level-b');
  mkdirSync(temp, { recursive: true });
  const result = runHelper(
    "require(process.env.HELPER).getSuiteTempRoot()",
    {
      HELPER: helper, TMP: temp, TEMP: temp, TMPDIR: temp,
      OABC_SUITE_TEMP_ROOT: '', OABC_SUITE_TEMP_RUN_ID: '../../escape',
    },
  );
  assert.notEqual(result.status, 0, 'the unsafe inherited run id must be rejected');
});

test('SUITE-TEMP: refuses an inherited root outside the child OS temp folder', async () => {
  const owner = await createSuiteTempDir('suite-temp-root-');
  const syntheticTemp = path.join(owner, 'synthetic-temp');
  mkdirSync(syntheticTemp);
  const result = runHelper(
    "require(process.env.HELPER).getSuiteTempRoot()",
    {
      HELPER: helper, TMP: syntheticTemp, TEMP: syntheticTemp, TMPDIR: syntheticTemp,
      OABC_SUITE_TEMP_ROOT: owner, OABC_SUITE_TEMP_RUN_ID: 'inherited-root',
    },
  );
  assert.notEqual(result.status, 0, 'the inherited root must be rejected');
  assert.equal(statSync(owner).isDirectory(), true, 'the synthetic owner directory remains present');
});

test('SUITE-TEMP: refuses an inherited root redirected through a junction', async () => {
  const owner = await createSuiteTempDir('suite-temp-junction-');
  const syntheticTemp = path.join(owner, 'synthetic-temp');
  mkdirSync(syntheticTemp);
  const target = path.join(owner, 'redirected-target');
  mkdirSync(target);
  const runId = 'junction-case';
  const expectedRoot = path.join(syntheticTemp, `orca-suite-${runId}`);
  symlinkSync(target, expectedRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const result = runHelper(
    "require(process.env.HELPER).getSuiteTempRoot()",
    {
      HELPER: helper, TMP: syntheticTemp, TEMP: syntheticTemp, TMPDIR: syntheticTemp,
      OABC_SUITE_TEMP_ROOT: expectedRoot, OABC_SUITE_TEMP_RUN_ID: runId,
    },
  );
  assert.notEqual(result.status, 0, 'a redirected inherited root must be rejected');
  assert.equal(statSync(target).isDirectory(), true, 'the junction target remains intact');
});

test('SUITE-TEMP: refuses a journal outside its exact run root', async () => {
  const owner = await createSuiteTempDir('suite-temp-journal-');
  const syntheticTemp = path.join(owner, 'synthetic-temp');
  mkdirSync(syntheticTemp);
  const runId = 'journal-case';
  const expectedRoot = path.join(syntheticTemp, `orca-suite-${runId}`);
  mkdirSync(expectedRoot);
  const journal = path.join(owner, 'journal.txt');
  const result = runHelper(
    "require(process.env.HELPER).createSuiteTempDir('fixture-').then(() => {})",
    {
      HELPER: helper, TMP: syntheticTemp, TEMP: syntheticTemp, TMPDIR: syntheticTemp,
      OABC_SUITE_TEMP_ROOT: expectedRoot,
      OABC_SUITE_TEMP_RUN_ID: runId,
      OABC_SUITE_TEMP_JOURNAL: journal,
    },
  );
  assert.notEqual(result.status, 0, 'the journal outside the run root must be rejected');
});

test('SUITE-TEMP: an existing directory cannot be registered as process-owned', async () => {
  const owner = await createSuiteTempDir('suite-temp-existing-');
  const syntheticTemp = path.join(owner, 'synthetic-temp');
  mkdirSync(syntheticTemp);
  const runId = 'existing-case';
  const expectedRoot = path.join(syntheticTemp, `orca-suite-${runId}`);
  const existing = path.join(expectedRoot, 'preexisting');
  mkdirSync(existing, { recursive: true });
  const marker = path.join(existing, 'marker.txt');
  writeFileSync(marker, 'owned by test');
  const result = runHelper(
    "require(process.env.HELPER).registerSuiteTempDir(process.env.EXISTING)",
    {
      HELPER: helper, EXISTING: existing, TMP: syntheticTemp, TEMP: syntheticTemp, TMPDIR: syntheticTemp,
      OABC_SUITE_TEMP_ROOT: expectedRoot, OABC_SUITE_TEMP_RUN_ID: runId,
    },
  );
  assert.notEqual(result.status, 0, 'registration must require a helper-created directory');
  assert.equal(existsSync(marker), true, 'the preexisting fixture remains intact');
});

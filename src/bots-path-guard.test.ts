import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { createSuiteTempDir } from './test-temp-dirs';

const guard = path.resolve(__dirname, '..', 'tools', 'bots-path-guard.cjs');
const wrapper = path.resolve(__dirname, '..', 'tools', 'run-suite-with-temp-check.mjs');
const openScript = "require('node:fs').readFileSync(process.env.BOTS_GUARD_TEST_TARGET, 'utf8')";

function runGuarded(target: string, botsRoot: string, expression = openScript) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: '',
    OABC_REAL_BOTS_ROOT: botsRoot,
    BOTS_GUARD_TEST_TARGET: target,
  };
  delete env.OABC_BOTS_GUARD_LOG;
  return spawnSync(process.execPath, ['--require', guard, '-e', expression], {
    encoding: 'utf8', env, timeout: 20_000, windowsHide: true,
  });
}

test('BOTS-GUARD: a non-existing protected path is refused before any open', async () => {
  const botsRoot = path.join(await createSuiteTempDir('orca-guard-protected-'), 'bots');
  const target = path.join(botsRoot, `missing-${process.pid}-${Date.now()}.json`);
  const result = runGuarded(target, botsRoot);
  assert.notEqual(result.status, 0, 'the child must fail');
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD: refusing to open a path under the real bots folder/);
});

test('BOTS-GUARD: child basenames starting with two dots remain inside the protected root', async () => {
  const botsRoot = path.join(await createSuiteTempDir('orca-guard-dots-'), 'bots');
  mkdirSync(botsRoot);
  const target = path.join(botsRoot, '..private-fixture');
  writeFileSync(target, 'synthetic');
  const result = runGuarded(target, botsRoot);
  assert.notEqual(result.status, 0, 'the protected read must be refused');
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD/);
});

test('BOTS-GUARD: openAsBlob refuses protected reads', async () => {
  const botsRoot = path.join(await createSuiteTempDir('orca-guard-blob-'), 'bots');
  mkdirSync(botsRoot);
  const target = path.join(botsRoot, 'fixture.json');
  writeFileSync(target, 'synthetic');
  const result = runGuarded(target, botsRoot, "require('node:fs').openAsBlob(process.env.BOTS_GUARD_TEST_TARGET).then(() => {})");
  assert.notEqual(result.status, 0, 'openAsBlob must be refused');
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD/);
});

test('BOTS-GUARD: realpathSync.native refuses protected path queries', async () => {
  const botsRoot = path.join(await createSuiteTempDir('orca-guard-realpath-'), 'bots');
  mkdirSync(botsRoot);
  const target = path.join(botsRoot, 'fixture.json');
  writeFileSync(target, 'synthetic');
  const result = runGuarded(target, botsRoot, "require('node:fs').realpathSync.native(process.env.BOTS_GUARD_TEST_TARGET)");
  assert.notEqual(result.status, 0, 'the native realpath query must be refused');
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD/);
});

test('BOTS-GUARD: a junction resolving into the protected root is refused', { skip: process.platform !== 'win32' }, async () => {
  const protectedRoot = path.join(await createSuiteTempDir('orca-guard-junction-target-'), 'bots');
  const linkParent = await createSuiteTempDir('orca-guard-junction-link-');
  const junction = path.join(linkParent, 'link');
  mkdirSync(protectedRoot, { recursive: true });
  symlinkSync(protectedRoot, junction, 'junction');
  const result = runGuarded(path.join(junction, 'missing.json'), protectedRoot);
  assert.notEqual(result.status, 0, 'a missing path through a junction must be refused');
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD/);
});

test('BOTS-GUARD: glob, openAsBlobSync, and mkdtempDisposable APIs refuse protected access when present', async () => {
  const botsRoot = path.join(await createSuiteTempDir('orca-guard-extra-'), 'bots');
  mkdirSync(botsRoot);
  const target = path.join(botsRoot, 'fixture.json');
  writeFileSync(target, 'synthetic');
  const script = `
    const fs = require('node:fs');
    const fsp = require('node:fs/promises');
    const path = require('node:path');
    const target = process.env.BOTS_GUARD_TEST_TARGET;
    const root = process.env.OABC_REAL_BOTS_ROOT;
    const calls = [
      () => typeof fs.globSync === 'function' && fs.globSync(target),
      () => typeof fs.globSync === 'function' && fs.globSync('*.json', { cwd: root }),
      () => typeof fs.globSync === 'function' && fs.globSync('bots/*.json', { cwd: path.dirname(root) }),
      () => typeof fs.glob === 'function' && fs.glob(target, () => {}),
      () => typeof fsp.glob === 'function' && fsp.glob(target),
      () => typeof fs.openAsBlobSync === 'function' && fs.openAsBlobSync(target),
      () => typeof fs.mkdtempDisposableSync === 'function' && fs.mkdtempDisposableSync(path.join(root, 'tmp-')),
      () => typeof fsp.mkdtempDisposable === 'function' && fsp.mkdtempDisposable(path.join(root, 'tmp-')),
    ];
    for (const invoke of calls) {
      let blocked = false;
      try {
        const res = invoke();
        if (res === false) blocked = true;
      } catch (err) {
        if (err && err.code === 'BOTS_PATH_GUARD') blocked = true;
      }
      if (!blocked) process.exit(2);
    }
  `;
  const result = runGuarded(target, botsRoot, script);
  assert.notEqual(result.status, 0, 'the guarded APIs must fail the process');
  assert.notEqual(result.status, 2, 'every present API must throw BOTS_PATH_GUARD');
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD/);
});

test('BOTS-GUARD: the suite wrapper propagates the guard and a caught refusal fails the run', async () => {
  const syntheticHome = await createSuiteTempDir('orca-guard-wrapper-home-');
  const result = spawnSync(process.execPath, [wrapper, 'test:bots-path-guard:probe'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '', OABC_REAL_USERPROFILE: syntheticHome },
    timeout: 20_000,
    windowsHide: true,
  });
  assert.notEqual(result.status, 0, 'a caught refusal must still fail through the wrapper log');
  assert.match(`${result.stdout}${result.stderr}`, /bots-path guard refused 1 access/);
  assert.match(`${result.stdout}${result.stderr}`, /BOTS_PATH_GUARD/);
});

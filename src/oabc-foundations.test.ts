import { afterEach, test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  PathGuardError,
  checkContainedPath,
  checkRootSeparation,
  inspectLocalPathSpelling,
  lexicalPathsOverlap,
  resolveLocalRoot,
  runGuardedIo,
  assertContainedPath,
} from './oabc-path-guard';
import {
  DEFAULT_MANAGED_CLEANUP_POLICY,
  GitGuardError,
  assertManagedCleanup,
  evaluateGitOperation,
} from './oabc-git-guard';
import * as publicLocks from './oabc-locks';
import {
  acquireProcessLock,
  acquireSchedulerLock,
  schedulerLockName,
  withProcessLock,
} from './oabc-locks';

import {
  LIVE_INSTALL_MARKER_FILE,
  hasLiveInstallMarker,
  isDevelopmentCheckout,
  isLiveDataDir,
  remoteAccessProviderMode,
} from './remote-access';
import {
  OABC_FEATURE_FLAGS,
  WRITE_CAPABLE_FLAG_IDS,
  createFeatureFlags,
  defaultFeatureFlags,
  FeatureFlagError,
  getOabcFeatureFlags,
  listOabcFeatureFlags,
  setOabcFeatureFlags,
} from './oabc-feature-flags';
import { applyOabcP3LocalStartupFlags } from './server';
import {
  OABC_PROPOSED_OPERATIONS,
  OperationDeniedError,
  OperationRegistry,
  OperationRegistryError,
  createDefaultOperationRegistry,
  isWriteLikeOperation,
  type OabcOperationDefinition,
} from './oabc-operations';

const IS_WINDOWS = process.platform === 'win32';
const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  setOabcFeatureFlags({});
  for (const child of children.splice(0)) {
    if (!child.killed) child.kill();
  }
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmpDir(prefix = 'orca-p1-'): Promise<string> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  return dir;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  return child.pid ?? 999999;
}

function lockRecord(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    token: 'a'.repeat(32),
    kind: 'process',
    label: '',
    createdAt: Date.now(),
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Path guard
// ---------------------------------------------------------------------------

test('path guard accepts a contained existing file and reports the approved root', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'notes.json');
  await writeFile(file, '{}', 'utf8');
  const result = checkContainedPath(file, { approvedRoots: [root] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.relativePath, 'notes.json');
  assert.equal(result.exists, true);
  assert.equal(result.isDirectory, false);
  assert.ok(fs.realpathSync(file).toLowerCase() === result.realPath.toLowerCase());
});

test('path guard rejects malformed, traversal, UNC, device and ADS spellings', async () => {
  const root = await tmpDir();
  const cases: Array<{ name: string; input: unknown; reason: string }> = [
    { name: 'empty', input: '   ', reason: 'empty-path' },
    { name: 'non-string', input: 42, reason: 'invalid-input' },
    { name: 'nul', input: `${root}\u0000x`, reason: 'control-character' },
    { name: 'control', input: `${root}\u0001x`, reason: 'control-character' },
    { name: 'relative', input: 'some/relative/path', reason: 'not-absolute' },
    { name: 'traversal', input: `${root}${path.sep}..${path.sep}escape.json`, reason: 'traversal' },
    { name: 'dot segment', input: `${root}${path.sep}.${path.sep}x.json`, reason: 'aliased-spelling' },
    { name: 'trailing whitespace', input: `${root}${path.sep}x `, reason: 'aliased-spelling' },
    { name: 'unc', input: '\\\\server\\share\\x.json', reason: IS_WINDOWS ? 'unc-path' : 'not-absolute' },
    { name: 'device', input: '\\\\?\\C:\\x.json', reason: IS_WINDOWS ? 'device-path' : 'not-absolute' },
    { name: 'ads', input: path.join(root, 'x.json:stream'), reason: IS_WINDOWS ? 'ads-stream' : 'not-found' },
    { name: 'trailing dot', input: path.join(root, 'x.'), reason: IS_WINDOWS ? 'aliased-spelling' : 'not-found' },
    { name: 'short name', input: path.join(root, 'PROGRA~1', 'x'), reason: IS_WINDOWS ? 'short-name' : 'not-found' },
  ];
  for (const entry of cases) {
    const result = checkContainedPath(entry.input, { approvedRoots: [root] });
    assert.equal(result.ok, false, entry.name);
    if (!result.ok) assert.equal(result.reason, entry.reason, entry.name);
  }
});

test('path guard rejects targets outside every approved root', async () => {
  const root = await tmpDir();
  const outside = await tmpDir();
  const result = checkContainedPath(path.join(outside, 'x.json'), { approvedRoots: [root] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'outside-approved-root');
});

test('path guard fails closed for unsafe or missing approved roots', async () => {
  const root = await tmpDir();
  const fileRoot = path.join(root, 'file.txt');
  await writeFile(fileRoot, 'x', 'utf8');
  assert.equal(checkContainedPath(path.join(root, 'x'), { approvedRoots: ['relative'] }).ok, false);
  assert.equal(checkContainedPath(path.join(root, 'x'), { approvedRoots: [] }).ok, false);
  const fileResult = checkContainedPath(path.join(root, 'x'), { approvedRoots: [fileRoot] });
  assert.equal(fileResult.ok, false);
  if (!fileResult.ok) assert.equal(fileResult.reason, 'unsafe-approved-root');
  const missing = path.join(root, 'missing-root');
  const missingResult = checkContainedPath(path.join(missing, 'x'), { approvedRoots: [missing] });
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) assert.equal(missingResult.reason, 'unsafe-approved-root');
  assert.equal(resolveLocalRoot(missing, { mustExist: true }).ok, false);
  const duplicate = checkContainedPath(path.join(root, 'x'), { approvedRoots: [root, root] });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.reason, 'duplicate-root-alias');
});

test('path guard requires a missing leaf only when allowMissingLeaf is set', async () => {
  const root = await tmpDir();
  const missing = path.join(root, 'new-file.json');
  const strict = checkContainedPath(missing, { approvedRoots: [root] });
  assert.equal(strict.ok, false);
  if (!strict.ok) assert.equal(strict.reason, 'not-found');

  const allowed = checkContainedPath(missing, { approvedRoots: [root], allowMissingLeaf: true });
  assert.equal(allowed.ok, true);
  if (allowed.ok) assert.equal(allowed.exists, false);

  const missingParent = checkContainedPath(path.join(root, 'nope', 'new.json'), {
    approvedRoots: [root],
    allowMissingLeaf: true,
  });
  assert.equal(missingParent.ok, false);
  if (!missingParent.ok) assert.equal(missingParent.reason, 'not-found');
});

test('path guard rejects symlinks and junction escapes', async (t) => {
  const root = await tmpDir();
  const outside = await tmpDir();
  await writeFile(path.join(outside, 'secret.json'), '{}', 'utf8');
  const linkPath = path.join(root, 'escape');
  try {
    fs.symlinkSync(outside, linkPath, IS_WINDOWS ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
    return;
  }
  const result = checkContainedPath(path.join(linkPath, 'secret.json'), { approvedRoots: [root] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'link');
});

test('path guard rejects hard-linked files where the platform reports link counts', async (t) => {
  const root = await tmpDir();
  const source = path.join(root, 'source.txt');
  await writeFile(source, 'x', 'utf8');
  const link = path.join(root, 'hardlink.txt');
  try {
    fs.linkSync(source, link);
  } catch (error) {
    t.skip(`hardlink creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
    return;
  }
  const stats = fs.lstatSync(link);
  if (stats.nlink <= 1) {
    t.skip('platform does not report hard link counts');
    return;
  }
  const result = checkContainedPath(link, { approvedRoots: [root] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'hardlink');
});

test('path guard rejects case aliases below the approved root', { skip: !IS_WINDOWS }, async () => {
  const root = await tmpDir();
  await mkdir(path.join(root, 'CaseDir'));
  const aliased = path.join(root, 'casedir', 'x.json');
  const result = checkContainedPath(aliased, { approvedRoots: [root], allowMissingLeaf: true });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'alias-collision');
});

test('path guard uses the native reparse inspection hook', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'cloud.json');
  await writeFile(file, '{}', 'utf8');
  const result = checkContainedPath(file, {
    approvedRoots: [root],
    // Only the target is reported as a reparse point; the hook is also applied
    // to approved-root ancestors, which must remain plain directories here.
    inspectEntry: (absolutePath) => ({
      reparsePoint: absolutePath.toLowerCase() === file.toLowerCase(),
    }),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'reparse-point');
});

test('path guard rejects protected-root overlap and keeps disjoint siblings usable', async () => {
  const root = await tmpDir();
  const protectedRoot = path.join(root, 'backups');
  await mkdir(protectedRoot);
  await mkdir(path.join(protectedRoot, 'daily'));
  const blocked = checkContainedPath(path.join(protectedRoot, 'daily'), {
    approvedRoots: [root],
    protectedRoots: [protectedRoot],
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, 'protected-scope-overlap');
  assert.doesNotMatch(blocked.message, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));

  await writeFile(path.join(root, 'ok.json'), '{}', 'utf8');
  assert.equal(checkContainedPath(path.join(root, 'ok.json'), {
    approvedRoots: [root],
    protectedRoots: [protectedRoot],
  }).ok, true);
});

test('root separation rejects equal, containing and contained roots', async () => {
  const base = await tmpDir();
  const install = path.join(base, 'install');
  const backup = path.join(base, 'backups');
  await mkdir(install);
  await mkdir(backup);
  assert.deepEqual(checkRootSeparation(install, [backup]), { ok: true, reason: null });
  assert.equal(checkRootSeparation(install, [install]).reason, 'overlap');
  assert.equal(checkRootSeparation(base, [install]).reason, 'overlap');
  assert.equal(checkRootSeparation(install, [base]).reason, 'overlap');
  assert.equal(lexicalPathsOverlap(install, backup), false);
  assert.equal(lexicalPathsOverlap(base, install), true);
  assert.equal(checkRootSeparation('relative', []).reason, 'unsafe-root');
});

test('path guard rejects approved roots and separation under a linked ancestor', async (t) => {
  const realBase = await tmpDir();
  const realRoot = path.join(realBase, 'install');
  await mkdir(realRoot);
  const linkBase = path.join(await tmpDir(), 'linked');
  try {
    fs.symlinkSync(realBase, linkBase, IS_WINDOWS ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
    return;
  }
  const linkedRoot = path.join(linkBase, 'install');

  // A root reached through a junction/symlink ancestor is never approved.
  const contained = checkContainedPath(path.join(linkedRoot, 'x.json'), { approvedRoots: [linkedRoot] });
  assert.equal(contained.ok, false);
  if (!contained.ok) assert.equal(contained.reason, 'unsafe-approved-root');

  // Root separation applies the same ancestor rule to both sides.
  assert.deepEqual(checkRootSeparation(linkedRoot, []), { ok: false, reason: 'unsafe-root' });
  assert.deepEqual(checkRootSeparation(realRoot, [linkedRoot]), { ok: false, reason: 'unsafe-protected-root' });
  assert.deepEqual(checkRootSeparation(realRoot, []), { ok: true, reason: null });
});

test('path guard applies the native reparse hook to root ancestors and roots', async () => {
  const base = await tmpDir();
  const root = path.join(base, 'install');
  await mkdir(root);
  const hook = (absolutePath: string) => ({
    reparsePoint: process.platform === 'win32'
      ? absolutePath.toLowerCase() === base.toLowerCase()
      : absolutePath === base,
  });

  const hookedRoot = resolveLocalRoot(root, { rejectLinkInAncestors: true, inspectEntry: hook });
  assert.equal(hookedRoot.ok, false);
  if (!hookedRoot.ok) assert.equal(hookedRoot.reason, 'reparse-point');

  const hookedContained = checkContainedPath(path.join(root, 'x.json'), { approvedRoots: [root], inspectEntry: hook });
  assert.equal(hookedContained.ok, false);
  if (!hookedContained.ok) assert.equal(hookedContained.reason, 'unsafe-approved-root');

  assert.deepEqual(checkRootSeparation(root, [], { inspectEntry: hook }), { ok: false, reason: 'unsafe-root' });
});

test('runGuardedIo validates before invoking the action and hands over the result', async () => {
  const root = await tmpDir();
  let called = 0;
  await assert.rejects(
    runGuardedIo(`${root}${path.sep}..${path.sep}bad`, { approvedRoots: [root] }, async () => {
      called += 1;
    }),
    (error: unknown) => error instanceof PathGuardError && error.reason === 'traversal',
  );
  assert.equal(called, 0);

  const target = path.join(root, 'created.txt');
  const written = await runGuardedIo(target, { approvedRoots: [root], allowMissingLeaf: true }, async (validated) => {
    called += 1;
    await writeFile(validated.realPath, 'ok', 'utf8');
    return validated.relativePath;
  });
  assert.equal(written, 'created.txt');
  assert.equal(called, 1);
  assert.equal(await readFile(target, 'utf8'), 'ok');
  assert.throws(() => assertContainedPath(path.join(root, 'missing'), { approvedRoots: [root] }), PathGuardError);
});

test('inspectLocalPathSpelling is pure and rejects non-absolute input', async () => {
  const root = await tmpDir();
  const inspected = inspectLocalPathSpelling(path.join(root, 'a', 'b'));
  assert.equal(inspected.ok, true);
  if (inspected.ok) assert.deepEqual(inspected.value.segments.slice(-2), ['a', 'b']);
  assert.equal(inspectLocalPathSpelling('a/b').ok, false);
});

// ---------------------------------------------------------------------------
// Git guard
// ---------------------------------------------------------------------------

interface RepoFixture {
  base: string;
  repo: string;
  backup: string;
  sub: string;
}

async function repoFixture(): Promise<RepoFixture> {
  const base = await tmpDir('orca-git-');
  const repo = path.join(base, 'repo');
  const sub = path.join(repo, 'src');
  const backup = path.join(base, 'backup-root');
  await mkdir(path.join(repo, '.git'), { recursive: true });
  await mkdir(sub, { recursive: true });
  await mkdir(backup, { recursive: true });
  await writeFile(path.join(backup, 'manifest.json'), '{}', 'utf8');
  await writeFile(path.join(repo, '.gitignore'), 'backups/\n', 'utf8');
  return { base, repo, backup, sub };
}

function cleanRequest(fixture: RepoFixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { tool: 'git', operation: 'clean', cwd: fixture.repo, flags: ['-f', '-d'], ...overrides };
}

test('git guard allows non-ignored clean when the backup root is outside the scope', async () => {
  const fixture = await repoFixture();
  const result = evaluateGitOperation(cleanRequest(fixture), { backupRoots: [fixture.backup] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.flags, ['-f', '-d']);
  assert.equal(result.ignoredCleanup, false);
  assert.deepEqual(result.scope, [fs.realpathSync(fixture.repo)]);
});

test('git guard blocks -x, -X and combined ignored-file clean forms over a backup root in the repo', async () => {
  const fixture = await repoFixture();
  const inRepoBackup = path.join(fixture.repo, 'backups');
  await mkdir(inRepoBackup);
  for (const flags of [['-x'], ['-X'], ['-fdx'], ['-dfX'], ['--force', '-x']]) {
    const result = evaluateGitOperation(cleanRequest(fixture, { flags }), { backupRoots: [inRepoBackup] });
    assert.equal(result.ok, false, flags.join(' '));
    if (!result.ok) assert.equal(result.reason, 'protected-scope-overlap', flags.join(' '));
  }
  const sameRoot = evaluateGitOperation(cleanRequest(fixture, { flags: ['-x'] }), { backupRoots: [fixture.repo] });
  assert.equal(sameRoot.ok, false);
  if (!sameRoot.ok) assert.equal(sameRoot.reason, 'protected-scope-overlap');
});

test('git guard blocks any clean scoped inside a backup root', async () => {
  const fixture = await repoFixture();
  const inRepoBackup = path.join(fixture.repo, 'backups');
  await mkdir(path.join(inRepoBackup, 'daily'), { recursive: true });
  const result = evaluateGitOperation(cleanRequest(fixture, { pathspecs: ['backups/daily'] }), {
    backupRoots: [inRepoBackup],
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'protected-scope-overlap');
});

test('git guard allows ignored-file clean when the backup root is outside the worktree', async () => {
  const fixture = await repoFixture();
  const result = evaluateGitOperation(cleanRequest(fixture, { flags: ['-fdx'] }), { backupRoots: [fixture.backup] });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.ignoredCleanup, true);
});

test('git guard fails closed when backup roots are absent or unsafe', async () => {
  const fixture = await repoFixture();
  const missing = evaluateGitOperation(cleanRequest(fixture), { backupRoots: [] });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'backup-roots-unresolved');

  const unc = evaluateGitOperation(cleanRequest(fixture), { backupRoots: ['\\\\server\\share\\backups'] });
  assert.equal(unc.ok, false);
  if (!unc.ok) assert.equal(unc.reason, 'backup-roots-unresolved');

  const relative = evaluateGitOperation(cleanRequest(fixture), { backupRoots: ['backups'] });
  assert.equal(relative.ok, false);

  const linkedBase = path.join(fixture.base, 'link-root');
  const outside = await tmpDir();
  try {
    fs.symlinkSync(outside, linkedBase, IS_WINDOWS ? 'junction' : 'dir');
    const throughLink = evaluateGitOperation(cleanRequest(fixture), {
      backupRoots: [path.join(linkedBase, 'backups')],
    });
    assert.equal(throughLink.ok, false);
    if (!throughLink.ok) assert.equal(throughLink.reason, 'backup-roots-unresolved');
  } catch {
    // Link creation is optional on locked-down hosts.
  }
});

test('git guard rejects raw commands, unknown fields and unsupported flags', async () => {
  const fixture = await repoFixture();
  const base = { backupRoots: [fixture.backup] };
  const rawCases: Array<Record<string, unknown>> = [
    { ...cleanRequest(fixture), command: 'git clean -fdx' },
    { ...cleanRequest(fixture), argv: ['clean', '-fdx'] },
    { ...cleanRequest(fixture), shell: true },
  ];
  for (const request of rawCases) {
    const result = evaluateGitOperation(request, base);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'invalid-request');
  }

  const rawFlags = evaluateGitOperation(cleanRequest(fixture, { flags: ['git clean -fdx'] }), base);
  assert.equal(rawFlags.ok, false);
  if (!rawFlags.ok) assert.equal(rawFlags.reason, 'raw-command');

  const rawOperation = evaluateGitOperation(cleanRequest(fixture, { operation: 'clean -fdx' }), base);
  assert.equal(rawOperation.ok, false);
  if (!rawOperation.ok) assert.equal(rawOperation.reason, 'raw-command');

  for (const flags of [['-q'], ['--interactive'], ['-f', '--unknown']]) {
    const result = evaluateGitOperation(cleanRequest(fixture, { flags }), base);
    assert.equal(result.ok, false, flags.join(' '));
    if (!result.ok) assert.equal(result.reason, 'unsupported-flag', flags.join(' '));
  }

  const unsupported = evaluateGitOperation(cleanRequest(fixture, { operation: 'reset' }), base);
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.reason, 'unsupported-operation');

  const nonStructured = evaluateGitOperation('git clean -fdx', base);
  assert.equal(nonStructured.ok, false);
  if (!nonStructured.ok) assert.equal(nonStructured.reason, 'invalid-request');
});

test('git guard blocks when cwd or root cannot be resolved safely', async () => {
  const fixture = await repoFixture();
  const base = { backupRoots: [fixture.backup] };
  const missingCwd = evaluateGitOperation(cleanRequest(fixture, { cwd: path.join(fixture.base, 'nope') }), base);
  assert.equal(missingCwd.ok, false);
  if (!missingCwd.ok) assert.equal(missingCwd.reason, 'cwd-unresolved');

  const fileCwd = path.join(fixture.base, 'file.txt');
  await writeFile(fileCwd, 'x', 'utf8');
  const asFile = evaluateGitOperation(cleanRequest(fixture, { cwd: fileCwd }), base);
  assert.equal(asFile.ok, false);
  if (!asFile.ok) assert.equal(asFile.reason, 'cwd-unresolved');

  const nonRepo = await tmpDir();
  const noRoot = evaluateGitOperation(cleanRequest(fixture, { cwd: nonRepo }), base);
  assert.equal(noRoot.ok, false);
  if (!noRoot.ok) assert.equal(noRoot.reason, 'root-not-git-worktree');

  const other = path.join(fixture.base, 'other');
  await mkdir(path.join(other, '.git'), { recursive: true });
  const wrongRoot = evaluateGitOperation(cleanRequest(fixture, { root: other }), base);
  assert.equal(wrongRoot.ok, false);
  if (!wrongRoot.ok) assert.equal(wrongRoot.reason, 'cwd-not-in-root');

  const declaredMissing = evaluateGitOperation(cleanRequest(fixture, { root: path.join(fixture.base, 'gone') }), base);
  assert.equal(declaredMissing.ok, false);
  if (!declaredMissing.ok) assert.equal(declaredMissing.reason, 'root-unresolved');
});

test('git guard blocks pathspecs that are absolute, traversing, globbed, missing or linked', async () => {
  const fixture = await repoFixture();
  const base = { backupRoots: [fixture.backup] };
  const cases: Array<{ spec: unknown; reason: string }> = [
    { spec: path.join(fixture.repo, 'src'), reason: 'pathspec-unresolved' },
    { spec: '../outside', reason: 'pathspec-escapes-root' },
    { spec: 'src/../../outside', reason: 'pathspec-escapes-root' },
    { spec: 'src/*', reason: 'pathspec-unresolved' },
    { spec: 'missing-dir', reason: 'pathspec-unresolved' },
    { spec: 'src/file.txt:stream', reason: 'pathspec-unresolved' },
    { spec: '.', reason: 'pathspec-unresolved' },
  ];
  for (const entry of cases) {
    const result = evaluateGitOperation(cleanRequest(fixture, { pathspecs: [entry.spec] }), base);
    assert.equal(result.ok, false, String(entry.spec));
    if (!result.ok) assert.equal(result.reason, entry.reason, String(entry.spec));
  }

  const outside = await tmpDir();
  const linkPath = path.join(fixture.repo, 'linked');
  try {
    fs.symlinkSync(outside, linkPath, IS_WINDOWS ? 'junction' : 'dir');
    const linked = evaluateGitOperation(cleanRequest(fixture, { pathspecs: ['linked'] }), base);
    assert.equal(linked.ok, false);
    if (!linked.ok) assert.equal(linked.reason, 'unsafe-path');
  } catch {
    // Link creation is optional on locked-down hosts.
  }

  const source = path.join(fixture.repo, 'plain.txt');
  await writeFile(source, 'x', 'utf8');
  const hardlink = path.join(fixture.repo, 'hard.txt');
  try {
    fs.linkSync(source, hardlink);
    if (fs.lstatSync(hardlink).nlink > 1) {
      const linkedFile = evaluateGitOperation(cleanRequest(fixture, { pathspecs: ['hard.txt'] }), base);
      assert.equal(linkedFile.ok, false);
      if (!linkedFile.ok) assert.equal(linkedFile.reason, 'unsafe-path');
    }
  } catch {
    // Hardlink creation is optional on locked-down hosts.
  }
});

test('git guard resolves a literal pathspec scope and keeps failures path-free', async () => {
  const fixture = await repoFixture();
  const result = evaluateGitOperation(cleanRequest(fixture, { pathspecs: ['src'] }), {
    backupRoots: [fixture.backup],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.scope.length, 1);
  assert.ok(result.scope[0].toLowerCase() === fs.realpathSync(fixture.sub).toLowerCase());

  const inRepoBackup = path.join(fixture.repo, 'backups');
  await mkdir(inRepoBackup);
  const blocked = evaluateGitOperation(cleanRequest(fixture, { flags: ['-x'] }), { backupRoots: [inRepoBackup] });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.doesNotMatch(blocked.message, new RegExp(fixture.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    assert.doesNotMatch(blocked.message, /backup-root/i);
  }
});

test('git guard resolves relative pathspecs against the execution cwd, not the worktree root', async () => {
  const fixture = await repoFixture();
  // Same-named directories: repo/backups (root-level) and repo/src/backups (cwd-level).
  const rootBackup = path.join(fixture.repo, 'backups');
  const nestedBackup = path.join(fixture.sub, 'backups');
  await mkdir(rootBackup);
  await mkdir(path.join(nestedBackup, 'daily'), { recursive: true });

  const request = cleanRequest(fixture, { cwd: fixture.sub, pathspecs: ['backups'], flags: ['-fdx'] });

  // The nested scope is not protected when only the root-level backup is.
  const rootLevelProtected = evaluateGitOperation(request, { backupRoots: [rootBackup] });
  assert.equal(rootLevelProtected.ok, true);
  if (rootLevelProtected.ok) {
    assert.deepEqual(rootLevelProtected.scope.map((entry) => entry.toLowerCase()), [fs.realpathSync(nestedBackup).toLowerCase()]);
    assert.notEqual(rootLevelProtected.scope[0].toLowerCase(), fs.realpathSync(rootBackup).toLowerCase());
  }

  // Protecting the nested root blocks a clean whose cwd-relative scope is that root.
  const nested = evaluateGitOperation(request, { backupRoots: [nestedBackup] });
  assert.equal(nested.ok, false);
  if (!nested.ok) assert.equal(nested.reason, 'protected-scope-overlap');

  // The validated cwd and argument vector are exactly what an executor must use.
  const execution = evaluateGitOperation(cleanRequest(fixture, { cwd: fixture.sub, pathspecs: ['backups'] }), {
    backupRoots: [fixture.backup],
  });
  assert.equal(execution.ok, true);
  if (!execution.ok) return;
  assert.equal(execution.cwd.toLowerCase(), fs.realpathSync(fixture.sub).toLowerCase());
  assert.equal(execution.execution.cwd, execution.cwd);
  assert.equal(execution.execution.file, 'git');
  assert.deepEqual([...execution.execution.args], ['clean', '-f', '-d', '--', 'backups']);
  assert.deepEqual([...execution.pathspecs], ['backups']);
  assert.ok(Object.isFrozen(execution.execution.args));

  // A traversal beyond the worktree is still rejected from a nested cwd.
  const escape = evaluateGitOperation(cleanRequest(fixture, { cwd: fixture.sub, pathspecs: ['..'] }), {
    backupRoots: [fixture.backup],
  });
  assert.equal(escape.ok, false);
  if (!escape.ok) assert.equal(escape.reason, 'pathspec-escapes-root');
});

test('managed cleanup enforces its explicit operation and flag allowlist', async () => {
  const fixture = await repoFixture();
  assert.equal(DEFAULT_MANAGED_CLEANUP_POLICY.operations.includes('clean'), true);
  assert.equal(DEFAULT_MANAGED_CLEANUP_POLICY.flags.includes('-x'), false);

  const allowed = assertManagedCleanup(cleanRequest(fixture, { flags: ['-f'] }), { backupRoots: [fixture.backup] });
  assert.equal(allowed.operation, 'clean');

  const ignored = evaluateGitOperation(cleanRequest(fixture, { flags: ['-fdx'] }), {
    backupRoots: [fixture.backup],
    managedPolicy: DEFAULT_MANAGED_CLEANUP_POLICY,
  });
  assert.equal(ignored.ok, false);
  if (!ignored.ok) assert.equal(ignored.reason, 'flag-not-allowlisted');

  const noOperations = evaluateGitOperation(cleanRequest(fixture), {
    backupRoots: [fixture.backup],
    managedPolicy: { operations: [], flags: ['-f'] },
  });
  assert.equal(noOperations.ok, false);
  if (!noOperations.ok) assert.equal(noOperations.reason, 'operation-not-allowlisted');

  assert.throws(
    () => assertManagedCleanup(cleanRequest(fixture, { flags: ['-x'] }), { backupRoots: [fixture.backup] }),
    (error: unknown) => error instanceof GitGuardError && error.reason === 'flag-not-allowlisted',
  );
});

// ---------------------------------------------------------------------------
// Process/scheduler locks
// ---------------------------------------------------------------------------

async function lockDir(): Promise<string> {
  return tmpDir('orca-lock-');
}

interface NodeScriptRun {
  pid: number;
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a standalone child script so test-only monkey-patching of real module
 * globals (fs, Date, timers, process.platform/kill) cannot affect the test
 * runner or other tests. The child uses the *production* lock module.
 */
function runNodeScript(script: string, env: Record<string, string> = {}): Promise<NodeScriptRun> {
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve({ pid: child.pid ?? -1, code, stdout, stderr }));
  });
}

function childResult(run: NodeScriptRun): Record<string, unknown> {
  assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);
  const line = run.stdout.split(/\r?\n/).find((entry) => entry.startsWith('RESULT '));
  assert.ok(line, run.stdout);
  return JSON.parse(line!.slice('RESULT '.length)) as Record<string, unknown>;
}

test('process lock acquires, reports ownership and releases only its own record', async () => {
  const root = await lockDir();
  const acquired = await acquireProcessLock({ root, name: 'alpha', label: 'test' });
  assert.equal(acquired.ok, true);
  if (!acquired.ok) return;
  const lease = acquired.lease;
  assert.equal(await lease.assertOwned(), true);
  const raw = JSON.parse(await readFile(lease.lockPath, 'utf8')) as Record<string, unknown>;
  assert.equal(raw.pid, process.pid);
  assert.equal(raw.kind, 'process');
  assert.equal(raw.label, 'test');
  assert.equal(raw.schemaVersion, 1);

  assert.deepEqual(await lease.release(), { ok: true });
  assert.equal(await lease.assertOwned(), false);
  const secondRelease = await lease.release();
  assert.equal(secondRelease.ok, false);
  if (!secondRelease.ok) {
    assert.equal(secondRelease.code, 'NOT_OWNER');
    assert.equal(secondRelease.retryable, false);
  }
  assert.equal(fs.existsSync(lease.lockPath), false);
  assert.equal(fs.existsSync(`${lease.lockPath}.guard`), false);
  assert.equal(fs.existsSync(`${lease.lockPath}.guard.claim`), false);
});

test('process lock contention reports the live holder and succeeds after release', async () => {
  const root = await lockDir();
  // A lease releases within the time it was acquired with (at least 1 s). The
  // waiter below polls every 10 ms, so on a slow or busy disk one second is not
  // always enough to get a turn. Give release room; the result is what matters.
  const first = await acquireProcessLock({ root, name: 'alpha', timeoutMs: 15_000 });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const second = await acquireProcessLock({ root, name: 'alpha', timeoutMs: 0 });
  assert.equal(second.ok, false);
  if (!second.ok) {
    assert.equal(second.code, 'LOCKED');
    assert.equal(second.holder?.pid, process.pid);
    assert.equal(second.holder?.kind, 'process');
  }

  const waiting = acquireProcessLock({ root, name: 'alpha', timeoutMs: 20_000, pollIntervalMs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(await first.lease.release(), { ok: true });
  const later = await waiting;
  assert.equal(later.ok, true);
  if (later.ok) await later.lease.release();
});

test('process lock refuses to remove a lock that another writer replaced', async () => {
  const root = await lockDir();
  const acquired = await acquireProcessLock({ root, name: 'owned' });
  assert.equal(acquired.ok, true);
  if (!acquired.ok) return;
  const lease = acquired.lease;
  const replacement = lockRecord({ pid: process.pid, token: 'b'.repeat(32), label: 'other' });
  await writeFile(lease.lockPath, replacement, 'utf8');

  assert.equal(await lease.assertOwned(), false);
  const replaced = await lease.release();
  assert.equal(replaced.ok, false);
  if (!replaced.ok) {
    assert.equal(replaced.code, 'NOT_OWNER');
    assert.equal(replaced.reason, 'not-owner');
  }
  assert.equal(await readFile(lease.lockPath, 'utf8'), replacement);
  await rm(lease.lockPath, { force: true });
});

test('a live foreign owner is never reaped even when the grace period is zero', async () => {
  const root = await lockDir();
  const foreign = lockRecord({ pid: process.pid, token: 'c'.repeat(32), createdAt: 1 });
  await writeFile(path.join(root, 'live.lock'), foreign, 'utf8');
  const result = await acquireProcessLock({ root, name: 'live', staleGraceMs: 0, timeoutMs: 0 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'LOCKED');
  assert.equal(await readFile(path.join(root, 'live.lock'), 'utf8'), foreign);
});

test('a dead owner lock and a stale corrupt lock are recovered safely', async () => {
  const root = await lockDir();
  const pid = await deadPid();
  await writeFile(path.join(root, 'dead.lock'), lockRecord({ pid, token: 'd'.repeat(32) }), 'utf8');
  const recovered = await acquireProcessLock({ root, name: 'dead', staleGraceMs: 0 });
  assert.equal(recovered.ok, true);
  if (recovered.ok) await recovered.lease.release();

  const staleCorrupt = path.join(root, 'corrupt.lock');
  await writeFile(staleCorrupt, 'not-json', 'utf8');
  const fresh = await acquireProcessLock({ root, name: 'corrupt', staleGraceMs: 60_000, timeoutMs: 0 });
  assert.equal(fresh.ok, false);
  if (!fresh.ok) assert.equal(fresh.code, 'LOCKED');
  assert.equal(await readFile(staleCorrupt, 'utf8'), 'not-json');

  const reclaimed = await acquireProcessLock({ root, name: 'corrupt', staleGraceMs: 0 });
  assert.equal(reclaimed.ok, true);
  if (reclaimed.ok) await reclaimed.lease.release();
});

test('stale guard files are recovered without stealing a live lock', async () => {
  const root = await lockDir();
  const pid = await deadPid();
  await writeFile(path.join(root, 'guarded.lock.guard'), lockRecord({ pid, token: 'e'.repeat(32) }), 'utf8');
  const acquired = await acquireProcessLock({ root, name: 'guarded', timeoutMs: 0 });
  assert.equal(acquired.ok, true);
  if (acquired.ok) await acquired.lease.release();

  await writeFile(path.join(root, 'busy.lock.guard'), lockRecord({ pid: process.pid, token: 'f'.repeat(32) }), 'utf8');
  const blocked = await acquireProcessLock({ root, name: 'busy', timeoutMs: 0, staleGraceMs: 60_000 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'LOCK_TIMEOUT');
  await rm(path.join(root, 'busy.lock.guard'), { force: true });
});

test('a live guard owner is never reclaimed even beyond the grace period', async () => {
  const root = await lockDir();
  const guardPath = path.join(root, 'live-guard.lock.guard');
  const liveGuard = lockRecord({ pid: process.pid, token: '9'.repeat(32) });
  await writeFile(guardPath, liveGuard, 'utf8');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(guardPath, old, old);

  const blocked = await acquireProcessLock({ root, name: 'live-guard', timeoutMs: 0, staleGraceMs: 0 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'LOCK_TIMEOUT');
  assert.equal(await readFile(guardPath, 'utf8'), liveGuard);
  assert.equal(fs.existsSync(`${guardPath}.claim`), false);
  await rm(guardPath, { force: true });
});

test('a corrupt guard is never removed automatically', async () => {
  const root = await lockDir();
  const guardPath = path.join(root, 'corrupt-guard.lock.guard');
  await writeFile(guardPath, 'not-json', 'utf8');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(guardPath, old, old);

  const blocked = await acquireProcessLock({ root, name: 'corrupt-guard', timeoutMs: 0, staleGraceMs: 0 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.code, 'LOCK_UNSAFE');
    assert.equal(blocked.reason, 'unreadable-guard');
    assert.equal(blocked.retryable, false);
  }
  // Ownership of corrupt bytes cannot be proven, so nothing is removed.
  assert.equal(await readFile(guardPath, 'utf8'), 'not-json');
  assert.equal(fs.existsSync(`${guardPath}.claim`), false);
  await rm(guardPath, { force: true });
});

test('a directory at the guard path fails closed without spinning or deleting evidence', async () => {
  const root = await lockDir();
  const name = 'dir-guard';
  const guardPath = path.join(root, `${name}.lock.guard`);
  const claimPath = `${guardPath}.claim`;
  await mkdir(guardPath);

  const started = Date.now();
  const result = await acquireProcessLock({ root, name, timeoutMs: 0 });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'LOCK_UNSAFE');
    assert.equal(result.reason, 'unreadable-guard');
    assert.equal(result.retryable, false);
  }
  assert.equal(elapsed < 1_500, true, `guard fail-closed took ${elapsed} ms`);
  assert.equal(fs.lstatSync(guardPath).isDirectory(), true);
  assert.equal(fs.existsSync(claimPath), false);
  assert.equal(fs.existsSync(path.join(root, `${name}.lock`)), false);
});

test('a directory at the claim path fails closed before any guard is published', async () => {
  const root = await lockDir();
  const name = 'dir-claim';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;
  await mkdir(claimPath);

  const started = Date.now();
  const result = await acquireProcessLock({ root, name, timeoutMs: 0 });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'LOCK_UNSAFE');
    assert.equal(result.reason, 'unreadable-claim');
    assert.equal(result.retryable, false);
  }
  assert.equal(elapsed < 1_500, true, `claim fail-closed took ${elapsed} ms`);
  assert.equal(fs.lstatSync(claimPath).isDirectory(), true);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(lockPath), false);
});

test('a dead claim blocks acquisition before a guard or lock is published', async () => {
  const root = await lockDir();
  const name = 'dead-claim';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;
  const deadClaim = lockRecord({ pid: await deadPid(), token: '0'.repeat(32) });
  await writeFile(claimPath, deadClaim, 'utf8');

  const result = await acquireProcessLock({ root, name, timeoutMs: 0 });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'LOCK_UNSAFE');
    assert.equal(result.reason, 'stale-claim');
    assert.equal(result.retryable, false);
  }
  // No guard was published and the unprovable claim was not reaped.
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(await readFile(claimPath, 'utf8'), deadClaim);
});

test('a live claim held past the acquisition timeout yields no lease', async () => {
  const root = await lockDir();
  const name = 'live-claim';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;
  const heldClaim = lockRecord({ pid: process.pid, token: 'a'.repeat(32) });
  await writeFile(claimPath, heldClaim, 'utf8');

  const blocked = await acquireProcessLock({ root, name, timeoutMs: 0 });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.code, 'LOCK_TIMEOUT');
    assert.equal(blocked.reason, 'timeout');
  }
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(await readFile(claimPath, 'utf8'), heldClaim);

  // Freeing the claim lets the next acquisition proceed normally.
  await rm(claimPath, { force: true });
  const acquired = await acquireProcessLock({ root, name, timeoutMs: 2_000 });
  assert.equal(acquired.ok, true);
  if (acquired.ok) assert.deepEqual(await acquired.lease.release(), { ok: true });
  assert.equal(fs.existsSync(claimPath), false);
});

test('competing recovery of a stale claim fails closed and removes nothing', async () => {
  const root = await lockDir();
  const pid = await deadPid();
  const lockPath = path.join(root, 'claimed.lock');
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;
  const staleGuard = lockRecord({ pid, token: '1'.repeat(32) });
  const staleClaim = lockRecord({ pid, token: '2'.repeat(32) });
  await writeFile(guardPath, staleGuard, 'utf8');
  await writeFile(claimPath, staleClaim, 'utf8');

  const script = [
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await acquireProcessLock({ root: process.env.ORCA_LOCK_ROOT, name: "claimed", timeoutMs: 0 });',
    '  process.stdout.write((result.ok ? "ACQUIRED" : "FAILED " + result.code) + "\\n");',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');

  const runs = Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
        ORCA_LOCK_ROOT: root,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let output = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', () => resolve(output.trim()));
  }));

  const results = await Promise.all(runs);
  for (const line of results) assert.equal(line, 'FAILED LOCK_UNSAFE', results.join(','));
  // A claim that cannot be proven dead-or-safe is never reaped and nothing else
  // is removed either.
  assert.equal(await readFile(guardPath, 'utf8'), staleGuard);
  assert.equal(await readFile(claimPath, 'utf8'), staleClaim);
  assert.equal(fs.existsSync(lockPath), false);
});

async function waitForFile(pathname: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!fs.existsSync(pathname)) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the cross-process barrier');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a guard replacement installed at the acknowledged recovery barrier is never removed', async () => {
  const root = await lockDir();
  const name = 'replace';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;
  const markerPath = path.join(root, 'recovery.classified');
  const ackPath = path.join(root, 'recovery.ack');

  const stalePid = await deadPid();
  const staleGuard = lockRecord({ pid: stalePid, token: '3'.repeat(32) });
  await writeFile(guardPath, staleGuard, 'utf8');

  // The child pauses synchronously inside the liveness check for the stale guard,
  // i.e. after classification and before it can acquire the recovery claim. It
  // acknowledges with a marker file and waits for the parent's ack, so the
  // replacement is installed at an explicitly proven interleaving point.
  const script = [
    'const fs = require("node:fs");',
    'const target = Number(process.env.ORCA_STALE_PID);',
    'const marker = process.env.ORCA_BARRIER_MARKER;',
    'const ack = process.env.ORCA_BARRIER_ACK;',
    'function waitForAck() {',
    '  const started = Date.now();',
    '  const sleeper = new Int32Array(new SharedArrayBuffer(4));',
    '  while (!fs.existsSync(ack)) {',
    '    if (Date.now() - started > 8000) throw new Error("barrier ack timeout");',
    '    Atomics.wait(sleeper, 0, 0, 5);',
    '  }',
    '}',
    '// Patch the real liveness probe only in this child: pause after the stale',
    '// guard is classified, then report it dead so the production protocol runs.',
    'const realKill = process.kill;',
    'process.kill = (pid, signal) => {',
    '  if (pid === target && signal === 0) {',
    '    fs.writeFileSync(marker, "classified");',
    '    waitForAck();',
    '    const gone = new Error("gone"); gone.code = "ESRCH"; throw gone;',
    '  }',
    '  return realKill(pid, signal);',
    '};',
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await acquireProcessLock({',
    '    root: process.env.ORCA_LOCK_ROOT, name: "replace", timeoutMs: 1500, pollIntervalMs: 5, staleGraceMs: 0,',
    '  });',
    '  process.stdout.write((result.ok ? "ACQUIRED" : "FAILED " + result.code) + "\\n");',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
      ORCA_LOCK_ROOT: root,
      ORCA_STALE_PID: String(stalePid),
      ORCA_BARRIER_MARKER: markerPath,
      ORCA_BARRIER_ACK: ackPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { output += chunk; });
  const done = new Promise<void>((resolve) => child.once('exit', () => resolve()));

  await waitForFile(markerPath, 5_000); // Child has classified the stale guard.
  const liveReplacement = lockRecord({ pid: process.pid, token: '5'.repeat(32) });
  const replacementStage = `${guardPath}.stage`;
  await writeFile(replacementStage, liveReplacement, 'utf8');
  fs.renameSync(replacementStage, guardPath); // Atomic swap: no vacant-path window.
  await writeFile(ackPath, 'go', 'utf8'); // Release the paused recoverer.

  await done;
  assert.equal(output.trim(), 'FAILED LOCK_TIMEOUT', output);
  // The old recoverer re-read under the claim, saw different bytes and left the
  // live replacement (and the lock name) alone.
  assert.equal(await readFile(guardPath, 'utf8'), liveReplacement);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(claimPath), false);
  await rm(guardPath, { force: true });
});

test('guard release under live claim contention reports failure and deletes nothing', async () => {
  const root = await lockDir();
  const name = 'release-contended';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;

  const holder = await startLockHolder({
    ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
    ORCA_LOCK_ROOT: root,
    ORCA_LOCK_NAME: name,
  });
  await holder.ready;
  assert.equal(fs.existsSync(guardPath), false);

  const heldClaim = lockRecord({ pid: process.pid, token: '6'.repeat(32) });
  await writeFile(claimPath, heldClaim, 'utf8');

  let releaseOutput = '';
  holder.child.stdout!.setEncoding('utf8');
  holder.child.stdout!.on('data', (chunk: string) => { releaseOutput += chunk; });
  holder.child.stdin!.write('release\n');
  await new Promise<void>((resolve) => holder.child.once('exit', () => resolve()));

  // Release refuses to publish a guard while the claim is live-contended, so the
  // lock is retained and the failure is reported instead of a false success.
  assert.match(releaseOutput, /RELEASEFAIL RELEASE_FAILED (claim-contended|claim-unprovable)/);
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(await readFile(claimPath, 'utf8'), heldClaim);
  assert.equal(fs.existsSync(guardPath), false);

  // Documented recovery path: once the claim is confirmed idle and removed, the
  // dead lock record is recovered by the next acquirer.
  await rm(claimPath, { force: true });
  const recovered = await acquireProcessLock({ root, name, timeoutMs: 2_000 });
  assert.equal(recovered.ok, true);
  if (recovered.ok) {
    assert.equal(await readFile(recovered.lease.lockPath, 'utf8').then((raw) => JSON.parse(raw).pid), process.pid);
    assert.deepEqual(await recovered.lease.release(), { ok: true });
  }
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(claimPath), false);
});

test('withProcessLock reports RELEASE_FAILED when a live claim outlives the release timeout', async () => {
  const root = await lockDir();
  const name = 'wp-release';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;

  const script = [
    'const { withProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await withProcessLock({ root: process.env.ORCA_LOCK_ROOT, name: "wp-release", timeoutMs: 1200 }, async () => {',
    '    process.stdout.write("TASK_RUNNING\\n");',
    '    await new Promise((resolve) => process.stdin.once("data", () => resolve()));',
    '    return "done";',
    '  });',
    '  process.stdout.write("RESULT " + JSON.stringify(result) + "\\n");',
    '  process.exit(0);',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'), ORCA_LOCK_ROOT: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { output += chunk; });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

  const started = Date.now();
  while (!output.includes('TASK_RUNNING')) {
    if (Date.now() - started > 5_000) throw new Error('task did not start');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  // Hold a live claim across the release window: the task has already run, so
  // the caller must not get a success result nor an invitation to retry it.
  const heldClaim = lockRecord({ pid: process.pid, token: 'b'.repeat(32) });
  await writeFile(claimPath, heldClaim, 'utf8');
  child.stdin!.write('continue\n', 'utf8');
  await exited;

  const match = /RESULT (\{.+\})/.exec(output);
  assert.ok(match, output);
  const result = JSON.parse(match![1]) as Record<string, unknown>;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RELEASE_FAILED');
  assert.equal(result.retryable, false);
  assert.equal(result.actionMayHaveRun, true);
  assert.equal(result.value, undefined);
  // The lock record is retained rather than falsely released.
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(await readFile(claimPath, 'utf8'), heldClaim);

  // Recovery path: free the claim after the holder has exited; the dead lock is
  // then recovered by a new acquisition, so no successful task is stranded.
  await rm(claimPath, { force: true });
  const recovered = await acquireProcessLock({ root, name, timeoutMs: 2_000 });
  assert.equal(recovered.ok, true);
  if (recovered.ok) assert.deepEqual(await recovered.lease.release(), { ok: true });
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(claimPath), false);
});

test('a throwing task with claim contention returns RELEASE_FAILED and the original cause', async () => {
  const root = await lockDir();
  const name = 'task-release-failure';
  const lockPath = path.join(root, `${name}.lock`);
  const claimPath = `${lockPath}.guard.claim`;
  const original = new Error('action failed after mutating state');

  const result = await withProcessLock({ root, name, timeoutMs: 0 }, async () => {
    // Keep a live claim across the release window, then throw as if the action
    // had already changed state.
    await writeFile(claimPath, lockRecord({ pid: process.pid, token: 'c'.repeat(32) }), 'utf8');
    throw original;
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'RELEASE_FAILED');
    assert.equal(result.reason, 'claim-contended');
    assert.equal(result.retryable, false);
    assert.equal(result.actionMayHaveRun, true);
    assert.equal(result.cause, original);
  }
  // Cleanup failure is surfaced instead of the ordinary task error, and no
  // blind deletion happened: the lock and the contended claim remain as evidence.
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(await readFile(claimPath, 'utf8').then((raw) => JSON.parse(raw).pid), process.pid);
  assert.equal(fs.existsSync(`${lockPath}.guard`), false);

  // Recovery requires the process that owns the record to exit (or an operator
  // to confirm no live holder); this fixture process simply clears its own files.
  await rm(claimPath, { force: true });
  await rm(lockPath, { force: true });
  assert.equal(fs.existsSync(claimPath), false);
});

test('combined acquisition error and guard cleanup failure retains the original cause', async () => {
  const root = await lockDir();
  const name = 'combined-acquire';
  const lockPath = path.join(root, `${name}.lock`);
  const guardPath = `${lockPath}.guard`;
  const claimPath = `${guardPath}.claim`;
  const fixturePid = 424242;
  const fixtureRecord = lockRecord({ pid: fixturePid, token: 'e'.repeat(32) });
  await writeFile(lockPath, fixtureRecord, 'utf8');

  // Child patches the real fs module before loading the production lock module:
  // when the guarded acquisition reads the fixture lock it installs a live claim
  // for its own PID and then throws. This is the reported combined failure,
  // reproduced without any production injection API.
  const script = [
    'const fs = require("node:fs");',
    'const fsp = require("node:fs").promises;',
    'const path = require("node:path");',
    'const root = process.env.ORCA_LOCK_ROOT;',
    'const name = "combined-acquire";',
    'const lockPath = path.join(root, name + ".lock");',
    'const claimPath = lockPath + ".guard.claim";',
    'let fired = false;',
    'const realWrite = fsp.writeFile;',
    'fsp.writeFile = async (p, data, options) => {',
    '  if (!fired && String(p) === lockPath) {',
    '    fired = true;',
    '    fs.writeFileSync(claimPath, JSON.stringify({ schemaVersion: 1, pid: process.pid, token: "f".repeat(32), kind: "process", label: "", createdAt: Date.now() }), "utf8");',
    '    throw new Error("original");',
    '  }',
    '  return realWrite(p, data, options);',
    '};',
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await acquireProcessLock({ root, name, timeoutMs: 0 });',
    '  const guardPath = lockPath + ".guard";',
    '  process.stdout.write("RESULT " + JSON.stringify({',
    '    ok: result.ok, code: result.ok ? null : result.code, reason: result.ok ? null : result.reason,',
    '    retryable: result.ok ? null : result.retryable, actionMayHaveRun: result.ok ? null : result.actionMayHaveRun,',
    '    cause: result.ok ? null : (result.cause && result.cause.message) || null,',
    '    lock: fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : null,',
    '    guard: fs.existsSync(guardPath) ? JSON.parse(fs.readFileSync(guardPath, "utf8")) : null,',
    '    claim: fs.existsSync(claimPath) ? JSON.parse(fs.readFileSync(claimPath, "utf8")) : null,',
    '  }) + "\\n");',
    '  process.exit(0);',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');
  const run = await runNodeScript(script, {
    ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
    ORCA_LOCK_ROOT: root,
  });
  const result = childResult(run);

  assert.equal(result.ok, false);
  assert.equal(result.code, 'RELEASE_FAILED');
  assert.equal(result.reason, 'claim-contended');
  assert.equal(result.retryable, false);
  assert.equal(result.actionMayHaveRun, false);
  assert.equal(result.cause, 'original');
  // The fixture lock and the contended live claim are untouched; the failed
  // guard is left as an explicit fail-closed record.
  assert.equal(result.lock, fixtureRecord);
  assert.equal((result.claim as Record<string, unknown>).pid, run.pid);
  assert.equal((result.guard as Record<string, unknown>).pid, run.pid);
  assert.equal(fs.existsSync(claimPath), true);
});

test('release distinguishes unreadable lock evidence from a readable missing record', async () => {
  const root = await lockDir();
  const name = 'lock-evidence';
  const acquired = await acquireProcessLock({ root, name });
  assert.equal(acquired.ok, true);
  if (!acquired.ok) return;
  const lockPath = acquired.lease.lockPath;

  // Replace the acquired record with a directory: readable absence/foreign bytes
  // are NOT_OWNER, but unreadable evidence is a cleanup failure.
  await rm(lockPath, { force: true });
  await mkdir(lockPath);
  const unreadable = await acquired.lease.release();
  assert.equal(unreadable.ok, false);
  if (!unreadable.ok) {
    assert.equal(unreadable.code, 'RELEASE_FAILED');
    assert.equal(unreadable.reason, 'lock-unreadable');
    assert.equal(unreadable.retryable, false);
  }
  assert.equal(fs.lstatSync(lockPath).isDirectory(), true);
  assert.equal(fs.existsSync(`${lockPath}.guard`), false);
  assert.equal(fs.existsSync(`${lockPath}.guard.claim`), false);

  // A genuinely readable missing record is still diagnosed as NOT_OWNER.
  const secondName = 'lock-gone';
  const second = await acquireProcessLock({ root, name: secondName });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  await rm(second.lease.lockPath, { force: true });
  const missing = await second.lease.release();
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, 'NOT_OWNER');
    assert.equal(missing.reason, 'not-owner');
  }
});

async function runInjectedRetryScenario(
  root: string,
  name: string,
  options: { code: string; mode: 'once' | 'persistent'; platform: 'win32' | 'linux'; startNow: number },
): Promise<Record<string, unknown>> {
  const script = [
    'const fs = require("node:fs");',
    'const fsp = require("node:fs").promises;',
    'const path = require("node:path");',
    'const platform = process.env.ORCA_PLATFORM;',
    'if (platform) Object.defineProperty(process, "platform", { value: platform, configurable: true });',
    'const root = process.env.ORCA_LOCK_ROOT;',
    'if (platform === "linux") {',
    '  // Keep real Windows fs/paths while making the lock module observe Linux',
    '  // platform semantics: substitute the path-guard validation module.',
    '  const pathGuardPath = path.join(path.dirname(require.resolve(process.env.ORCA_LOCKS_MODULE)), "oabc-path-guard.js");',
    '  const resolveWin = (input) => path.resolve(String(input));',
    '  require.cache[pathGuardPath] = { id: pathGuardPath, filename: pathGuardPath, loaded: true, exports: {',
    '    inspectLocalPathSpelling: (input) => ({ ok: true, value: { absolutePath: resolveWin(input), segments: [] } }),',
    '    resolveLocalRoot: (input) => ({ ok: true, absolutePath: resolveWin(input), realPath: resolveWin(input), exists: true, isDirectory: true }),',
    '  } };',
    '}',
    'const name = process.env.ORCA_LOCK_NAME;',
    'const claimPath = path.join(root, name + ".lock.guard.claim");',
    'const guardPath = path.join(root, name + ".lock.guard");',
    'const lockPath = path.join(root, name + ".lock");',
    'const startNow = Number(process.env.ORCA_START_NOW);',
    'let fakeNow = startNow;',
    'Date.now = () => fakeNow;',
    'const sleeps = [];',
    'const realSetTimeout = setTimeout;',
    'global.setTimeout = (fn, ms, ...args) => {',
    '  const delay = Number(ms) || 0;',
    '  sleeps.push(delay);',
    '  fakeNow += delay;',
    '  return realSetTimeout(fn, 0, ...args);',
    '};',
    'const mode = process.env.ORCA_MODE;',
    'const code = process.env.ORCA_CODE;',
    'let failures = mode === "once" ? 1 : Infinity;',
    'let readCalls = 0;',
    'const realRead = fsp.readFile;',
    'fsp.readFile = async (p, encoding) => {',
    '  if (String(p) === claimPath && failures > 0) {',
    '    failures -= 1;',
    '    readCalls += 1;',
    '    const error = new Error("injected " + code); error.code = code; throw error;',
    '  }',
    '  return realRead(p, encoding);',
    '};',
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await acquireProcessLock({ root, name, timeoutMs: 0 });',
    '  let release = null;',
    '  if (result.ok) release = await result.lease.release();',
    '  process.stdout.write("RESULT " + JSON.stringify({',
    '    ok: result.ok, code: result.ok ? null : result.code, reason: result.ok ? null : result.reason,',
    '    retryable: result.ok ? null : result.retryable,',
    '    sleeps, readCalls, elapsed: fakeNow - startNow,',
    '    release, claimExists: fs.existsSync(claimPath), guardExists: fs.existsSync(guardPath),',
    '    lockExists: fs.existsSync(lockPath),',
    '    claimPid: fs.existsSync(claimPath) ? JSON.parse(fs.readFileSync(claimPath, "utf8")).pid : null,',
    '  }) + "\\n");',
    '  process.exit(0);',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');
  const run = await runNodeScript(script, {
    ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
    ORCA_LOCK_ROOT: root,
    ORCA_LOCK_NAME: name,
    ORCA_CODE: options.code,
    ORCA_MODE: options.mode,
    ORCA_PLATFORM: options.platform,
    ORCA_START_NOW: String(options.startNow),
  });
  return childResult(run);
}

test('production lock API rejects legacy runtime overrides and cannot bypass serialization', async () => {
  const root = await lockDir();
  const name = 'seam-rejected';
  const lockPath = path.join(root, `${name}.lock`);
  const base = { root, name, timeoutMs: 0 };
  const fakeIo = {
    lstat: async () => ({}),
    readFile: async () => '{}',
    writeFile: async () => undefined,
    rm: async () => undefined,
    mkdir: async () => undefined,
  };
  const legacyCalls: Array<Record<string, unknown>> = [
    // Two independent in-memory I/O objects, as in the reported bypass.
    { ...base, io: fakeIo },
    { ...base, io: { ...fakeIo, readFile: async () => '{"schemaVersion":1}' } },
    { ...base, platform: 'linux' },
    { ...base, now: () => 0 },
    { ...base, sleep: async () => undefined },
    { ...base, isProcessAlive: () => false },
  ];
  const untypedAcquire = acquireProcessLock as unknown as (
    options: unknown,
  ) => Promise<{ ok: boolean; code?: string }>;

  for (const legacy of legacyCalls) {
    const rejected = await untypedAcquire(legacy);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'INVALID_INPUT');
    // Rejected before any lock action: no lock, guard or claim was created.
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.guard`), false);
    assert.equal(fs.existsSync(`${lockPath}.guard.claim`), false);
  }

  // With the real API only one live lease can exist, backed by a real record.
  const first = await acquireProcessLock({ root, name, timeoutMs: 0 });
  assert.equal(first.ok, true);
  const second = await acquireProcessLock({ root, name, timeoutMs: 0 });
  assert.equal(second.ok, false);
  if (!second.ok) {
    assert.equal(second.code, 'LOCKED');
    assert.equal(second.holder?.pid, process.pid);
  }
  assert.equal(fs.existsSync(lockPath), true);
  assert.equal(await readFile(lockPath, 'utf8').then((raw) => JSON.parse(raw).pid), process.pid);
  if (first.ok) assert.deepEqual(await first.lease.release(), { ok: true });
  assert.equal(fs.existsSync(lockPath), false);

  // The test seam is absent from the public module's runtime export surface.
  for (const key of [
    'LockIoOverrides',
    'LockIo',
    'LockRuntime',
    'createProductionRuntime',
    'createTestLockRuntime',
    'acquireProcessLockForTest',
  ]) {
    assert.equal(key in publicLocks, false, key);
  }
});

test('Windows transient errors retry once and succeed within the bounded budget', async () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const root = await lockDir();
    const name = `inject-once-${code.toLowerCase()}`;
    const result = await runInjectedRetryScenario(root, name, {
      code,
      mode: 'once',
      platform: 'win32',
      startNow: 1_000,
    });

    assert.equal(result.ok, true, code);
    const sleeps = result.sleeps as number[];
    assert.equal(sleeps.length, 1, code);
    assert.equal(result.elapsed, sleeps[0], code);
    assert.equal(sleeps[0] <= 25, true, code);
    assert.equal((result.elapsed as number) < 750, true, code);
    assert.deepEqual(result.release, { ok: true }, code);
    assert.equal(result.claimExists, false, code);
    assert.equal(result.lockExists, false, code);
  }
});

test('persistent Windows transient errors exhaust the budget, fail closed and preserve evidence', async () => {
  const root = await lockDir();
  const name = 'inject-persistent';
  const result = await runInjectedRetryScenario(root, name, {
    code: 'EPERM',
    mode: 'persistent',
    platform: 'win32',
    startNow: 5_000,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOCK_UNSAFE');
  assert.equal(result.reason, 'claim-release-failed');
  assert.equal(result.retryable, false);
  const elapsed = result.elapsed as number;
  assert.equal(elapsed >= 750, true, `elapsed ${elapsed}`);
  assert.equal(elapsed < 800, true, `elapsed ${elapsed}`);
  const sleeps = result.sleeps as number[];
  assert.equal(sleeps.length > 1, true, `sleeps ${sleeps.length}`);
  assert.equal(result.readCalls, sleeps.length + 1);
  // No deletion of unreadable evidence, and no guard/lock was published.
  assert.equal(result.claimExists, true);
  assert.equal(result.guardExists, false);
  assert.equal(result.lockExists, false);
  const claimPath = path.join(root, `${name}.lock.guard.claim`);
  assert.equal(await readFile(claimPath, 'utf8').then((raw) => JSON.parse(raw).pid), Number(result.claimPid));
});

test('non-retryable and non-Windows errors are never retried and preserve evidence', async () => {
  const cases: Array<{ code: string; platform: 'win32' | 'linux' }> = [
    { code: 'EIO', platform: 'win32' },
    { code: 'EAGAIN', platform: 'win32' },
    { code: 'EMFILE', platform: 'win32' },
    { code: 'ENFILE', platform: 'win32' },
    { code: 'EPERM', platform: 'linux' },
  ];

  for (const entry of cases) {
    const root = await lockDir();
    const name = `inject-no-retry-${entry.code.toLowerCase()}-${entry.platform}`;
    const result = await runInjectedRetryScenario(root, name, {
      code: entry.code,
      mode: 'persistent',
      platform: entry.platform,
      startNow: 7_000,
    });

    const label = `${entry.platform}/${entry.code}`;
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'LOCK_UNSAFE', label);
    assert.equal(result.reason, 'claim-release-failed', label);
    assert.equal(result.retryable, false, label);
    assert.deepEqual(result.sleeps, [], label);
    assert.equal(result.elapsed, 0, label);
    assert.equal(result.readCalls, 1, label);
    assert.equal(result.claimExists, true, label);
    assert.equal(result.guardExists, false, label);
    assert.equal(result.lockExists, false, label);
  }
});

test('competing stale reclaimers never double-acquire or delete a live owner', async () => {
  const root = await lockDir();
  const pid = await deadPid();
  const lockPath = path.join(root, 'brawl.lock');
  const guardPath = `${lockPath}.guard`;
  const sentinel = path.join(root, 'held.sentinel');
  await writeFile(lockPath, lockRecord({ pid, token: '7'.repeat(32) }), 'utf8');
  await writeFile(guardPath, lockRecord({ pid, token: '8'.repeat(32) }), 'utf8');

  const script = [
    'const fs = require("node:fs");',
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await acquireProcessLock({ root: process.env.ORCA_LOCK_ROOT, name: "brawl", timeoutMs: 8000, pollIntervalMs: 2 });',
    '  if (!result.ok) { process.stdout.write("NOLOCK " + result.code + " " + (result.reason || "none") + "\\n"); process.exit(0); }',
    '  let doubled = false;',
    '  try { fs.writeFileSync(process.env.ORCA_SENTINEL, String(process.pid), { flag: "wx" }); }',
    '  catch { doubled = true; }',
    '  await new Promise((resolve) => setTimeout(resolve, 40));',
    '  if (!doubled) fs.rmSync(process.env.ORCA_SENTINEL, { force: true });',
    '  const released = await result.lease.release();',
    '  process.stdout.write((doubled ? "DOUBLE" : released.ok ? "OK" : "RELEASE_FAIL") + "\\n");',
    '  process.exit(0);',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');

  const runs = Array.from({ length: 6 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
        ORCA_LOCK_ROOT: root,
        ORCA_SENTINEL: sentinel,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let output = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', () => resolve(output.trim()));
  }));

  const results = await Promise.all(runs);
  assert.equal(results.some((line) => line.includes('DOUBLE')), false, results.join(','));
  assert.equal(results.some((line) => line.startsWith('ERROR')), false, results.join(','));
  assert.equal(results.filter((line) => line === 'OK').length >= 2, true, results.join(','));
  for (const line of results) {
    // Strict: only a successful round or ordinary contention is acceptable.
    // A fail-closed cleanup result must be treated as a defect here; the reason
    // is included in the message by the child output.
    assert.ok(
      line === 'OK' || /^NOLOCK (LOCK_TIMEOUT|LOCKED)( |$)/.test(line),
      line,
    );
  }
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(guardPath), false);
  assert.equal(fs.existsSync(`${guardPath}.claim`), false);
  assert.equal(fs.existsSync(sentinel), false);
});

test('scheduler locks isolate cadences and reject invalid cadence keys', async () => {
  const root = await lockDir();
  assert.equal(schedulerLockName('daily'), 'scheduler-daily');
  assert.equal(schedulerLockName('Daily'), null);
  assert.equal(schedulerLockName('../x'), null);

  const daily = await acquireSchedulerLock({ root, cadenceKey: 'daily' });
  assert.equal(daily.ok, true);
  if (!daily.ok) return;
  const dailyAgain = await acquireSchedulerLock({ root, cadenceKey: 'daily', timeoutMs: 0 });
  assert.equal(dailyAgain.ok, false);
  if (!dailyAgain.ok) assert.equal(dailyAgain.holder?.kind, 'scheduler');

  const weekly = await acquireSchedulerLock({ root, cadenceKey: 'weekly', timeoutMs: 0 });
  assert.equal(weekly.ok, true);
  if (weekly.ok) await weekly.lease.release();
  await daily.lease.release();

  const invalid = await acquireSchedulerLock({ root, cadenceKey: '' });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, 'INVALID_INPUT');
});

test('withProcessLock always releases and invalid options are rejected', async () => {
  const root = await lockDir();
  await assert.rejects(
    withProcessLock({ root, name: 'task' }, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(fs.existsSync(path.join(root, 'task.lock')), false);

  const relativeRoot = await acquireProcessLock({ root: 'relative', name: 'x' });
  assert.equal(relativeRoot.ok, false);
  if (!relativeRoot.ok) assert.equal(relativeRoot.code, 'INVALID_INPUT');

  for (const name of ['', 'Upper', 'with space', '../x', 'x'.repeat(80)]) {
    const result = await acquireProcessLock({ root, name });
    assert.equal(result.ok, false, name);
    if (!result.ok) assert.equal(result.code, 'INVALID_INPUT', name);
  }
  assert.equal((await acquireProcessLock({ root, name: 'x', timeoutMs: -1 })).ok, false);
});

function startLockHolder(env: Record<string, string>): Promise<{ child: ChildProcess; pid: number; ready: Promise<void> }> {
  const script = [
    'const readline = require("node:readline");',
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const result = await acquireProcessLock({ root: process.env.ORCA_LOCK_ROOT, name: process.env.ORCA_LOCK_NAME, timeoutMs: 0 });',
    '  if (!result.ok) { process.stdout.write("FAILED\\n"); process.exit(0); }',
    '  process.stdout.write("READY " + process.pid + "\\n");',
    '  const rl = readline.createInterface({ input: process.stdin });',
    '  rl.on("line", async (line) => { if (line.trim() === "release") { const released = await result.lease.release(); process.stdout.write((released.ok ? "RELEASED" : "RELEASEFAIL " + released.code + " " + released.reason) + "\\n"); process.exit(0); } });',
    '})().catch((error) => { console.error(error); process.exit(1); });',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let buffer = '';
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.includes('READY ')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!buffer.includes('READY ')) reject(new Error(`holder exited before ready (${code})`));
    });
  });
  return Promise.resolve({ child, pid: child.pid ?? -1, ready });
}

test('cross-process contention sees a live holder and recovers after the holder dies', async () => {
  const root = await lockDir();
  const holder = await startLockHolder({
    ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
    ORCA_LOCK_ROOT: root,
    ORCA_LOCK_NAME: 'cross',
  });
  await holder.ready;

  const contended = await acquireProcessLock({ root, name: 'cross', timeoutMs: 0 });
  assert.equal(contended.ok, false);
  if (!contended.ok) {
    assert.equal(contended.code, 'LOCKED');
    assert.equal(contended.holder?.pid, holder.pid);
  }

  holder.child.stdin!.write('release\n');
  await new Promise<void>((resolve) => holder.child.once('exit', () => resolve()));
  const afterRelease = await acquireProcessLock({ root, name: 'cross', timeoutMs: 500 });
  assert.equal(afterRelease.ok, true);
  if (afterRelease.ok) await afterRelease.lease.release();

  // Kill before release: the next acquirer recovers the dead owner's lock.
  const dying = await startLockHolder({
    ORCA_LOCKS_MODULE: path.join(__dirname, 'oabc-locks'),
    ORCA_LOCK_ROOT: root,
    ORCA_LOCK_NAME: 'crash',
  });
  await dying.ready;
  dying.child.kill();
  await new Promise<void>((resolve) => dying.child.once('exit', () => resolve()));
  const recovered = await acquireProcessLock({ root, name: 'crash', staleGraceMs: 0, timeoutMs: 500 });
  assert.equal(recovered.ok, true);
  if (recovered.ok) await recovered.lease.release();
});

// ---------------------------------------------------------------------------
// Feature flags
// ---------------------------------------------------------------------------

test('all OABC feature flags default to OFF and no write action is enabled', () => {
  const flags = defaultFeatureFlags();
  assert.deepEqual(flags.enabledWriteFlags(), []);
  for (const id of Object.keys(OABC_FEATURE_FLAGS)) {
    assert.equal(flags.isEnabled(id), false, id);
  }
  const listed = listOabcFeatureFlags();
  assert.equal(listed.length, Object.keys(OABC_FEATURE_FLAGS).length);
  for (const entry of listed) {
    assert.equal(entry.enabled, false);
    assert.equal(entry.definitionDefault, false);
    assert.equal(entry.overridden, false);
  }
  assert.equal(WRITE_CAPABLE_FLAG_IDS.length > 0, true);
  assert.equal(WRITE_CAPABLE_FLAG_IDS.every((id) => OABC_FEATURE_FLAGS[id].write), true);
  assert.equal(flags.isEnabled('notAFlag'), false);
});

test('feature flag overrides must be explicit booleans and unknown IDs are rejected', () => {
  const flags = createFeatureFlags({ gitManagedCleanup: true });
  assert.equal(flags.isEnabled('gitManagedCleanup'), true);
  assert.deepEqual(flags.enabledWriteFlags(), ['gitManagedCleanup']);
  assert.equal(flags.isEnabled('backupRun'), false);

  assert.throws(() => createFeatureFlags({ notAFlag: true }), (error: unknown) => error instanceof FeatureFlagError && error.code === 'UNKNOWN_FLAG');
  assert.throws(() => createFeatureFlags({ backupRun: 'yes' as unknown as boolean }), FeatureFlagError);
  assert.throws(() => flags.assertEnabled('backupRun'), (error: unknown) => error instanceof FeatureFlagError && error.code === 'FEATURE_DISABLED');
  assert.throws(() => flags.assertEnabled('notAFlag'), (error: unknown) => error instanceof FeatureFlagError && error.code === 'UNKNOWN_FLAG');
});

test('startup OABC_ENABLE_P3_LOCAL switch stays OFF for unset and non-exact values', () => {
  const flagIds = Object.keys(OABC_FEATURE_FLAGS) as Array<keyof typeof OABC_FEATURE_FLAGS>;
  const values: Array<string | undefined> = [undefined, '', '0', 'true', '1 ', ' 1', '01', 'TRUE', 'on'];
  assert.equal(flagIds.length, 11);
  for (const value of values) {
    try {
      // Seed a non-default state so the OFF path must actively reset all flags.
      setOabcFeatureFlags(Object.fromEntries(flagIds.map((id) => [id, true])));
      applyOabcP3LocalStartupFlags(value);
      const current = getOabcFeatureFlags();
      for (const id of flagIds) assert.equal(current.isEnabled(id), false, `${String(value)}:${id}`);
      assert.deepEqual(current.enabledWriteFlags(), []);
    } finally {
      setOabcFeatureFlags({});
    }
  }
});

test('startup OABC_ENABLE_P3_LOCAL=1 enables exactly 8 flags and keeps 3 OFF', () => {
  const enabled = [
    'brokerInvoke',
    'backupRun',
    'backupRestore',
    'backupPurge',
    'schedulerBackup',
    'profileActivate',
    'quotaPolicyWrite',
    'rulesApply',
  ];
  const stayOff = ['updateInstall', 'gitManagedCleanup', 'projectScaffold'];
  assert.deepEqual([...enabled, ...stayOff].sort(), Object.keys(OABC_FEATURE_FLAGS).sort());
  try {
    applyOabcP3LocalStartupFlags('1');
    const current = getOabcFeatureFlags();
    for (const id of enabled) assert.equal(current.isEnabled(id), true, id);
    for (const id of stayOff) assert.equal(current.isEnabled(id), false, id);
    assert.deepEqual(current.enabledWriteFlags().slice().sort(), enabled.filter((id) => id !== 'brokerInvoke').sort());
    assert.deepEqual(
      current.list().filter((entry) => entry.enabled).map((entry) => entry.id).sort(),
      enabled.slice().sort(),
    );
  } finally {
    setOabcFeatureFlags({});
  }
});

// ---------------------------------------------------------------------------
// Operation registry
// ---------------------------------------------------------------------------

function sampleArgs(operation: OabcOperationDefinition): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(operation.args)) {
    switch (spec.type) {
      case 'id': args[name] = 'opaque-id'; break;
      case 'string': args[name] = 'plain label'; break;
      case 'enum': args[name] = spec.values[0]; break;
      case 'integer': args[name] = spec.min; break;
      case 'boolean': args[name] = true; break;
      case 'idArray': args[name] = ['opaque-id']; break;
    }
  }
  return args;
}

test('default operation registry denies every operation, including all write actions', () => {
  const registry = createDefaultOperationRegistry();
  const flags = defaultFeatureFlags();
  assert.equal(registry.list().length, OABC_PROPOSED_OPERATIONS.length);
  for (const operation of registry.list()) {
    const decision = registry.decide(
      { id: operation.id, args: sampleArgs(operation) },
      { flags, ownerPc: true, transport: operation.transports[0], confirm: true },
    );
    assert.equal(decision.ok, false, operation.id);
    if (!decision.ok) assert.equal(decision.code, 'broker-disabled', operation.id);

    if (isWriteLikeOperation(operation.kind)) {
      assert.equal(operation.ownerPcOnly, true, operation.id);
      assert.notEqual(operation.confirmation, 'none', operation.id);
      assert.equal(flags.enabledWriteFlags().length, 0);
    }
  }
});

test('operation registry registration rejects unknown fields, forbidden args and unsafe definitions', () => {
  const registry = new OperationRegistry();
  const base: OabcOperationDefinition = {
    id: 'test.read',
    kind: 'read',
    transports: ['ipc'],
    summary: 'test',
    args: { profileId: { type: 'id' } },
    requiredFlags: ['brokerInvoke'],
    ownerPcOnly: false,
    confirmation: 'none',
  };
  assert.throws(() => registry.register({ ...base, handler: 'run' }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, args: { filePath: { type: 'id' } } }), (error: unknown) => error instanceof OperationRegistryError && error.code === 'FORBIDDEN_ARGUMENT_NAME');
  for (const name of ['path', 'root', 'cwd', 'command', 'shell', 'argv', 'env', 'script', 'url']) {
    assert.throws(() => registry.register({ ...base, args: { [name]: { type: 'id' } } }), OperationRegistryError, name);
  }
  assert.throws(() => registry.register({ ...base, kind: 'write', ownerPcOnly: false, confirmation: 'preview' }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, kind: 'write', ownerPcOnly: true, confirmation: 'none' }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, kind: 'read', confirmation: 'preview', args: {} }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, requiredFlags: ['profileActivate'] }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, requiredFlags: ['brokerInvoke', 'doesNotExist' as never] }), (error: unknown) => error instanceof OperationRegistryError && error.code === 'UNKNOWN_FLAG');
  assert.throws(() => registry.register({ ...base, transports: ['scheduler'] }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, args: { value: { type: 'path' as never } } }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, args: { value: { type: 'enum', values: ['a', 'a'] } } }), OperationRegistryError);
  assert.throws(() => registry.register({ ...base, args: { value: { type: 'integer', min: 5, max: 1 } } }), OperationRegistryError);

  const accepted = registry.register(base);
  assert.equal(accepted.id, 'test.read');
  assert.ok(Object.isFrozen(accepted));
  assert.ok(Object.isFrozen(accepted.args));
  assert.throws(() => registry.register(base), (error: unknown) => error instanceof OperationRegistryError && error.code === 'DUPLICATE_OPERATION');
});

test('operation authorization requires flags, owner PC, transport and confirmation', () => {
  const registry = createDefaultOperationRegistry();
  const args = { profileId: 'profile-id', expectedRevision: 3 };
  const request = { id: 'profile.activate', args };

  assert.equal(registry.decide(request, { flags: defaultFeatureFlags(), ownerPc: true, transport: 'http', confirm: true }).code, 'broker-disabled');
  assert.equal(registry.decide(request, {
    flags: createFeatureFlags({ brokerInvoke: true }),
    ownerPc: true,
    transport: 'http',
    confirm: true,
  }).code, 'flag-disabled');
  const enabled = createFeatureFlags({ brokerInvoke: true, profileActivate: true });
  assert.equal(registry.decide(request, { flags: enabled, ownerPc: false, transport: 'http', confirm: true }).code, 'owner-pc-required');
  assert.equal(registry.decide(request, { flags: enabled, ownerPc: true, transport: 'http', confirm: false }).code, 'confirmation-required');
  assert.equal(registry.decide(request, { flags: enabled, ownerPc: true, transport: 'broker', confirm: true }).code, 'transport-not-allowed');
  assert.equal(registry.decide({ id: 'missing.operation', args: {} }, { flags: enabled, ownerPc: true, transport: 'http' }).code, 'unknown-operation');
  assert.equal(registry.decide(null, { flags: enabled, ownerPc: true, transport: 'http' }).code, 'unknown-operation');
  assert.equal(registry.decide(request, { flags: enabled, ownerPc: true, transport: 'bogus' as never }).code, 'unknown-transport');

  const allowed = registry.decide(request, { flags: enabled, ownerPc: true, transport: 'http', confirm: true });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    assert.equal(allowed.operation.id, 'profile.activate');
    assert.equal(allowed.normalizedArgs.profileId, 'profile-id');
    assert.ok(Object.isFrozen(allowed.normalizedArgs));
  }
  assert.throws(
    () => registry.assertAllowed(request, { flags: defaultFeatureFlags(), ownerPc: true, transport: 'http', confirm: true }),
    OperationDeniedError,
  );
});

test('operation arguments reject raw paths, unknown/missing keys and path-like values', () => {
  const registry = createDefaultOperationRegistry();
  const flags = createFeatureFlags({ brokerInvoke: true, profileActivate: true });
  const context = { flags, ownerPc: true, transport: 'http' as const, confirm: true };
  const valid = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: 1 } };
  assert.equal(registry.decide(valid, context).ok, true);

  const rawPath = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: 1, path: 'C:\\bots' } };
  assert.equal(registry.decide(rawPath, context).code, 'forbidden-argument');
  const command = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: 1, command: 'rm -rf' } };
  assert.equal(registry.decide(command, context).code, 'forbidden-argument');
  const extra = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: 1, note: 'x' } };
  assert.equal(registry.decide(extra, context).code, 'unexpected-argument');
  const missing = { id: 'profile.activate', args: { profileId: 'profile-id' } };
  assert.equal(registry.decide(missing, context).code, 'missing-argument');
  const traversalId = { id: 'profile.activate', args: { profileId: '../escape', expectedRevision: 1 } };
  assert.equal(registry.decide(traversalId, context).code, 'invalid-argument');
  const badInteger = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: -1 } };
  assert.equal(registry.decide(badInteger, context).code, 'invalid-argument');
  const fractional = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: 1.5 } };
  assert.equal(registry.decide(fractional, context).code, 'invalid-argument');
  const nested = { id: 'profile.activate', args: { profileId: 'profile-id', expectedRevision: { value: 1 } } };
  assert.equal(registry.decide(nested, context).code, 'invalid-argument');
  const nullArgs = { id: 'profile.activate', args: null };
  assert.equal(registry.decide(nullArgs, context).code, 'invalid-argument');
  const shellField = { id: 'profile.activate', args: valid.args, shell: true };
  assert.equal(registry.decide(shellField, context).code, 'forbidden-argument');
  const extraField = { id: 'profile.activate', args: valid.args, note: 'x' };
  assert.equal(registry.decide(extraField, context).code, 'unexpected-argument');

  const custom = new OperationRegistry();
  custom.register({
    id: 'test.label',
    kind: 'read',
    transports: ['ipc'],
    summary: 'test label',
    args: { label: { type: 'string', maxLength: 20 } },
    requiredFlags: ['brokerInvoke'],
    ownerPcOnly: false,
    confirmation: 'none',
  });
  const readContext = { flags: createFeatureFlags({ brokerInvoke: true }), ownerPc: false, transport: 'ipc' as const };
  assert.equal(custom.decide({ id: 'test.label', args: { label: 'fine label' } }, readContext).ok, true);
  assert.equal(custom.decide({ id: 'test.label', args: { label: 'C:\\bots' } }, readContext).code, 'invalid-argument');
  assert.equal(custom.decide({ id: 'test.label', args: { label: '..' } }, readContext).code, 'invalid-argument');
});

test('proposed operation catalog has no path/shell argument types and every write op is gated', () => {
  const allowedSpecTypes = new Set(['id', 'string', 'enum', 'integer', 'boolean', 'idArray']);
  for (const operation of OABC_PROPOSED_OPERATIONS) {
    assert.equal(operation.requiredFlags.includes('brokerInvoke'), true, operation.id);
    for (const [name, spec] of Object.entries(operation.args)) {
      assert.equal(allowedSpecTypes.has(spec.type), true, `${operation.id}.${name}`);
      assert.doesNotMatch(
        name,
        /^(path|file|dir|cwd|root|shell|cmd|command|argv|exec|env|script|url|uri)|(path|paths|root|roots|cwd|dir|dirs|directory|file|files|filename|shell|command|commands|argv|exec|env|environment|script|url|uri)$/i,
        `${operation.id}.${name}`,
      );
    }
    if (isWriteLikeOperation(operation.kind)) {
      assert.equal(operation.requiredFlags.length >= 2, true, operation.id);
      assert.equal(operation.ownerPcOnly, true, operation.id);
      assert.notEqual(operation.confirmation, 'none', operation.id);
      const assertAtLeastOneWriteFlag = operation.requiredFlags.some(
        (flag) => flag !== 'brokerInvoke' && OABC_FEATURE_FLAGS[flag].write,
      );
      assert.equal(assertAtLeastOneWriteFlag, true, operation.id);
    }
  }
  assert.ok(Object.isFrozen(OABC_PROPOSED_OPERATIONS));
});

test('a source checkout cwd suppresses live remote access even with a valid marker data dir', async () => {
  const root = await createSuiteTempDir('remote-checkout-guard-');
  try {
    const checkout = path.join(root, 'checkout');
    const nested = path.join(checkout, 'src', 'deep');
    const installedCwd = path.join(root, 'installed-app');
    const dataDir = path.join(root, 'installed-data');
    await mkdir(nested, { recursive: true });
    await mkdir(installedCwd, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(checkout, '.git'), 'gitdir: elsewhere\n');
    await writeFile(path.join(dataDir, LIVE_INSTALL_MARKER_FILE), JSON.stringify({ live: true }));

    const harnessFree = { env: {}, execArgv: [], argv: ['node', 'dist/server.js'] };

    // The checkout marker may be a `.git` file (worktree) or directory; the
    // walk starts at cwd and covers every ancestor.
    assert.equal(isDevelopmentCheckout(nested), true);
    assert.equal(
      isDevelopmentCheckout(checkout, (candidate) => candidate === path.join(checkout, '.git')),
      true,
    );
    assert.equal(
      isDevelopmentCheckout(nested, () => false),
      false,
      'a synthetic ancestor walk without a .git entry is not a checkout',
    );

    // DATA_DIR / ORCA_CONSOLE_DATA_DIR may point at a real marker directory,
    // but running the backend from the checkout must stay fake.
    assert.equal(hasLiveInstallMarker(dataDir), true);
    assert.equal(isLiveDataDir({ dataDir, cwd: nested, ...harnessFree }), false);
    assert.equal(remoteAccessProviderMode({ dataDir, cwd: nested, ...harnessFree }), 'fake');

    // The same marker data dir from a non-checkout cwd is still live, so the
    // rule narrows identity instead of disabling the live provider outright.
    assert.equal(isLiveDataDir({ dataDir, cwd: installedCwd, ...harnessFree }), true);
    assert.equal(remoteAccessProviderMode({ dataDir, cwd: installedCwd, ...harnessFree }), 'live');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

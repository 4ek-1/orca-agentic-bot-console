import { test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const projectRoot = path.resolve(__dirname, '..');
const dist = path.join(projectRoot, 'dist');
const childProcess = require('node:child_process') as { execFileSync: typeof execFileSync };

interface ArtifactRules {
  DIST_FILES: string[];
  DIST_DIRECTORIES: string[];
  BRAND_ASSET_FILES: string[];
  PUBLIC_FILES: string[];
  PUBLIC_DIRECTORIES: string[];
  TAURI_ICON_FILES: string[];
  TAURI_BUNDLE_ICON_FILES: string[];
  PACKAGE_FILES: string[];
  PACKAGE_FILES_FIELD: string[];
  PACKAGED_SCRIPT_FILES: string[];
  PACKAGED_ROOT_FILES: string[];
  findArtifactContractProblem(): string | null;
  findForbiddenContent(text: string): string | null;
  isNormalizedRelativePath(value: unknown): boolean;
  validateTauriResources(resources: unknown): { ok: boolean; reason?: string; detail?: string };
  TAURI_BINARY_PATCHING_DISABLED_FLAG: string;
  TAURI_BUILD_COMMAND: string[];
  TAURI_AUTHENTICODE_SIGNING_KEYS: string[];
  TAURI_WINDOWS_PLATFORM_CONFIG_JSON: string;
  TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED: string[];
  findAuthenticodeSigningKeys(tauriConfig: unknown): string[];
  findAuthenticodeSigningKeysInConfigText(text: string): string[];
  findAuthenticodeSigningKeysDeep(tauriConfig: unknown): string[];
  inspectTauriWindowsPlatformConfig(
    source: string | null,
  ): { ok: boolean; reason?: string; signingKeys: string[] };
}

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<ArtifactRules>;

async function loadArtifactRules(): Promise<ArtifactRules> {
  return dynamicImport(pathToFileURL(path.join(projectRoot, 'scripts', 'artifact-rules.mjs')).href);
}

interface TauriBuildModule {
  readTauriConfig(rootDir?: string): unknown;
  buildTauriArgs(options?: {
    unsigned?: boolean;
    config?: unknown;
    rootDir?: string;
    cliArgs?: string[];
    env?: NodeJS.ProcessEnv;
  }): string[];
  assertTauriWindowsPlatformConfig(tauriDir: string): void;
  assertTauriCliConfigArgs(cliArgs: string[], options?: { cwd?: string }): void;
  assertDefaultCargoTargetSettings(options?: {
    env?: NodeJS.ProcessEnv;
    cliArgs?: string[];
    rootDir?: string;
  }): void;
}

const dynamicImportTauriBuild = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<TauriBuildModule>;

async function loadTauriBuild(): Promise<TauriBuildModule> {
  return dynamicImportTauriBuild(pathToFileURL(path.join(projectRoot, 'scripts', 'tauri-build.mjs')).href);
}

interface ArtifactTreeError extends Error {
  code: string;
  detail: string;
}

interface ArtifactTree {
  verifyPackageLayout(projectRoot: string): {
    files: number;
    distFiles: number;
    publicFiles: number;
    scriptFiles: number;
    rootFiles: number;
  };
}

const dynamicImportTree = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<ArtifactTree>;

async function loadArtifactTree(): Promise<ArtifactTree> {
  return dynamicImportTree(pathToFileURL(path.join(projectRoot, 'scripts', 'artifact-tree.mjs')).href);
}

function assertVerifierFailure(run: () => unknown, pattern: RegExp): void {
  assert.throws(run, (error: unknown) => {
    const failure = error as ArtifactTreeError;
    if (!(error instanceof Error)) return false;
    if (!pattern.test(`${failure.code}:${failure.detail}`)) return false;
    return true;
  });
}

async function packageFixture(): Promise<string> {
  const directory = await createSuiteTempDir('orca-verify-package-');
  for (const tree of ['dist', 'public', 'scripts']) {
    const destination = path.join(directory, tree);
    await mkdir(destination, { recursive: true });
    await copyDist(path.join(projectRoot, tree), destination);
  }
  for (const file of ['package.json', 'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.txt']) {
    await copyFile(path.join(projectRoot, file), path.join(directory, file));
  }
  return directory;
}

/**
 * Make a fixture file unreadable without deleting it, so the verifier's read
 * failure path can be exercised. Returns a restore function, or null when the
 * platform/tooling cannot deny read access deterministically.
 */
function tryMakeUnreadable(file: string): (() => void) | null {
  try {
    if (process.platform === 'win32') {
      const identity = process.env.USERDOMAIN
        ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
        : process.env.USERNAME;
      if (!identity) return null;
      execFileSync('icacls', [file, '/deny', `${identity}:(R)`], { stdio: 'ignore' });
      try {
        fs.readFileSync(file);
      } catch {
        return () => {
          execFileSync('icacls', [file, '/remove:d', identity], { stdio: 'ignore' });
        };
      }
      execFileSync('icacls', [file, '/remove:d', identity], { stdio: 'ignore' });
      return null;
    }
    fs.chmodSync(file, 0o000);
    try {
      fs.readFileSync(file);
    } catch {
      return () => fs.chmodSync(file, 0o600);
    }
    fs.chmodSync(file, 0o600);
    return null;
  } catch {
    return null;
  }
}

async function copyDist(source: string, destination: string): Promise<void> {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await mkdir(path.join(destination, entry.name), { recursive: true });
      await copyDist(path.join(source, entry.name), path.join(destination, entry.name));
      continue;
    }
    await copyFile(path.join(source, entry.name), path.join(destination, entry.name));
  }
}

interface VerifierRun {
  status: number;
  stdout: string;
  stderr: string;
}

function runVerifierArgs(extraArgs: string[]): VerifierRun {
  const args = ['scripts/verify-production-dist.mjs', ...extraArgs];
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? -1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

function runVerifier(fixtureDist?: string): VerifierRun {
  return runVerifierArgs(fixtureDist ? ['--dist', fixtureDist] : []);
}

function runVerifierInRoot(rootDir: string): VerifierRun {
  const script = path.join(rootDir, 'scripts', 'verify-production-dist.mjs');
  try {
    const stdout = execFileSync(process.execPath, [script], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? -1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    };
  }
}

async function verifierFixture(): Promise<string> {
  const directory = await createSuiteTempDir('orca-verify-dist-');
  await copyDist(dist, directory);
  return directory;
}

async function tauriVerifierFixture(): Promise<string> {
  const directory = await createSuiteTempDir('orca-verify-tauri-root-');
  for (const name of ['scripts', 'dist', 'public']) {
    fs.cpSync(path.join(projectRoot, name), path.join(directory, name), { recursive: true });
  }
  fs.cpSync(
    path.join(projectRoot, 'src-tauri', 'icons'),
    path.join(directory, 'src-tauri', 'icons'),
    { recursive: true },
  );
  await copyFile(
    path.join(projectRoot, 'src-tauri', 'tauri.conf.json'),
    path.join(directory, 'src-tauri', 'tauri.conf.json'),
  );
  for (const name of ['package.json', 'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.txt']) {
    await copyFile(path.join(projectRoot, name), path.join(directory, name));
  }
  return directory;
}

async function publicFixture(): Promise<string> {
  const directory = await createSuiteTempDir('orca-verify-public-');
  await copyDist(path.join(projectRoot, 'public'), directory);
  return directory;
}

function walkFiles(directory: string, relative = ''): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const rel = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(path.join(directory, entry.name), rel));
    else files.push(rel.replaceAll('\\', '/'));
  }
  return files;
}

test('clean production build contains exactly the allowlisted production files', async () => {
  assert.equal(fs.existsSync(dist), true, 'dist is missing; run npm run build first');
  const rules = await loadArtifactRules();
  const files = walkFiles(dist).sort();
  assert.deepEqual(files, [...rules.DIST_FILES].sort(), 'production dist file allowlist mismatch');
  for (const file of files) {
    assert.doesNotMatch(file, /\.test\.(js|d\.ts)$/i, file);
    assert.doesNotMatch(file, /(^|\/)(test-support|oabc-locks-core|fixtures?)([/.]|$)/i, file);
  }
  const locks = require(path.join(dist, 'oabc-locks.js')) as Record<string, unknown>;
  for (const key of [
    'createProductionRuntime',
    'createTestLockRuntime',
    'acquireProcessLockForTest',
    'withProcessLockForTest',
    'acquireSchedulerLockForTest',
    'LockIoOverrides',
    'LockIo',
    'LockRuntime',
  ]) {
    assert.equal(key in locks, false, key);
  }
});

test('production retention and restore planners are pure and carry no test hooks', () => {
  for (const name of ['oabc-backup-retention.js', 'oabc-backup-restore.js']) {
    const entry = path.join(dist, name);
    assert.equal(fs.existsSync(entry), true, `${name} missing`);
    const source = fs.readFileSync(entry, 'utf8');
    assert.equal(source.includes('node:fs'), false, `${name} imports filesystem`);
    for (const token of [
      'loadBackupModuleWithSyntheticAcl',
      'withInjectedWriteFailure',
      'createSyntheticBackupRootCapability',
      'backupCapabilityPayload',
      'BACKUP_CAPABILITY_PRIVATE_KEY',
      'TEST_PRIVATE_KEY',
      'aclInspector',
      'allowSyntheticAcl',
    ]) {
      assert.equal(source.includes(token), false, `${name}: ${token}`);
    }
  }
});

async function createAclFixture(): Promise<{
  base: string;
  root: string;
  protectedRoots: { botHomes: string[]; install: string[]; sharedOrSynced: string[]; checkout: string[] };
}> {
  const base = await createSuiteTempDir('orca-backup-acl-');
  const root = path.join(base, 'backup-root');
  const protectedRoots = {
    botHomes: [path.join(base, 'protected-home')],
    install: [path.join(base, 'install')],
    sharedOrSynced: [path.join(base, 'shared')],
    checkout: [path.join(base, 'checkout')],
  };
  fs.mkdirSync(root, { recursive: true });
  for (const group of [protectedRoots.botHomes, protectedRoots.install, protectedRoots.sharedOrSynced, protectedRoots.checkout]) {
    for (const dir of group) fs.mkdirSync(dir, { recursive: true });
  }
  return { base, root, protectedRoots };
}

test('production backup module exposes no ACL injection and requires a complete protected-root set', async () => {
  const backupPath = path.join(dist, 'oabc-backup.js');
  const source = fs.readFileSync(backupPath, 'utf8');
  for (const token of [
    'aclInspector',
    'allowSyntheticAcl',
    'syntheticAcl',
    'SyntheticAcl',
    'synthetic-test-fixture',
    'createSyntheticBackupRootCapability',
    'withInjectedWriteFailure',
    'loadBackupModuleWithSyntheticAcl',
    'replaceAclModule',
    'BACKUP_CAPABILITY_PUBLIC_KEY',
    'BACKUP_CAPABILITY_PRIVATE_KEY',
    'TEST_PRIVATE_KEY',
    'MCowBQYDK2Vw',
    'MC4CAQAwBQYDK2Vw',
    'createPublicKey',
    'createPrivateKey',
    'backupCapabilityPayload',
    'proof',
    'sign(',
    'verify(',
  ]) {
    assert.equal(source.includes(token), false, token);
  }
  const backup = require(backupPath) as Record<string, unknown>;
  for (const key of [
    'createSyntheticBackupRootCapability',
    'withInjectedWriteFailure',
    'createBackupRootCapabilityForTest',
    'grantBackupRootCapability',
    'AclInspector',
    'AclInspection',
    'backupCapabilityPayload',
  ]) {
    assert.equal(key in backup, false, key);
  }
  const aclPath = path.join(dist, 'oabc-backup-acl.js');
  assert.equal(fs.existsSync(aclPath), true, 'production ACL module missing');
  const acl = require(aclPath) as Record<string, unknown>;
  const inspect = acl.inspectBackupRootAcl as (request: unknown) => { ok: boolean; reason?: string; aclSource?: string };
  const fixture = await createAclFixture();
  const { base, root, protectedRoots } = fixture;
  const volumeRoot = path.parse(root).root;
  try {
    const missingInspection = inspect({
      root: path.join(base, 'missing'),
      volumeRoot,
      protectedRoots,
    });
    assert.equal(missingInspection.ok, false);
    assert.equal(missingInspection.reason, 'acl-capability-unavailable');
    const omittedSet = inspect({ root, volumeRoot });
    assert.equal(omittedSet.ok, false, 'omitting the protected-root set must not grant a capability');
    assert.equal(omittedSet.reason, 'acl-capability-unavailable');
    const inspection = inspect({ root, volumeRoot, protectedRoots });
    assert.equal(inspection.ok, true);
    assert.equal(inspection.aclSource, 'native-dacl');
    for (const key of ['createSyntheticAcl', 'grantBackupRootCapability', 'createBackupRootCapabilityForTest']) {
      assert.equal(key in acl, false, key);
    }
    const validate = backup.validateBackupRoot as (options: unknown) => Promise<{ ok: boolean; reason?: string }>;
    const withInspector = await validate({ root, aclInspector: () => ({ ok: true, ownerOnly: true, source: 'native' }) });
    assert.equal(withInspector.ok, false);
    assert.equal(withInspector.reason, 'invalid-root');
    const plain = await validate({ root });
    assert.equal(plain.ok, false, 'validateBackupRoot cannot mint a capability without the complete protected-root set');
    assert.equal(plain.reason, 'invalid-root');
    const isCapability = backup.isBackupRootCapability as (value: unknown) => boolean;
    assert.equal(isCapability({
      root,
      volumeRoot,
      aclSource: 'native-dacl',
      validatedAt: Date.now(),
    }), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('backup root boundary requires fixed local NTFS, complete protected roots and no overlap', async () => {
  const acl = require(path.join(dist, 'oabc-backup-acl.js')) as Record<string, unknown>;
  const inspectWithProbe = acl.inspectBackupRootLocation;
  assert.equal(typeof inspectWithProbe, 'function', 'injected-probe boundary helper missing');
  const boundary = inspectWithProbe as (
    request: unknown,
    probe: (root: string) => Record<string, unknown> | null,
  ) => { ok: boolean; reason?: string; aclSource?: string };
  const inspectDefault = acl.inspectBackupRootAcl as (request: unknown) => { ok: boolean };
  const fixture = await createAclFixture();
  const { base, root, protectedRoots } = fixture;
  const volumeRoot = path.parse(root).root;
  const request = { root, volumeRoot, protectedRoots };
  const fixedFacts = (): Record<string, unknown> => ({
    driveType: 'Fixed',
    filesystem: 'NTFS',
    nativeRealPath: root,
  });
  try {
    assert.equal(boundary(request, fixedFacts).ok, true);
    assert.equal(boundary(request, fixedFacts).ok, true);
    assert.equal(boundary({ root, volumeRoot }, fixedFacts).ok, false, 'missing protected-root set');
    assert.equal(boundary({ root, volumeRoot, protectedRoots: 'not-an-object' }, fixedFacts).ok, false);
    for (const key of ['botHomes', 'install', 'sharedOrSynced', 'checkout'] as const) {
      const missing = { ...protectedRoots } as Record<string, unknown>;
      delete missing[key];
      assert.equal(boundary({ ...request, protectedRoots: missing }, fixedFacts).ok, false, `missing ${key}`);
    }
    for (const key of ['botHomes', 'install', 'checkout'] as const) {
      assert.equal(
        boundary({ ...request, protectedRoots: { ...protectedRoots, [key]: [] } }, fixedFacts).ok,
        false,
        `empty ${key}`,
      );
    }
    assert.equal(
      boundary({ ...request, protectedRoots: { ...protectedRoots, sharedOrSynced: [] } }, fixedFacts).ok,
      true,
      'no shared/synced roots configured is allowed',
    );
    for (const key of ['botHomes', 'install', 'sharedOrSynced', 'checkout'] as const) {
      const overlap = { ...protectedRoots, [key]: [root] };
      assert.equal(boundary({ ...request, protectedRoots: overlap }, fixedFacts).ok, false, `overlap ${key}`);
    }
    assert.equal(
      boundary({ ...request, protectedRoots: { ...protectedRoots, install: [base] } }, fixedFacts).ok,
      false,
      'protected root containing the backup root overlaps',
    );
    const volumeCases: Array<[string, Record<string, unknown> | null]> = [
      ['mapped or network drive', { driveType: 'Network', filesystem: 'NTFS', nativeRealPath: root }],
      ['subst or mapped target', { driveType: 'Fixed', filesystem: 'NTFS', nativeRealPath: path.join(base, 'elsewhere') }],
      ['removable drive', { driveType: 'Removable', filesystem: 'NTFS', nativeRealPath: root }],
      ['non-NTFS filesystem', { driveType: 'Fixed', filesystem: 'FAT32', nativeRealPath: root }],
      ['unavailable volume facts', null],
    ];
    for (const [name, facts] of volumeCases) {
      assert.equal(boundary(request, () => facts).ok, false, name);
    }
    assert.equal(boundary(request, () => { throw new Error('probe failure'); }).ok, false, 'throwing probe');
    assert.equal(
      boundary({ ...request, root: '\\\\server\\share\\bot' }, fixedFacts).ok,
      false,
      'UNC root',
    );
    const driveRoot = path.parse(root).root;
    assert.equal(
      boundary(
        { ...request, root: driveRoot, volumeRoot: driveRoot },
        () => ({ driveType: 'Fixed', filesystem: 'NTFS', nativeRealPath: driveRoot }),
      ).ok,
      false,
      'volume root itself',
    );
    const originalExecFileSync = childProcess.execFileSync;
    let productionCalls = 0;
    try {
      childProcess.execFileSync = ((file: string | Buffer | URL, args?: readonly string[], options?: unknown) => {
        assert.equal(file, 'powershell.exe');
        productionCalls += 1;
        return productionCalls === 1 ? 'Fixed\r\nNTFS' : 'Network\r\nNTFS';
      }) as typeof execFileSync;
      assert.equal(inspectDefault(request).ok, true);
      assert.equal(inspectDefault(request).ok, false, 'production probe must reject changed disk facts on the next confirmation');
      assert.equal(productionCalls, 2, 'the production probe queries disk facts on each confirmation');
    } finally {
      childProcess.execFileSync = originalExecFileSync;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('production backup root probe accepts a fixed local NTFS volume', (t) => {
  if (process.platform !== 'win32') {
    t.skip('production DriveInfo probe requires Windows');
    return;
  }
  const acl = require(path.join(dist, 'oabc-backup-acl.js')) as Record<string, unknown>;
  const inspectDefault = acl.inspectBackupRootAcl as (request: unknown) => { ok: boolean };
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-acl-prod-'));
  try {
    const root = path.join(fixture, 'backup');
    fs.mkdirSync(root);
    const protectedRoots = {
      botHomes: [path.join(fixture, 'bots')], install: [path.join(fixture, 'install')],
      sharedOrSynced: [], checkout: [path.join(fixture, 'checkout')],
    };
    assert.equal(inspectDefault({ root, volumeRoot: path.parse(root).root, protectedRoots }).ok, true);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('Tauri resource inputs are the exact approved dist/public/notice/package map', async () => {
  const configPath = path.join(projectRoot, 'src-tauri', 'tauri.conf.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    build?: { beforeBuildCommand?: string; beforeBundleCommand?: string };
    bundle?: { resources?: unknown };
  };
  const rules = await loadArtifactRules();
  assert.deepEqual(rules.validateTauriResources(config.bundle?.resources), { ok: true });
  assert.equal(
    config.bundle?.resources && (config.bundle.resources as Record<string, string>)['../oabc-swap-helper-pin.json'],
    'server/oabc-swap-helper-pin.json',
  );
  const beforeBuild = String(config.build?.beforeBuildCommand ?? '').replace(/\s+/g, ' ').trim();
  assert.equal(
    beforeBuild,
    'npm run build && node scripts/verify-production-dist.mjs && node scripts/verify-production-package.mjs',
  );
  const beforeBundle = String(config.build?.beforeBundleCommand ?? '').replace(/\s+/g, ' ').trim();
  assert.equal(
    beforeBundle,
    'node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe',
  );
});

test('Tauri build disables post-pin binary patching and rejects Authenticode signing', async () => {
  const configPath = path.join(projectRoot, 'src-tauri', 'tauri.conf.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    bundle?: { targets?: unknown; windows?: Record<string, unknown> };
  };
  const rules = await loadArtifactRules();
  const tauriBuild = await loadTauriBuild();
  assert.equal(rules.TAURI_BINARY_PATCHING_DISABLED_FLAG, '--no-binary-patching');
  assert.deepEqual(rules.TAURI_BUILD_COMMAND, ['tauri', 'build', '--no-binary-patching']);
  assert.deepEqual(rules.TAURI_AUTHENTICODE_SIGNING_KEYS, ['certificateThumbprint', 'signCommand']);
  assert.deepEqual(config.bundle?.targets, ['nsis']);
  assert.deepEqual(rules.findAuthenticodeSigningKeys(config), []);
  assert.deepEqual(rules.findAuthenticodeSigningKeys(null), []);
  assert.deepEqual(rules.findAuthenticodeSigningKeys({ bundle: { windows: { certificateThumbprint: null } } }), []);
  assert.deepEqual(tauriBuild.buildTauriArgs({ unsigned: true }), [
    'tauri', 'build', '--no-binary-patching', '--config', '{"bundle":{"createUpdaterArtifacts":false}}',
  ]);
  assert.deepEqual(tauriBuild.buildTauriArgs({ unsigned: false, config }), [
    'tauri', 'build', '--no-binary-patching', '--config', '{"bundle":{"createUpdaterArtifacts":true}}',
  ]);
  for (const key of rules.TAURI_AUTHENTICODE_SIGNING_KEYS) {
    const signingValue = key === 'certificateThumbprint' ? 'ABC123' : { command: 'signtool sign %1' };
    const signingConfig = { bundle: { windows: { [key]: signingValue } } };
    assert.deepEqual(rules.findAuthenticodeSigningKeys(signingConfig), [key]);
    assert.throws(
      () => tauriBuild.buildTauriArgs({ unsigned: true, config: signingConfig }),
      /Authenticode signing is configured/,
    );
  }
  const packageManifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(
    packageManifest.scripts?.['tauri:build'],
    'npm run build && node scripts/tauri-build.mjs',
  );
  assert.equal(
    packageManifest.scripts?.['tauri:build:unsigned'],
    'npm run build && node scripts/tauri-build.mjs --unsigned',
  );
  const launcherSource = fs.readFileSync(path.join(projectRoot, 'scripts', 'tauri-build.mjs'), 'utf8');
  assert.match(launcherSource, /TAURI_BUILD_COMMAND/);
  assert.doesNotMatch(launcherSource, /['"]--no-sign['"]/);
  const configOverrideSource = launcherSource.includes('createUpdaterArtifacts');
  assert.equal(configOverrideSource, true);
});

test('Tauri Windows platform config and CLI config overrides reject Authenticode signing fail-closed', async () => {
  const rules = await loadArtifactRules();
  const tauriBuild = await loadTauriBuild();
  assert.equal(rules.TAURI_WINDOWS_PLATFORM_CONFIG_JSON, 'tauri.windows.conf.json');
  assert.deepEqual(rules.TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED, [
    'tauri.windows.conf.json5',
    'tauri.windows.conf.toml',
    'Tauri.windows.toml',
  ]);
  assert.deepEqual(rules.inspectTauriWindowsPlatformConfig(null), { ok: true, signingKeys: [] });
  assert.equal(
    rules.inspectTauriWindowsPlatformConfig('{"bundle":{"windows":{"nsis":{"installMode":"currentUser"}}}}').ok,
    true,
  );
  assert.equal(rules.inspectTauriWindowsPlatformConfig('{invalid').reason, 'tauri-windows-config-invalid');
  for (const source of ['null', '[]', '"text"', '42']) {
    assert.equal(rules.inspectTauriWindowsPlatformConfig(source).reason, 'tauri-windows-config-shape', source);
  }
  const fixtureRoot = await createSuiteTempDir('orca-tauri-config-');
  try {
    fs.mkdirSync(path.join(fixtureRoot, 'src-tauri'), { recursive: true });
    await copyFile(
      path.join(projectRoot, 'src-tauri', 'tauri.conf.json'),
      path.join(fixtureRoot, 'src-tauri', 'tauri.conf.json'),
    );
    const baseConfig = JSON.parse(
      fs.readFileSync(path.join(projectRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'),
    ) as unknown;
    const windowsConfigPath = path.join(fixtureRoot, 'src-tauri', 'tauri.windows.conf.json');
    for (const key of rules.TAURI_AUTHENTICODE_SIGNING_KEYS) {
      const signingValue = key === 'certificateThumbprint' ? 'ABC123' : { command: 'signtool sign %1' };
      await writeFile(
        windowsConfigPath,
        JSON.stringify({ bundle: { windows: { [key]: signingValue } } }),
        'utf8',
      );
      assert.equal(
        rules.inspectTauriWindowsPlatformConfig(fs.readFileSync(windowsConfigPath, 'utf8')).reason,
        'tauri-authenticode-signing-configured',
      );
      assert.throws(() => tauriBuild.readTauriConfig(fixtureRoot), /Authenticode signing is configured/);
      assert.throws(
        () => tauriBuild.buildTauriArgs({ unsigned: true, rootDir: fixtureRoot }),
        /Authenticode signing is configured/,
      );
      assert.throws(
        () => tauriBuild.buildTauriArgs({ unsigned: true, rootDir: fixtureRoot, config: baseConfig }),
        /Authenticode signing is configured/,
      );
    }
    await writeFile(windowsConfigPath, '{not-json', 'utf8');
    assert.throws(
      () => tauriBuild.buildTauriArgs({ unsigned: true, rootDir: fixtureRoot }),
      /tauri\.windows\.conf\.json is invalid/,
    );
    await writeFile(windowsConfigPath, '[]', 'utf8');
    assert.throws(
      () => tauriBuild.buildTauriArgs({ unsigned: true, rootDir: fixtureRoot }),
      /tauri\.windows\.conf\.json is invalid/,
    );
    await rm(windowsConfigPath);
    for (const name of rules.TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED) {
      const unsupportedPath = path.join(fixtureRoot, 'src-tauri', name);
      await writeFile(unsupportedPath, '{}', 'utf8');
      assert.throws(
        () => tauriBuild.buildTauriArgs({ unsigned: true, rootDir: fixtureRoot }),
        /Unsupported Tauri Windows platform config/,
      );
      await rm(unsupportedPath);
    }
    const signConfigValue = JSON.stringify({ bundle: { windows: { signCommand: 'signtool sign %1' } } });
    const thumbConfigValue = JSON.stringify({ bundle: { windows: { certificateThumbprint: 'ABC123' } } });
    for (const cliArgs of [
      ['--config', signConfigValue],
      [`--config=${signConfigValue}`],
      ['-c', signConfigValue],
      [`-c=${signConfigValue}`],
      ['-c', thumbConfigValue],
    ]) {
      assert.throws(
        () => tauriBuild.buildTauriArgs({ unsigned: true, cliArgs }),
        /Authenticode signing is configured/,
      );
    }
    const overridePath = path.join(fixtureRoot, 'override.json');
    await writeFile(overridePath, thumbConfigValue, 'utf8');
    for (const cliArgs of [['--config', overridePath], ['-c', overridePath], ['--config=override.json']]) {
      assert.throws(
        () => tauriBuild.assertTauriCliConfigArgs(cliArgs, { cwd: fixtureRoot }),
        /Authenticode signing is configured/,
      );
    }
    assert.throws(
      () => tauriBuild.assertTauriCliConfigArgs(['--config', path.join(fixtureRoot, 'missing.json')]),
      /could not be read/,
    );
    const malformedOverridePath = path.join(fixtureRoot, 'malformed-override.json');
    await writeFile(malformedOverridePath, '{not-json', 'utf8');
    for (const cliArgs of [
      ['--config', malformedOverridePath],
      ['-c', malformedOverridePath],
      ['--config=malformed-override.json'],
      ['-c=malformed-override.json'],
    ]) {
      assert.throws(
        () => tauriBuild.assertTauriCliConfigArgs(cliArgs, { cwd: fixtureRoot }),
        /is not valid JSON/,
      );
    }
    assert.throws(
      () => tauriBuild.buildTauriArgs({ unsigned: true, rootDir: fixtureRoot, cliArgs: ['--config', malformedOverridePath] }),
      /is not valid JSON/,
    );
    assert.deepEqual(
      tauriBuild.buildTauriArgs({
        unsigned: true,
        rootDir: fixtureRoot,
        cliArgs: ['--config', '{"bundle":{"windows":{"nsis":{"installMode":"currentUser"}}}}'],
      }),
      ['tauri', 'build', '--no-binary-patching', '--config', '{"bundle":{"createUpdaterArtifacts":false}}'],
    );
    let launcherStatus = 0;
    let launcherError = '';
    try {
      execFileSync(process.execPath, ['scripts/tauri-build.mjs', '--unsigned', '--config', signConfigValue], {
        cwd: projectRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const failure = error as { status?: number; stderr?: string };
      launcherStatus = failure.status ?? -1;
      launcherError = failure.stderr ?? '';
    }
    assert.equal(launcherStatus, 1);
    assert.match(launcherError, /Authenticode signing is configured/);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('Tauri build rejects non-default Cargo target/output-dir overrides fail-closed', async () => {
  const tauriBuild = await loadTauriBuild();
  const cleanEnv: NodeJS.ProcessEnv = {};
  const expectedDefaultArgs = [
    'tauri', 'build', '--no-binary-patching', '--config', '{"bundle":{"createUpdaterArtifacts":false}}',
  ];
  assert.deepEqual(tauriBuild.buildTauriArgs({ unsigned: true, env: cleanEnv }), expectedDefaultArgs);

  const envOverrides: Array<[string, string]> = [
    ['CARGO_TARGET_DIR', path.join(projectRoot, 'custom-target')],
    ['CARGO_TARGET_DIR', ''],
    ['CARGO_BUILD_TARGET', 'x86_64-pc-windows-msvc'],
    ['CARGO_BUILD_TARGET_DIR', path.join(projectRoot, 'custom-target')],
    ['CARGO_BUILD_TARGET_DIR', ''],
    ['CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER', 'link.exe'],
  ];
  for (const [name, value] of envOverrides) {
    assert.throws(
      () => tauriBuild.assertDefaultCargoTargetSettings({ env: { [name]: value } }),
      new RegExp(name),
      `${name}=${value}`,
    );
    assert.throws(
      () => tauriBuild.buildTauriArgs({ unsigned: true, env: { [name]: value } }),
      new RegExp(name),
      `${name}=${value}`,
    );
  }

  const cliOverrides: string[][] = [
    ['--target', 'x86_64-pc-windows-msvc'],
    ['--target=x86_64-pc-windows-msvc'],
    ['-t', 'x86_64-pc-windows-msvc'],
    ['-t=x86_64-pc-windows-msvc'],
    ['--target-dir', path.join(projectRoot, 'custom-target')],
    ['--target-dir=custom-target'],
  ];
  for (const cliArgs of cliOverrides) {
    assert.throws(
      () => tauriBuild.assertDefaultCargoTargetSettings({ env: cleanEnv, cliArgs }),
      /Cargo target\/output-directory override/,
      cliArgs.join(' '),
    );
    assert.throws(
      () => tauriBuild.buildTauriArgs({ unsigned: true, env: cleanEnv, cliArgs }),
      /Cargo target\/output-directory override/,
      cliArgs.join(' '),
    );
  }
  assert.throws(
    () => tauriBuild.assertDefaultCargoTargetSettings({ env: cleanEnv, cliArgs: ['--target'] }),
    /requires a value/,
  );
  assert.deepEqual(
    tauriBuild.buildTauriArgs({
      unsigned: true,
      env: cleanEnv,
      cliArgs: ['--config', '{"bundle":{"windows":{"nsis":{"installMode":"currentUser"}}}}'],
    }),
    expectedDefaultArgs,
  );

  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  delete baseEnv.CARGO_TARGET_DIR;
  delete baseEnv.CARGO_BUILD_TARGET;
  delete baseEnv.CARGO_BUILD_TARGET_DIR;
  const launcherCases: Array<[NodeJS.ProcessEnv, string[], RegExp]> = [
    [{ ...baseEnv, CARGO_TARGET_DIR: 'custom-target' }, [], /CARGO_TARGET_DIR/],
    [{ ...baseEnv, CARGO_BUILD_TARGET: 'x86_64-pc-windows-msvc' }, [], /CARGO_BUILD_TARGET/],
    [{ ...baseEnv, CARGO_BUILD_TARGET_DIR: 'custom-target' }, [], /CARGO_BUILD_TARGET_DIR/],
    [{ ...baseEnv }, ['--target', 'x86_64-pc-windows-msvc'], /CLI --target/],
    [{ ...baseEnv }, ['--target-dir=custom-target'], /CLI --target-dir/],
  ];
  for (const [env, cliArgs, pattern] of launcherCases) {
    let launcherStatus = 0;
    let launcherError = '';
    try {
      execFileSync(process.execPath, ['scripts/tauri-build.mjs', '--unsigned', ...cliArgs], {
        cwd: projectRoot,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const failure = error as { status?: number; stderr?: string };
      launcherStatus = failure.status ?? -1;
      launcherError = failure.stderr ?? '';
    }
    assert.equal(launcherStatus, 1, `${cliArgs.join(' ')} ${launcherError}`);
    assert.match(launcherError, pattern, cliArgs.join(' '));
  }
});

test('Tauri build rejects Cargo config build.target-dir/build.target and invalid or unreadable Cargo configs', async () => {
  const tauriBuild = await loadTauriBuild();
  const fixtureRoot = await createSuiteTempDir('orca-cargo-config-');
  const cleanEnv: NodeJS.ProcessEnv = {};
  const configBase = { bundle: {} };
  try {
    const assertConfigRejected = async (
      relativePath: string,
      source: string,
      pattern: RegExp,
      env: NodeJS.ProcessEnv = cleanEnv,
    ): Promise<void> => {
      const file = path.join(fixtureRoot, relativePath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, source, 'utf8');
      try {
        assert.throws(
          () => tauriBuild.assertDefaultCargoTargetSettings({ env, cliArgs: [], rootDir: fixtureRoot }),
          pattern,
          relativePath,
        );
        assert.throws(
          () => tauriBuild.buildTauriArgs({ unsigned: true, config: configBase, rootDir: fixtureRoot, env }),
          pattern,
          relativePath,
        );
      } finally {
        await rm(file, { force: true });
      }
    };

    await assertConfigRejected(
      '.cargo/config.toml',
      '[build]\ntarget-dir = "custom-target"\n',
      /Cargo target\/output-directory override.*build\.target-dir/,
    );
    await assertConfigRejected(
      '.cargo/config',
      "[build]\ntarget-dir = 'custom-target'\n",
      /build\.target-dir/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      '[build]\ntarget = "x86_64-pc-windows-msvc"\n',
      /build\.target/,
    );
    await assertConfigRejected(
      '.cargo/config',
      'build.target = ["x86_64-pc-windows-msvc"]\n',
      /build\.target/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      '"build"."target-dir" = "custom-target"\n',
      /build\.target-dir/,
    );
    await assertConfigRejected(
      'src-tauri/.cargo/config.toml',
      '[build]\ntarget-dir = "custom-target"\n',
      /src-tauri \.cargo.*build\.target-dir/,
    );
    await assertConfigRejected(
      'src-tauri/.cargo/config',
      '[build]\ntarget = "x86_64-pc-windows-msvc"\n',
      /src-tauri \.cargo.*build\.target/,
    );

    // Cargo config `include` (string, array, dotted/quoted forms) is rejected
    // fail-closed because an included file could set build.target-dir/target.
    await assertConfigRejected(
      '.cargo/config.toml',
      'include = "extra.toml"\n',
      /Cargo config .*sets the include key/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      'include = ["extra.toml", "more.toml"]\n',
      /Cargo config .*sets the include key/,
    );
    await assertConfigRejected(
      '.cargo/config',
      '"include" = "extra.toml"\n',
      /Cargo config .*sets the include key/,
    );
    await assertConfigRejected(
      '.cargo/config',
      'include.path = "extra.toml"\n',
      /Cargo config .*sets the include key/,
    );
    await assertConfigRejected(
      'src-tauri/.cargo/config.toml',
      'include = ["../.cargo/extra.toml"]\n[build]\njobs = 1\n',
      /src-tauri \.cargo.*sets the include key/,
    );

    const cargoHomeEnv: NodeJS.ProcessEnv = { CARGO_HOME: path.join(fixtureRoot, 'cargo-home') };
    await assertConfigRejected(
      'cargo-home/config.toml',
      '[build]\ntarget-dir = "custom-target"\n',
      /CARGO_HOME.*build\.target-dir/,
      cargoHomeEnv,
    );
    await assertConfigRejected(
      'cargo-home/config',
      '[build]\ntarget = "x86_64-pc-windows-msvc"\n',
      /CARGO_HOME.*build\.target/,
      cargoHomeEnv,
    );

    await assertConfigRejected('.cargo/config.toml', '[build\ntarget-dir = "x"\n', /invalid TOML/);
    await assertConfigRejected('src-tauri/.cargo/config', 'build = { target-dir = "x" } trailing\n', /invalid TOML/);
    await assertConfigRejected('.cargo/config.toml', 'build = "not-a-table"\n', /non-table build/);

    // Invalid TOML table redeclaration: inline table cannot be reopened by a
    // table header or extended by dotted keys, duplicate headers fail, and
    // dotted-key tables cannot become explicit headers.
    await assertConfigRejected(
      '.cargo/config.toml',
      'build = { jobs = 1 }\n[build]\nincremental = false\n',
      /invalid TOML/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      'build = { jobs = 1 }\nbuild.target-dir = "custom-target"\n',
      /invalid TOML/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      'build = { jobs = 1 }\n[build.sub]\njobs = 1\n',
      /invalid TOML/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      '[build]\njobs = 1\n[build]\nincremental = false\n',
      /invalid TOML/,
    );
    await assertConfigRejected(
      '.cargo/config.toml',
      'build.jobs = 1\n[build]\nincremental = false\n',
      /invalid TOML/,
    );
    await assertConfigRejected(
      'src-tauri/.cargo/config',
      '[build]\njobs = 1\n[build.sub]\njobs = 2\n[build]\nincremental = false\n',
      /invalid TOML/,
    );
    await assertConfigRejected(
      'src-tauri/.cargo/config',
      '[target]\nbuild.jobs = 1\n[target.build]\njobs = 2\n',
      /invalid TOML/,
    );

    const dirAsConfig = path.join(fixtureRoot, '.cargo', 'config.toml');
    await mkdir(dirAsConfig, { recursive: true });
    try {
      assert.throws(
        () => tauriBuild.assertDefaultCargoTargetSettings({ env: cleanEnv, cliArgs: [], rootDir: fixtureRoot }),
        /not a regular file/,
      );
    } finally {
      await rm(dirAsConfig, { recursive: true, force: true });
    }

    const harmlessConfigs: Array<[string, string, NodeJS.ProcessEnv]> = [
      ['.cargo/config.toml', '# [build]\n# target-dir = "commented"\n[build]\njobs = 4\n', cleanEnv],
      ['.cargo/config.toml', 'build = { jobs = 1 }\n[net]\ngit-fetch-with-cli = true\n', cleanEnv],
      ['src-tauri/.cargo/config', '[target.x86_64-pc-windows-msvc]\nrunner = ["echo", "ok"]\n[env]\nFOO = "bar"\n', cleanEnv],
      ['src-tauri/.cargo/config', '[target.x86_64-pc-windows-msvc]\nrunner = ["echo", "ok"]\n[target]\nx = 1\n', cleanEnv],
      ['cargo-home/config.toml', 'build.jobs = 2\n[net]\ngit-fetch-with-cli = true\n', cargoHomeEnv],
    ];
    for (const [relativePath, source, env] of harmlessConfigs) {
      const file = path.join(fixtureRoot, relativePath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, source, 'utf8');
      try {
        assert.doesNotThrow(
          () => tauriBuild.assertDefaultCargoTargetSettings({ env, cliArgs: [], rootDir: fixtureRoot }),
          relativePath,
        );
        assert.deepEqual(
          tauriBuild.buildTauriArgs({ unsigned: true, config: configBase, rootDir: fixtureRoot, env }),
          ['tauri', 'build', '--no-binary-patching', '--config', '{"bundle":{"createUpdaterArtifacts":false}}'],
          relativePath,
        );
      } finally {
        await rm(file, { force: true });
      }
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('Tauri build rejects Cargo config overrides in parent directories up to the filesystem root', async () => {
  const tauriBuild = await loadTauriBuild();
  const fixtureRoot = await createSuiteTempDir('orca-cargo-parent-');
  const repoRoot = path.join(fixtureRoot, 'workspace', 'repo');
  const configBase = { bundle: {} };
  const cleanEnv: NodeJS.ProcessEnv = {};
  try {
    await mkdir(path.join(repoRoot, 'src-tauri'), { recursive: true });
    const assertParentRejected = async (
      relativePath: string,
      source: string,
      pattern: RegExp,
    ): Promise<void> => {
      const file = path.join(fixtureRoot, relativePath);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, source, 'utf8');
      try {
        assert.throws(
          () => tauriBuild.assertDefaultCargoTargetSettings({
            env: cleanEnv,
            cliArgs: [],
            rootDir: repoRoot,
          }),
          pattern,
          relativePath,
        );
        assert.throws(
          () => tauriBuild.buildTauriArgs({
            unsigned: true,
            config: configBase,
            rootDir: repoRoot,
            env: cleanEnv,
          }),
          pattern,
          relativePath,
        );
      } finally {
        await rm(file, { force: true });
      }
    };

    // Parent of the repository root (one level up).
    await assertParentRejected(
      'workspace/.cargo/config.toml',
      '[build]\ntarget-dir = "custom-target"\n',
      /repo-root parent .*build\.target-dir/,
    );
    // Higher ancestor above the repository root's parent.
    await assertParentRejected(
      '.cargo/config',
      '[build]\ntarget = "x86_64-pc-windows-msvc"\n',
      /repo-root parent .*build\.target/,
    );
    // Parent above src-tauri (the repository root itself is already scanned).
    await assertParentRejected(
      'workspace/.cargo/config',
      '[build]\ntarget-dir = "custom-target"\n',
      /build\.target-dir/,
    );
    // Parent directory Cargo config cannot pull in an uninspected include.
    await assertParentRejected(
      'workspace/.cargo/config.toml',
      'include = ["included.toml"]\n',
      /repo-root parent .*sets the include key/,
    );
    await assertParentRejected(
      '.cargo/config',
      'include = "included.toml"\n',
      /repo-root parent .*sets the include key/,
    );

    const harmlessParent = path.join(fixtureRoot, '.cargo', 'config.toml');
    await mkdir(path.dirname(harmlessParent), { recursive: true });
    await writeFile(harmlessParent, '[build]\njobs = 2\n[net]\ngit-fetch-with-cli = true\n', 'utf8');
    try {
      assert.doesNotThrow(
        () => tauriBuild.assertDefaultCargoTargetSettings({
          env: cleanEnv,
          cliArgs: [],
          rootDir: repoRoot,
        }),
      );
      assert.deepEqual(
        tauriBuild.buildTauriArgs({
          unsigned: true,
          config: configBase,
          rootDir: repoRoot,
          env: cleanEnv,
        }),
        ['tauri', 'build', '--no-binary-patching', '--config', '{"bundle":{"createUpdaterArtifacts":false}}'],
      );
    } finally {
      await rm(harmlessParent, { force: true });
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('production verifier rejects Tauri Windows platform config Authenticode signing and malformed overlays', async () => {
  const fixture = await tauriVerifierFixture();
  const tauriDir = path.join(fixture, 'src-tauri');
  const windowsConfigPath = path.join(tauriDir, 'tauri.windows.conf.json');
  try {
    const clean = runVerifierInRoot(fixture);
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /production artifact check OK/);
    const signingCases: Array<[string, unknown]> = [
      ['signCommand', { command: 'signtool sign %1' }],
      ['certificateThumbprint', 'ABC123'],
    ];
    for (const [key, value] of signingCases) {
      await writeFile(
        windowsConfigPath,
        JSON.stringify({ bundle: { windows: { [key]: value } } }),
        'utf8',
      );
      const result = runVerifierInRoot(fixture);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /tauri-authenticode-signing-configured/);
      assert.match(result.stderr, /tauri\.windows\.conf\.json/);
      assert.equal(result.stderr.includes(fixture), false, result.stderr);
    }
    await writeFile(windowsConfigPath, '{invalid', 'utf8');
    let malformed = runVerifierInRoot(fixture);
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /tauri-windows-config-invalid/);
    await writeFile(windowsConfigPath, '[]', 'utf8');
    malformed = runVerifierInRoot(fixture);
    assert.equal(malformed.status, 1);
    assert.match(malformed.stderr, /tauri-windows-config-shape/);
    await rm(windowsConfigPath);
    const restored = runVerifierInRoot(fixture);
    assert.equal(restored.status, 0, restored.stderr);
    for (const name of ['tauri.windows.conf.json5', 'tauri.windows.conf.toml', 'Tauri.windows.toml']) {
      const unsupportedPath = path.join(tauriDir, name);
      await writeFile(unsupportedPath, '{}', 'utf8');
      const result = runVerifierInRoot(fixture);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /tauri-windows-config-unsupported-format/);
      await rm(unsupportedPath);
    }
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('build and prepack entrypoints run the shared artifact verifiers', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.match(
    manifest.scripts?.build ?? '',
    /node scripts\/verify-production-dist\.mjs/,
    'npm run build must verify the production dist/public/package contract',
  );
  assert.equal(
    manifest.scripts?.prepack,
    'node scripts/verify-production-package.mjs',
    'npm pack must run the non-recursive package verifier',
  );
  const prepackSource = fs.readFileSync(
    path.join(projectRoot, 'scripts', 'verify-production-package.mjs'),
    'utf8',
  );
  assert.doesNotMatch(
    prepackSource,
    /\b(?:exec|spawn|execSync|spawnSync|execFile|execFileSync)\b|node:child_process/,
    'prepack verifier must not shell out (which could recurse through npm pack)',
  );
});

test('Tauri resource validation rejects traversal, absolute/UNC, and unapproved resources', async () => {
  const rules = await loadArtifactRules();
  const approved = {
    '../dist/': 'server/dist/',
    '../public/': 'server/public/',
    '../THIRD_PARTY_NOTICES.txt': 'THIRD_PARTY_NOTICES.txt',
    '../package.json': 'server/package.json',
    '../bot-system/templates/rules/': 'server/bot-system/templates/rules/',
    '../oabc-swap-helper-pin.json': 'server/oabc-swap-helper-pin.json',
  };
  const cases: Array<{ resources: unknown; reason: string }> = [
    { resources: { ...approved, '../private/': 'server/private/' }, reason: 'tauri-resource-count' },
    {
      resources: {
        '../dist/': 'server/dist/',
        '../public/': 'server/public/',
        '../THIRD_PARTY_NOTICES.txt': 'THIRD_PARTY_NOTICES.txt',
        '../package.json': 'server/package.json',
        '../bot-system/templates/rules/': 'server/bot-system/templates/rules/',
        '../oabc-swap-helper-pin.json': 'server/oabc-swap-helper-pin.json',
      },
      reason: '',
    },
  ];
  assert.equal(rules.validateTauriResources(cases[1].resources).ok, true);
  assert.equal(rules.validateTauriResources(cases[0].resources).ok, false);
  const replaced = {
    '../dist/': 'server/dist/',
    '../public/': 'server/public/',
    '../THIRD_PARTY_NOTICES.txt': 'THIRD_PARTY_NOTICES.txt',
    '../oabc-swap-helper-pin.json': 'server/oabc-swap-helper-pin.json',
    '../package.json': 'server/package.json',
    '../private/': 'server/private/',
  };
  assert.deepEqual(rules.validateTauriResources(replaced), {
    ok: false,
    reason: 'tauri-resource-unapproved',
    detail: '../private/',
  });
  assert.equal(
    rules.validateTauriResources({ ...approved, '../dist/': '../private/' }).reason,
    'tauri-resource-target',
  );
  assert.equal(
    rules.validateTauriResources({ ...approved, '/abs/dist/': 'server/dist/' }).reason,
    'tauri-resource-count',
  );
  assert.equal(
    rules.validateTauriResources({ ...approved, '\\\\server\\share\\dist\\': 'server/dist/' }).reason,
    'tauri-resource-count',
  );
  const unsafeTarget = { ...approved, '../dist/': '../private/dist/' };
  assert.equal(rules.validateTauriResources(unsafeTarget).reason, 'tauri-resource-target');
  assert.equal(rules.validateTauriResources(null).reason, 'tauri-resource-shape');
});

test('production verifier accepts the clean production dist', () => {
  const result = runVerifier();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /production artifact check OK/);
  // B1: no test hook may survive in the built production files. Every test-only
  // entry point lives in `src/store-test-support.ts`, which tsconfig.json
  // excludes from `dist/`, so none of these names may appear anywhere in it.
  const hooks = /ForTest|ForFixture|beforeFallbackGuardReapClaim|store-test-support/;
  const built: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) built.push(full);
    }
  };
  walk(dist);
  assert.ok(built.includes(path.join(dist, 'store.js')), 'the built store is present');
  for (const file of built) {
    const found = fs.readFileSync(file, 'utf8').match(hooks);
    assert.ok(found === null,
      `${path.relative(dist, file)} has no test-only entry point (found ${found?.[0] ?? ''})`);
  }
});

test('production verifier scans an ordinary-named nested file for forbidden content', async () => {
  const fixture = await verifierFixture();
  try {
    const nested = path.join(fixture, 'support');
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(nested, 'helper.js'),
      'const leak = "TEST_PRIVATE_KEY";\n',
      'utf8',
    );

    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /forbidden-content/);
    assert.match(result.stderr, /support\/helper\.js:static-key-identifier/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects unexpected files and directories outside the allowlist', async () => {
  const fixture = await verifierFixture();
  try {
    await writeFile(path.join(fixture, 'extra.js'), 'module.exports = {};\n', 'utf8');
    const extraFile = runVerifier(fixture);
    assert.equal(extraFile.status, 1);
    assert.match(extraFile.stderr, /unexpected-file/);
    assert.match(extraFile.stderr, /extra\.js/);
    assert.equal(extraFile.stderr.includes(fixture), false, extraFile.stderr);

    await rm(path.join(fixture, 'extra.js'));
    await mkdir(path.join(fixture, 'unexpected-directory'), { recursive: true });
    const extraDirectory = runVerifier(fixture);
    assert.equal(extraDirectory.status, 1);
    assert.match(extraDirectory.stderr, /unexpected-directory/);
    assert.match(extraDirectory.stderr, /unexpected-directory/);
    assert.equal(extraDirectory.stderr.includes(fixture), false, extraDirectory.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier fails when a required production module is missing', async () => {
  const fixture = await verifierFixture();
  try {
    await rm(path.join(fixture, 'oabc-path-guard.js'));
    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /expected-file-missing/);
    assert.match(result.stderr, /oabc-path-guard\.js/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects a forbidden token in an ordinary-named nested JS file', async () => {
  const fixture = await verifierFixture();
  try {
    await mkdir(path.join(fixture, 'support'), { recursive: true });
    await writeFile(
      path.join(fixture, 'support', 'ordinary.js'),
      'module.exports = { value: "MCowBQYDK2Vw" };\n',
      'utf8',
    );

    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /forbidden-content/);
    assert.match(result.stderr, /support\/ordinary\.js:static-key-material/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects an unexpected ordinary-named file and directory', async () => {
  const fixture = await verifierFixture();
  try {
    await writeFile(path.join(fixture, 'extra.js'), 'module.exports = {};\n', 'utf8');
    const extraFile = runVerifier(fixture);
    assert.equal(extraFile.status, 1);
    assert.match(extraFile.stderr, /unexpected-file/);
    assert.match(extraFile.stderr, /extra\.js/);
    assert.equal(extraFile.stderr.includes(fixture), false, extraFile.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }

  const directoryFixture = await verifierFixture();
  try {
    await mkdir(path.join(directoryFixture, 'support'), { recursive: true });
    const extraDirectory = runVerifier(directoryFixture);
    assert.equal(extraDirectory.status, 1);
    assert.match(extraDirectory.stderr, /unexpected-directory/);
    assert.match(extraDirectory.stderr, /support/);
  } finally {
    await rm(directoryFixture, { recursive: true, force: true });
  }
});

test('production verifier rejects a missing required production module', async () => {
  const fixture = await verifierFixture();
  try {
    await rm(path.join(fixture, 'oabc-path-guard.js'));
    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /expected-file-missing/);
    assert.match(result.stderr, /oabc-path-guard\.js/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects a nested forbidden directory with ordinary file names', async () => {
  const fixture = await verifierFixture();
  try {
    const nested = path.join(fixture, 'support', 'tests');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(nested, 'helper.js'), 'module.exports = {};\n', 'utf8');

    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /forbidden-name/);
    assert.match(result.stderr, /tests/);
    // Diagnostics must not leak absolute/owner paths.
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects an empty forbidden directory', async () => {
  const fixture = await verifierFixture();
  try {
    await mkdir(path.join(fixture, 'fixtures'), { recursive: true });

    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /forbidden-name/);
    assert.match(result.stderr, /fixtures/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects an unexpected link/reparse entry', async (t) => {
  const fixture = await verifierFixture();
  const target = await createSuiteTempDir('orca-verify-target-');
  try {
    try {
      fs.symlinkSync(target, path.join(fixture, 'unexpected-link'), 'junction');
    } catch (error) {
      t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
      return;
    }

    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unexpected-link/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test('production verifier rejects a junction/symlink dist root', async (t) => {
  const fixture = await verifierFixture();
  const base = await createSuiteTempDir('orca-verify-rootlink-');
  const linkRoot = path.join(base, 'linked-dist');
  try {
    try {
      fs.symlinkSync(fixture, linkRoot, 'junction');
    } catch (error) {
      t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
      return;
    }

    const result = runVerifier(linkRoot);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /dist-root-link/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
    assert.equal(result.stderr.includes(linkRoot), false, result.stderr);
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects a linked ancestor of the dist root', async (t) => {
  const base = await createSuiteTempDir('orca-verify-ancestor-');
  const realRoot = path.join(base, 'real');
  const fixture = path.join(realRoot, 'dist');
  const linkedParent = path.join(base, 'linked');
  try {
    await mkdir(fixture, { recursive: true });
    await copyFile(path.join(dist, 'oabc-locks.js'), path.join(fixture, 'oabc-locks.js'));
    await copyFile(path.join(dist, 'oabc-backup.js'), path.join(fixture, 'oabc-backup.js'));
    try {
      fs.symlinkSync(realRoot, linkedParent, 'junction');
    } catch (error) {
      t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
      return;
    }

    const result = runVerifier(path.join(linkedParent, 'dist'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /dist-ancestor-link/);
    assert.equal(result.stderr.includes(base), false, result.stderr);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('production verifier converts a broken import into a stable reason', async () => {
  const fixture = await verifierFixture();
  try {
    await writeFile(
      path.join(fixture, 'oabc-locks.js'),
      'require("./definitely-missing-dependency");\n',
      'utf8',
    );

    const result = runVerifier(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /lock-module-import-failed/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
    assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND|Cannot find module|at .*\(/);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier converts filesystem failures into stable reasons', async () => {
  const base = await createSuiteTempDir('orca-verify-fs-');
  try {
    const filePath = path.join(base, 'not-a-directory');
    await writeFile(filePath, 'not a directory\n', 'utf8');

    const asRoot = runVerifier(filePath);
    assert.equal(asRoot.status, 1);
    assert.match(asRoot.stderr, /dist-not-directory/);
    assert.equal(asRoot.stderr.includes(base), false, asRoot.stderr);

    const asAncestor = runVerifier(path.join(filePath, 'nested'));
    assert.equal(asAncestor.status, 1);
    assert.match(asAncestor.stderr, /dist-ancestor-not-directory/);
    assert.equal(asAncestor.stderr.includes(base), false, asAncestor.stderr);

    const missing = runVerifier(path.join(base, 'does-not-exist'));
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /dist-missing/);
    assert.equal(missing.stderr.includes(base), false, missing.stderr);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('production verifier rejects invalid argument handling with a stable reason', () => {
  for (const args of [['--dist'], ['--unknown'], ['--dist', '--dist']]) {
    const result = runVerifierArgs(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, /invalid-arguments/, args.join(' '));
  }
});

test('production verifier rejects an unapproved ordinary public/extra.js', async () => {
  const fixture = await publicFixture();
  try {
    await writeFile(path.join(fixture, 'extra.js'), 'module.exports = {};\n', 'utf8');
    const result = runVerifierArgs(['--public', fixture]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /public-unexpected-file/);
    assert.match(result.stderr, /extra\.js/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects an unapproved nested public/components/extra.js', async () => {
  const fixture = await publicFixture();
  try {
    await writeFile(path.join(fixture, 'components', 'extra.js'), 'module.exports = {};\n', 'utf8');
    const result = runVerifierArgs(['--public', fixture]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /public-unexpected-file/);
    assert.match(result.stderr, /components\/extra\.js/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('production verifier rejects a link inside the public tree', async (t) => {
  const fixture = await publicFixture();
  const target = await createSuiteTempDir('orca-verify-public-target-');
  try {
    try {
      fs.symlinkSync(target, path.join(fixture, 'components', 'linked'), 'junction');
    } catch (error) {
      t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
      return;
    }
    const result = runVerifierArgs(['--public', fixture]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /public-unexpected-link/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test('production verifier scans an allowed ordinary-named public script for forbidden content', async () => {
  const fixture = await publicFixture();
  try {
    const app = path.join(fixture, 'app.js');
    const source = fs.readFileSync(app, 'utf8');
    fs.writeFileSync(app, `${source}\nconst leak = "TEST_PRIVATE_KEY";\n`, 'utf8');
    const result = runVerifierArgs(['--public', fixture]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /public-forbidden-content/);
    assert.match(result.stderr, /app\.js:static-key-identifier/);
    assert.equal(result.stderr.includes(fixture), false, result.stderr);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('artifact contract allowlists use exact normalized relative paths', async () => {
  const rules = await loadArtifactRules();
  assert.equal(rules.findArtifactContractProblem(), null);
  assert.deepEqual(
    [...rules.BRAND_ASSET_FILES].every((file) => rules.PUBLIC_FILES.includes(file)),
    true,
    'brand assets must be listed in PUBLIC_FILES',
  );
  const config = JSON.parse(
    fs.readFileSync(path.join(projectRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'),
  ) as { bundle?: { icon?: string[] } };
  assert.deepEqual(config.bundle?.icon, rules.TAURI_BUNDLE_ICON_FILES);
  for (const entry of rules.TAURI_BUNDLE_ICON_FILES) {
    assert.equal(
      rules.TAURI_ICON_FILES.includes(entry.replace(/^icons\//, '')),
      true,
      entry,
    );
  }
  for (const good of [
    'components/panel.js',
    'dist/adapters/autopick.js',
    'scripts/artifact-rules.mjs',
    'README.md',
  ]) {
    assert.equal(rules.isNormalizedRelativePath(good), true, good);
  }
  for (const bad of [
    '../escape.js',
    'components\\panel.js',
    '/absolute.js',
    'a//b',
    'a/./b',
    '',
    'C:/absolute.js',
    'c:/absolute.js',
    'C:relative.js',
    'c:relative.js',
    'Z:',
  ]) {
    assert.equal(rules.isNormalizedRelativePath(bad), false, bad);
  }
});

test('artifact contract rejects rooted and drive-relative prefixes without weakening allowlists', async () => {
  const rules = await loadArtifactRules();
  assert.equal(rules.findArtifactContractProblem(), null);
  // Rooted and drive-relative spellings must never satisfy the contract.
  for (const prefix of ['C:', 'c:', 'Z:']) {
    for (const suffix of ['', '/foo.js', '/foo/bar.js', 'foo.js', 'foo/bar.js']) {
      const candidate = `${prefix}${suffix}`;
      assert.equal(rules.isNormalizedRelativePath(candidate), false, candidate);
    }
  }
  // Safe relative POSIX paths and the current allowlist entries are unaffected.
  for (const good of [
    'app.js',
    'adapters/autopick.js',
    'public/components/panel.js',
    'scripts/verify-production-package.mjs',
    'THIRD_PARTY_NOTICES.txt',
    ...rules.DIST_FILES,
    ...rules.PUBLIC_FILES,
    ...rules.PACKAGED_SCRIPT_FILES,
    ...rules.PACKAGED_ROOT_FILES,
  ]) {
    assert.equal(rules.isNormalizedRelativePath(good), true, good);
  }
});

test('prepack verifier enforces the exact package layout without npm pack', () => {
  const result = execFileSync(process.execPath, ['scripts/verify-production-package.mjs'], {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(result, /production package check OK/);
});

test('prepack verifier scans forbidden content in an ordinary packaged script and root file', async () => {
  const tree = await loadArtifactTree();
  const scriptFixture = await packageFixture();
  try {
    fs.appendFileSync(
      path.join(scriptFixture, 'scripts', 'tauri-build.mjs'),
      '\nconst leak = "TEST_PRIVATE_KEY";\n',
      'utf8',
    );
    assertVerifierFailure(
      () => tree.verifyPackageLayout(scriptFixture),
      /^scripts-forbidden-content:tauri-build\.mjs:static-key-identifier$/,
    );
  } finally {
    await rm(scriptFixture, { recursive: true, force: true });
  }

  const rootFixture = await packageFixture();
  try {
    fs.appendFileSync(path.join(rootFixture, 'README.md'), '\nMCowBQYDK2Vw\n', 'utf8');
    assertVerifierFailure(
      () => tree.verifyPackageLayout(rootFixture),
      /^package-forbidden-content:README\.md:static-key-material$/,
    );
  } finally {
    await rm(rootFixture, { recursive: true, force: true });
  }
});

test('prepack verifier fails closed on unreadable packaged script and root files', async (t) => {
  const tree = await loadArtifactTree();
  for (const [relative, expected] of [
    ['scripts/tauri-build.mjs', /^scripts-file-unreadable:tauri-build\.mjs$/],
    ['LICENSE', /^package-file-unreadable:LICENSE$/],
  ] as const) {
    const fixture = await packageFixture();
    const restore = tryMakeUnreadable(path.join(fixture, relative));
    try {
      if (!restore) {
        t.skip(`cannot deny read access deterministically on ${process.platform}`);
        continue;
      }
      assertVerifierFailure(() => tree.verifyPackageLayout(fixture), expected);
    } finally {
      restore?.();
      await rm(fixture, { recursive: true, force: true });
    }
  }
});

test('prepack verifier fails closed on non-regular packaged script and root entries', async () => {
  const tree = await loadArtifactTree();
  for (const [relative, expected] of [
    ['scripts/tauri-build.mjs', /^scripts-expected-file-missing:tauri-build\.mjs$/],
    ['LICENSE', /^package-unexpected-entry-type:LICENSE$/],
  ] as const) {
    const fixture = await packageFixture();
    try {
      const target = path.join(fixture, relative);
      await rm(target, { recursive: true, force: true });
      await mkdir(target, { recursive: true });
      assertVerifierFailure(() => tree.verifyPackageLayout(fixture), expected);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  }
});

test('actual npm package contains only allowlisted entries and no forbidden production content', async () => {
  const rules = await loadArtifactRules();
  const staging = await createSuiteTempDir('orca-pack-');
  try {
    const output = execSync(`npm pack --json --silent --pack-destination "${staging}"`, {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(output) as Array<{ filename: string }>;
    assert.equal(parsed.length, 1, output);
    const tarball = path.join(staging, parsed[0].filename);
    const extracted = path.join(staging, 'unpacked');
    await mkdir(extracted, { recursive: true });
    execFileSync('tar', ['-xzf', tarball, '-C', extracted], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const packageRoot = path.join(extracted, 'package');
    const packed = walkFiles(packageRoot).sort();
    assert.deepEqual(packed, [...rules.PACKAGE_FILES].sort(), 'package entry allowlist mismatch');
    for (const file of packed) {
      // Never depend on npm pack naming: fail closed on any source, test,
      // fixture, checkpoint or accidental report that slipped into the archive.
      assert.doesNotMatch(
        file,
        /^(?:src|dist-test|test-support|fixtures?|\.git|\.github)\//i,
        file,
      );
      assert.doesNotMatch(file, /\.test\.|test-support|oabc-locks-core|(^|\/)CHUNK-|checkpoint/i, file);
      // Scan every actual archive entry, including scripts and root files, so
      // the regression does not trust names or restrict itself to dist/.
      const source = fs.readFileSync(path.join(packageRoot, file), 'utf8');
      assert.equal(rules.findForbiddenContent(source), null, file);
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
});

test('production facade is bound to the real filesystem, clock and contention', async () => {
  const root = await createSuiteTempDir('orca-artifacts-');
  const script = [
    'const fs = require("node:fs");',
    'const fsp = fs.promises;',
    'const path = require("node:path");',
    'const fixedNow = 1234567890;',
    'Date.now = () => fixedNow;',
    'const writes = [];',
    'const realWrite = fsp.writeFile;',
    'fsp.writeFile = async (p, data, options) => { writes.push(String(p)); return realWrite(p, data, options); };',
    'const { acquireProcessLock } = require(process.env.ORCA_LOCKS_MODULE);',
    '(async () => {',
    '  const first = await acquireProcessLock({ root: process.env.ORCA_LOCK_ROOT, name: "bound", timeoutMs: 0 });',
    '  const second = await acquireProcessLock({ root: process.env.ORCA_LOCK_ROOT, name: "bound", timeoutMs: 0 });',
    '  const lockPath = path.join(process.env.ORCA_LOCK_ROOT, "bound.lock");',
    '  const record = JSON.parse(fs.readFileSync(lockPath, "utf8"));',
    '  const released = first.ok ? await first.lease.release() : null;',
    '  process.stdout.write("RESULT " + JSON.stringify({',
    '    firstOk: first.ok, secondOk: second.ok, secondCode: second.ok ? null : second.code,',
    '    secondHolder: second.ok ? null : (second.holder && second.holder.pid) || null,',
    '    createdAt: record.createdAt, writes, released,',
    '  }) + "\\n");',
    '  process.exit(0);',
    '})().catch((error) => { process.stdout.write("ERROR " + error.message + "\\n"); process.exit(1); });',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      ORCA_LOCKS_MODULE: path.join(dist, 'oabc-locks.js'),
      ORCA_LOCK_ROOT: root,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  await rm(root, { recursive: true, force: true });

  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('RESULT '));
  assert.ok(line, `${stdout}\n${stderr}`);
  const result = JSON.parse(line!.slice('RESULT '.length)) as Record<string, unknown>;
  assert.equal(result.firstOk, true);
  assert.equal(result.secondOk, false);
  assert.equal(result.secondCode, 'LOCKED');
  assert.equal(result.secondHolder, child.pid);
  assert.equal(result.createdAt, 1234567890);
  const writes = result.writes as string[];
  assert.equal(writes.some((entry) => entry.endsWith('bound.lock')), true);
  assert.equal(writes.some((entry) => entry.endsWith('bound.lock.guard')), true);
  assert.equal(writes.some((entry) => entry.endsWith('bound.lock.guard.claim')), true);
  assert.deepEqual(result.released, { ok: true });
});

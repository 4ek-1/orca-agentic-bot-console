// Fail closed if the production build or desktop bundle inputs contain any
// test-only or runtime-injection artifacts. Run after `npm run build`.
//
// Usage: node scripts/verify-production-dist.mjs [--dist <directory>]
// The optional --dist is used by deterministic verifier tests; Tauri uses the
// default project `dist/`.
//
// Trust boundary: the volume root is trusted, but every existing ancestor from
// the volume root down to and including the selected dist directory must be an
// ordinary directory. A symlink/junction/reparse point anywhere in that chain
// (including the dist root itself) is rejected before traversal. Below the root,
// every entry is lstat'ed and links/non-regular entries fail closed. Diagnostics
// are limited to stable reason codes and the individual entry name; absolute,
// owner, temp and raw OS/module messages are never printed.
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DIST_DIRECTORIES,
  DIST_FILES,
  FORBIDDEN_ACL_EXPORTS,
  FORBIDDEN_BACKUP_EXPORTS,
  FORBIDDEN_BACKUP_PLANNER_TOKENS,
  FORBIDDEN_BACKUP_SOURCE_TOKENS,
  FORBIDDEN_LOCK_EXPORTS,
  PUBLIC_DIRECTORIES,
  PUBLIC_FILES,
  TAURI_BUNDLE_ICON_FILES,
  TAURI_ICON_FILES,
  TAURI_WINDOWS_PLATFORM_CONFIG_JSON,
  TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED,
  findAuthenticodeSigningKeys,
  findForbiddenContent,
  inspectTauriWindowsPlatformConfig,
  validateTauriResources,
} from './artifact-rules.mjs';
import {
  ArtifactTreeError,
  verifyPackageLayout,
  walkArtifactTree,
} from './artifact-tree.mjs';

const root = path.resolve(import.meta.dirname, '..');
const forbiddenName = /(^|[.-])(test|tests|fixtures?|dist-test|runtime-injection)([.-]|$)|test-support|oabc-locks-core/i;
const expectedDirectories = new Set(DIST_DIRECTORIES);
const expectedFiles = new Set(DIST_FILES);

function fail(reason, detail = '') {
  console.error(`production artifact check failed: ${reason}${detail ? ` (${detail})` : ''}`);
  process.exit(1);
}

function parseArguments(argv) {
  let distRoot = null;
  let publicRoot = null;
  const args = [...argv];
  while (args.length > 0) {
    const argument = args.shift();
    if (argument !== '--dist' && argument !== '--public') fail('invalid-arguments');
    const value = args.shift();
    if (!value || value.startsWith('--')) fail('invalid-arguments');
    if (argument === '--dist') {
      if (distRoot !== null) fail('invalid-arguments');
      distRoot = path.resolve(value);
    } else {
      if (publicRoot !== null) fail('invalid-arguments');
      publicRoot = path.resolve(value);
    }
  }
  return {
    distRoot: distRoot ?? path.join(root, 'dist'),
    publicRoot: publicRoot ?? path.join(root, 'public'),
  };
}

function assertSafeRootChain(dist) {
  const absolute = path.resolve(dist);
  const volumeRoot = path.parse(absolute).root;
  const components = absolute.slice(volumeRoot.length).split(path.sep).filter(Boolean);
  let current = volumeRoot;
  for (let index = 0; index < components.length; index += 1) {
    current = path.join(current, components[index]);
    const isRoot = index === components.length - 1;
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      fail(isRoot ? 'dist-missing' : 'dist-ancestor-unreadable');
    }
    if (stats.isSymbolicLink()) {
      fail(isRoot ? 'dist-root-link' : 'dist-ancestor-link');
    }
    if (isRoot) {
      if (!stats.isDirectory()) fail('dist-not-directory');
    } else if (!stats.isDirectory()) {
      fail('dist-ancestor-not-directory');
    }
  }
}

function walk(directory, relative, state) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    fail('traversal-error');
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    let stats;
    try {
      stats = lstatSync(full);
    } catch {
      fail('entry-inspection-failed', entry.name);
    }
    if (entry.isSymbolicLink() || stats.isSymbolicLink()) {
      fail('unexpected-link', entry.name);
    }
    if (!stats.isDirectory() && !stats.isFile()) {
      fail('unexpected-entry-type', entry.name);
    }
    // Every path component is checked, including directories that are empty.
    if (forbiddenName.test(entry.name)) {
      fail('forbidden-name', entry.name);
    }
    if (stats.isDirectory()) {
      state.directories.add(rel);
      walk(full, rel, state);
    } else {
      state.files.add(rel);
      let source;
      try {
        source = readFileSync(full, 'utf8');
      } catch {
        fail('file-unreadable', rel);
      }
      // Scan every regular file, not just selected modules, so an
      // ordinary-named extra module cannot smuggle key or test hooks.
      const forbidden = findForbiddenContent(source);
      if (forbidden) fail('forbidden-content', `${rel}:${forbidden}`);
    }
  }
}

function assertExactAllowlist(state) {
  for (const file of expectedFiles) {
    if (!state.files.has(file)) fail('expected-file-missing', file);
  }
  for (const directory of expectedDirectories) {
    if (!state.directories.has(directory)) fail('expected-directory-missing', directory);
  }
  for (const file of state.files) {
    if (!expectedFiles.has(file)) fail('unexpected-file', file);
  }
  for (const directory of state.directories) {
    if (!expectedDirectories.has(directory)) fail('unexpected-directory', directory);
  }
}

async function main() {
  const { distRoot: dist, publicRoot } = parseArguments(process.argv.slice(2));
  assertSafeRootChain(dist);
  const state = { files: new Set(), directories: new Set() };
  walk(dist, '', state);
  assertExactAllowlist(state);

  try {
    walkArtifactTree(publicRoot, {
      prefix: 'public',
      expectedFiles: PUBLIC_FILES,
      expectedDirectories: PUBLIC_DIRECTORIES,
    });
    verifyPackageLayout(root);
  } catch (error) {
    if (error instanceof ArtifactTreeError) fail(error.code, error.detail);
    throw error;
  }

  try {
    walkArtifactTree(path.join(root, 'src-tauri', 'icons'), {
      prefix: 'icons',
      expectedFiles: TAURI_ICON_FILES,
      expectedDirectories: [],
    });
  } catch (error) {
    if (error instanceof ArtifactTreeError) fail(error.code, error.detail);
    throw error;
  }

  const locksEntry = path.join(dist, 'oabc-locks.js');
  if (!existsSync(locksEntry)) fail('lock-module-missing');
  let locksModule;
  try {
    locksModule = await import(`file://${locksEntry.replaceAll('\\', '/')}`);
  } catch {
    fail('lock-module-import-failed');
  }
  const locks = locksModule?.default ?? {};
  for (const key of FORBIDDEN_LOCK_EXPORTS) {
    if (key in locks) fail('forbidden-export', key);
  }

  const backupEntry = path.join(dist, 'oabc-backup.js');
  if (!existsSync(backupEntry)) fail('backup-module-missing');
  let backupSource;
  try {
    backupSource = readFileSync(backupEntry, 'utf8');
  } catch {
    fail('backup-module-unreadable');
  }
  for (const token of FORBIDDEN_BACKUP_SOURCE_TOKENS) {
    if (backupSource.includes(token)) fail('forbidden-backup-token', token);
  }
  if (existsSync(path.join(dist, 'oabc-backup-test-support.js'))) fail('backup-test-support-shipped');
  let backupModule;
  try {
    backupModule = await import(`file://${backupEntry.replaceAll('\\', '/')}`);
  } catch {
    fail('backup-module-import-failed');
  }
  const backup = backupModule?.default ?? {};
  for (const key of FORBIDDEN_BACKUP_EXPORTS) {
    if (key in backup) fail('forbidden-backup-export', key);
  }

  const aclEntry = path.join(dist, 'oabc-backup-acl.js');
  if (!existsSync(aclEntry)) fail('backup-acl-module-missing');
  let aclModule;
  try {
    aclModule = await import(`file://${aclEntry.replaceAll('\\', '/')}`);
  } catch {
    fail('backup-acl-module-import-failed');
  }
  const inspectAcl = aclModule.inspectBackupRootAcl;
  if (typeof inspectAcl !== 'function') fail('backup-acl-inspector-missing');
  let inspection;
  try {
    inspection = inspectAcl({ root: path.join(dist, 'synthetic-root'), volumeRoot: path.parse(dist).root });
  } catch {
    fail('backup-acl-inspector-threw');
  }
  if (!inspection || inspection.ok !== false || inspection.reason !== 'acl-capability-unavailable') {
    fail('backup-acl-not-fail-closed');
  }
  for (const key of FORBIDDEN_ACL_EXPORTS) {
    if (key in aclModule) fail('forbidden-acl-export', key);
  }

  for (const name of ['oabc-backup-retention.js', 'oabc-backup-restore.js']) {
    const entry = path.join(dist, name);
    if (!existsSync(entry)) fail('backup-plan-module-missing', name);
    let source;
    try {
      source = readFileSync(entry, 'utf8');
    } catch {
      fail('backup-plan-module-unreadable', name);
    }
    // These planners are pure: no filesystem import and no test/key hooks.
    if (source.includes('node:fs')) fail('backup-plan-module-impure', name);
    for (const token of FORBIDDEN_BACKUP_PLANNER_TOKENS) {
      if (source.includes(token)) fail('forbidden-backup-plan-token', `${name}:${token}`);
    }
  }

  const tauriConfigPath = path.join(root, 'src-tauri', 'tauri.conf.json');
  let tauriConfig;
  try {
    tauriConfig = JSON.parse(readFileSync(tauriConfigPath, 'utf8'));
  } catch {
    fail('tauri-config-error');
  }
  const tauriDir = path.join(root, 'src-tauri');
  for (const name of TAURI_WINDOWS_PLATFORM_CONFIG_UNSUPPORTED) {
    if (existsSync(path.join(tauriDir, name))) {
      fail('tauri-windows-config-unsupported-format', name);
    }
  }
  const windowsConfigPath = path.join(tauriDir, TAURI_WINDOWS_PLATFORM_CONFIG_JSON);
  let windowsConfigSource = null;
  if (existsSync(windowsConfigPath)) {
    try {
      windowsConfigSource = readFileSync(windowsConfigPath, 'utf8');
    } catch {
      fail('tauri-windows-config-error', TAURI_WINDOWS_PLATFORM_CONFIG_JSON);
    }
  }
  const windowsConfigCheck = inspectTauriWindowsPlatformConfig(windowsConfigSource);
  if (!windowsConfigCheck.ok) {
    if (windowsConfigCheck.reason === 'tauri-authenticode-signing-configured') {
      fail('tauri-authenticode-signing-configured', `${TAURI_WINDOWS_PLATFORM_CONFIG_JSON}:${windowsConfigCheck.signingKeys.join(',')}`);
    }
    fail(windowsConfigCheck.reason, TAURI_WINDOWS_PLATFORM_CONFIG_JSON);
  }
  const resourceCheck = validateTauriResources(tauriConfig.bundle?.resources);
  if (!resourceCheck.ok) {
    fail(resourceCheck.reason, resourceCheck.detail ?? '');
  }
  const bundleIcons = tauriConfig.bundle?.icon;
  if (
    !Array.isArray(bundleIcons)
    || bundleIcons.length !== TAURI_BUNDLE_ICON_FILES.length
    || bundleIcons.some((entry, index) => entry !== TAURI_BUNDLE_ICON_FILES[index])
  ) {
    fail('tauri-icon-list-mismatch');
  }
  const beforeBuild = String(tauriConfig.build?.beforeBuildCommand ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    beforeBuild
    !== 'npm run build && node scripts/verify-production-dist.mjs && node scripts/verify-production-package.mjs'
  ) {
    fail('tauri-build-command-mismatch');
  }
  const beforeBundle = String(tauriConfig.build?.beforeBundleCommand ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    beforeBundle
    !== 'node scripts/oabc-swap-helper-pin.mjs src-tauri/target/release/orca-console.exe'
  ) {
    fail('tauri-bundle-command-mismatch');
  }
  if (findAuthenticodeSigningKeys(tauriConfig).length > 0) {
    fail('tauri-authenticode-signing-configured');
  }

  console.log('production artifact check OK');
}

main().catch(() => fail('unexpected-error'));

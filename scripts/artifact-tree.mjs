// Shared filesystem checks for the production artifact contract. Both the
// build verifier and the prepack verifier use these helpers so dist, public and
// package contents cannot drift apart. Diagnostics are limited to stable reason
// codes and a single relative entry name; absolute/owner/temp paths and raw OS
// messages are never printed.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DIST_DIRECTORIES,
  DIST_FILES,
  PACKAGE_FILES,
  PACKAGE_FILES_FIELD,
  PACKAGED_ROOT_FILES,
  PACKAGED_SCRIPT_FILES,
  PUBLIC_DIRECTORIES,
  PUBLIC_FILES,
  findArtifactContractProblem,
  findForbiddenContent,
  isNormalizedRelativePath,
  isTextualAsset,
} from './artifact-rules.mjs';

export class ArtifactTreeError extends Error {
  constructor(code, detail = '') {
    super(`${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'ArtifactTreeError';
    this.code = code;
    this.detail = detail;
  }
}

// Keep the historic dist reason codes while giving public/package checks their
// own stable namespaces.
const LEGACY_DIST_CODES = {
  missing: 'dist-missing',
  'ancestor-unreadable': 'dist-ancestor-unreadable',
  'root-link': 'dist-root-link',
  'ancestor-link': 'dist-ancestor-link',
  'not-directory': 'dist-not-directory',
  'ancestor-not-directory': 'dist-ancestor-not-directory',
  traversal: 'traversal-error',
  'entry-inspection': 'entry-inspection-failed',
  'unexpected-link': 'unexpected-link',
  'unexpected-entry-type': 'unexpected-entry-type',
  'forbidden-name': 'forbidden-name',
  'file-unreadable': 'file-unreadable',
  'forbidden-content': 'forbidden-content',
  'expected-file-missing': 'expected-file-missing',
  'expected-directory-missing': 'expected-directory-missing',
  'unexpected-file': 'unexpected-file',
  'unexpected-directory': 'unexpected-directory',
  'unnormalized-path': 'dist-unnormalized-path',
};

const forbiddenName = /(^|[.-])(test|tests|fixtures?|dist-test|runtime-injection)([.-]|$)|test-support|oabc-locks-core/i;

function reason(prefix, name) {
  if (prefix === 'dist') return LEGACY_DIST_CODES[name] ?? `dist-${name}`;
  return `${prefix}-${name}`;
}

/** Fail closed if any ancestor from the volume root to the selected root is not an ordinary directory. */
export function assertSafeRootChain(root, prefix = 'dist') {
  const absolute = path.resolve(root);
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
      throw new ArtifactTreeError(reason(prefix, isRoot ? 'missing' : 'ancestor-unreadable'));
    }
    if (stats.isSymbolicLink()) {
      throw new ArtifactTreeError(reason(prefix, isRoot ? 'root-link' : 'ancestor-link'));
    }
    if (isRoot) {
      if (!stats.isDirectory()) throw new ArtifactTreeError(reason(prefix, 'not-directory'));
    } else if (!stats.isDirectory()) {
      throw new ArtifactTreeError(reason(prefix, 'ancestor-not-directory'));
    }
  }
}

function walk(directory, relative, prefix, state) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    throw new ArtifactTreeError(reason(prefix, 'traversal'));
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (!isNormalizedRelativePath(rel)) {
      throw new ArtifactTreeError(reason(prefix, 'unnormalized-path'), entry.name);
    }
    let stats;
    try {
      stats = lstatSync(full);
    } catch {
      throw new ArtifactTreeError(reason(prefix, 'entry-inspection'), entry.name);
    }
    if (entry.isSymbolicLink() || stats.isSymbolicLink()) {
      throw new ArtifactTreeError(reason(prefix, 'unexpected-link'), entry.name);
    }
    if (!stats.isDirectory() && !stats.isFile()) {
      throw new ArtifactTreeError(reason(prefix, 'unexpected-entry-type'), entry.name);
    }
    if (forbiddenName.test(entry.name)) {
      throw new ArtifactTreeError(reason(prefix, 'forbidden-name'), entry.name);
    }
    if (stats.isDirectory()) {
      state.directories.add(rel);
      walk(full, rel, prefix, state);
      continue;
    }
    state.files.add(rel);
    if (!state.scanContent || !isTextualAsset(rel)) continue;
    let source;
    try {
      source = readFileSync(full, 'utf8');
    } catch {
      throw new ArtifactTreeError(reason(prefix, 'file-unreadable'), rel);
    }
    const forbidden = findForbiddenContent(source);
    if (forbidden) {
      throw new ArtifactTreeError(reason(prefix, 'forbidden-content'), `${rel}:${forbidden}`);
    }
  }
}

function assertExact(state, prefix, expectedFiles, expectedDirectories) {
  const expectedFileSet = new Set(expectedFiles);
  const expectedDirectorySet = new Set(expectedDirectories);
  for (const file of expectedFileSet) {
    if (!state.files.has(file)) {
      throw new ArtifactTreeError(reason(prefix, 'expected-file-missing'), file);
    }
  }
  for (const directory of expectedDirectorySet) {
    if (!state.directories.has(directory)) {
      throw new ArtifactTreeError(reason(prefix, 'expected-directory-missing'), directory);
    }
  }
  for (const file of state.files) {
    if (!expectedFileSet.has(file)) {
      throw new ArtifactTreeError(reason(prefix, 'unexpected-file'), file);
    }
  }
  for (const directory of state.directories) {
    if (!expectedDirectorySet.has(directory)) {
      throw new ArtifactTreeError(reason(prefix, 'unexpected-directory'), directory);
    }
  }
}

/**
 * Walk one artifact root, reject links/reparse points, non-regular entries,
 * unreadable files and forbidden content, then enforce the exact allowlist.
 */
export function walkArtifactTree(root, options) {
  const {
    prefix = 'dist',
    expectedFiles,
    expectedDirectories,
    scanContent = true,
  } = options;
  assertSafeRootChain(root, prefix);
  const state = { files: new Set(), directories: new Set(), scanContent };
  walk(root, '', prefix, state);
  assertExact(state, prefix, expectedFiles, expectedDirectories);
  return {
    files: [...state.files].sort(),
    directories: [...state.directories].sort(),
  };
}

function assertRegularRootFile(root, relative, prefix) {
  const full = path.join(root, relative);
  let stats;
  try {
    stats = lstatSync(full);
  } catch {
    throw new ArtifactTreeError(reason(prefix, 'expected-file-missing'), relative);
  }
  if (stats.isSymbolicLink()) {
    throw new ArtifactTreeError(reason(prefix, 'unexpected-link'), relative);
  }
  if (!stats.isFile()) {
    throw new ArtifactTreeError(reason(prefix, 'unexpected-entry-type'), relative);
  }
  return full;
}

/** Read and content-scan a mandatory root file; never accept an unreadable one. */
function scanRootFile(root, relative, prefix) {
  const full = assertRegularRootFile(root, relative, prefix);
  let source;
  try {
    source = readFileSync(full, 'utf8');
  } catch {
    throw new ArtifactTreeError(reason(prefix, 'file-unreadable'), relative);
  }
  const forbidden = findForbiddenContent(source);
  if (forbidden) {
    throw new ArtifactTreeError(reason(prefix, 'forbidden-content'), `${relative}:${forbidden}`);
  }
}

/**
 * Enforce the exact package layout a `files` glob set may select:
 * the `files` field itself, the dist/public/scripts trees, and npm's mandatory
 * root files. Never invokes `npm pack`, so it is safe from a PrePack lifecycle.
 */
export function verifyPackageLayout(projectRoot) {
  const contractProblem = findArtifactContractProblem();
  if (contractProblem) {
    throw new ArtifactTreeError('artifact-contract-invalid', contractProblem);
  }

  const manifestPath = path.join(projectRoot, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new ArtifactTreeError('package-manifest-unreadable');
  }
  const filesField = manifest?.files;
  if (
    !Array.isArray(filesField)
    || filesField.length !== PACKAGE_FILES_FIELD.length
    || filesField.some((entry, index) => entry !== PACKAGE_FILES_FIELD[index])
  ) {
    throw new ArtifactTreeError('package-files-field-mismatch');
  }

  const distTree = walkArtifactTree(path.join(projectRoot, 'dist'), {
    prefix: 'dist',
    expectedFiles: DIST_FILES,
    expectedDirectories: DIST_DIRECTORIES,
  });
  const publicTree = walkArtifactTree(path.join(projectRoot, 'public'), {
    prefix: 'public',
    expectedFiles: PUBLIC_FILES,
    expectedDirectories: PUBLIC_DIRECTORIES,
  });
  const scriptsTree = walkArtifactTree(path.join(projectRoot, 'scripts'), {
    prefix: 'scripts',
    expectedFiles: PACKAGED_SCRIPT_FILES,
    expectedDirectories: [],
  });

  for (const relative of PACKAGED_ROOT_FILES) {
    scanRootFile(projectRoot, relative, 'package');
  }

  const actual = [
    ...PACKAGED_ROOT_FILES,
    ...distTree.files.map((file) => `dist/${file}`),
    ...publicTree.files.map((file) => `public/${file}`),
    ...scriptsTree.files.map((file) => `scripts/${file}`),
  ].sort();
  const expected = [...PACKAGE_FILES].sort();
  if (actual.length !== expected.length) {
    throw new ArtifactTreeError('package-entry-count-mismatch', `${actual.length}`);
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (actual[index] !== expected[index]) {
      throw new ArtifactTreeError('package-entry-unapproved', actual[index]);
    }
  }

  return {
    files: actual.length,
    distFiles: distTree.files.length,
    publicFiles: publicTree.files.length,
    scriptFiles: scriptsTree.files.length,
    rootFiles: PACKAGED_ROOT_FILES.length,
  };
}

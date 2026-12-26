import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * One per-run root for every JavaScript suite temporary directory:
 * `%TEMP%/orca-suite-<runId>/`. The wrapper owns that root and is the only
 * code allowed to delete it; helpers only create/remove directories inside it.
 * The root is created lazily on the first registration so importing the helper
 * leaves nothing behind. A direct run publishes the generated root/run id and
 * owner token in `process.env`, so child processes share the same verified root.
 */
const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_OWNER_TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const OWNER_MARKER_NAME = '.orca-suite-owner';
const tempRoot = realpathSync(os.tmpdir());
const inheritedRunId = process.env.OABC_SUITE_TEMP_RUN_ID;
if (inheritedRunId !== undefined && (!SAFE_RUN_ID.test(inheritedRunId) || inheritedRunId.includes('..'))) {
  throw new Error('refusing an invalid suite temp run id');
}
export const SUITE_TEMP_RUN_ID = inheritedRunId || randomBytes(8).toString('hex');
let activeRunId = SUITE_TEMP_RUN_ID;
const expectedRoot = path.join(tempRoot, `orca-suite-${SUITE_TEMP_RUN_ID}`);
const inheritedRoot = process.env.OABC_SUITE_TEMP_ROOT;
if (inheritedRoot !== undefined && (!inheritedRoot || path.resolve(inheritedRoot) !== path.resolve(expectedRoot))) {
  throw new Error('refusing a suite temp root that does not match this run id');
}
const inheritedOwnerToken = process.env.OABC_SUITE_TEMP_OWNER_TOKEN;
if (inheritedRoot !== undefined
  && (inheritedOwnerToken === undefined || !SAFE_OWNER_TOKEN.test(inheritedOwnerToken))) {
  throw new Error('refusing an inherited suite temp root without a valid owner token');
}
const directRun = inheritedRoot === undefined;
let activeOwnerToken = inheritedOwnerToken;
// Wrapper provenance applies only to an inherited wrapper root. A direct
// creator always writes standalone provenance, even if a wrapper flag leaked
// into its environment without the matching inherited root and token.
let activeOwnerKind = (!directRun && process.env.OABC_SUITE_TEMP_WRAPPER === '1')
  ? 'wrapper'
  : 'standalone';
let rootOwnedByThisProcess = false;
let rootIdentity;
let cachedRoot = '';
const owned = new Map();
const registered = new Set();
let exitHookInstalled = false;

const DIAGNOSTIC_ERROR_CODES = new Set([
  'ENOENT', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EIO',
]);
const REMOVAL_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

function diagnosticErrorCode(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  return typeof code === 'string' && DIAGNOSTIC_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}

function assertNoLinksInsideTemp(candidate, mustExist) {
  const absolute = path.resolve(candidate);
  const relative = path.relative(tempRoot, absolute);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('refusing a suite temp path outside the OS temp folder');
  }
  let probe = tempRoot;
  for (const segment of relative.split(path.sep)) {
    probe = path.join(probe, segment);
    try {
      const stat = lstatSync(probe);
      if (stat.isSymbolicLink() || stat.isJunction?.()) {
        throw new Error('refusing a suite temp path that crosses a link');
      }
      if (realpathSync(probe) !== probe) {
        throw new Error('refusing a redirected suite temp path');
      }
    } catch (error) {
      if (mustExist || error?.code !== 'ENOENT') throw error;
      break;
    }
  }
  return absolute;
}

function ownerMarkerContent(runId, token) {
  return activeOwnerKind === 'wrapper'
    ? `${runId}\n${token}\nwrapper\n`
    : `${runId}\n${token}\n`;
}

function writeOwnerMarker(root, runId, token) {
  const marker = path.join(root, OWNER_MARKER_NAME);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
    | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(marker, flags, 0o600);
  try {
    writeSync(fd, ownerMarkerContent(runId, token));
  } finally {
    closeSync(fd);
  }
}

function assertValidatedRunRoot() {
  const root = assertNoLinksInsideTemp(cachedRoot || expectedRoot, true);
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.isJunction?.()) {
    throw new Error('refusing a non-directory suite temp root');
  }
  if (rootIdentity && (stat.dev !== rootIdentity.dev || stat.ino !== rootIdentity.ino)) {
    throw new Error('refusing a replaced suite temp root');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('refusing a suite temp root owned by another user');
  }
  return root;
}

function validateJournal() {
  const journal = process.env.OABC_SUITE_TEMP_JOURNAL;
  if (journal === undefined) return undefined;
  if (!journal) throw new Error('refusing an empty suite temp journal path');
  const root = assertValidatedRunRoot();
  const absolute = path.resolve(journal);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || path.dirname(absolute) !== root) {
    throw new Error('refusing a suite temp journal outside this run root');
  }
  // Its parent must already be the verified run root; the journal itself may
  // not exist yet, but an existing link, hardlink, or foreign file is never trusted.
  try {
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.isJunction?.()
      || stat.nlink !== 1 || realpathSync(absolute) !== absolute) {
      throw new Error('refusing a redirected suite temp journal');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('refusing a suite temp journal owned by another user');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return absolute;
}

function appendJournalEntry(entry) {
  const journal = validateJournal();
  if (!journal) return;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(journal, flags, 0o600);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.nlink !== 1) {
      throw new Error('refusing a redirected suite temp journal');
    }
    if (typeof process.getuid === 'function' && fdStat.uid !== process.getuid()) {
      throw new Error('refusing a suite temp journal owned by another user');
    }
    const pathStat = lstatSync(journal);
    if (pathStat.isSymbolicLink() || pathStat.isJunction?.()
      || pathStat.nlink !== 1
      || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino
      || realpathSync(journal) !== journal) {
      throw new Error('refusing a redirected suite temp journal');
    }
    writeSync(fd, `${entry}\n`);
  } finally {
    closeSync(fd);
  }
}

export function getSuiteTempRoot() {
  if (cachedRoot) {
    assertNoLinksInsideTemp(cachedRoot, true);
    return cachedRoot;
  }
  if (directRun) {
    // Exclusive creation proves this process created the root. It is never
    // recursively removed here; only children registered below are removed.
    mkdirSync(expectedRoot, { recursive: false });
    rootOwnedByThisProcess = true;
    const rootStat = lstatSync(expectedRoot);
    rootIdentity = { dev: rootStat.dev, ino: rootStat.ino };
    const ownerToken = randomBytes(24).toString('hex');
    writeOwnerMarker(expectedRoot, SUITE_TEMP_RUN_ID, ownerToken);
    activeOwnerToken = ownerToken;
    process.env.OABC_SUITE_TEMP_OWNER_TOKEN = ownerToken;
  } else {
    assertNoLinksInsideTemp(expectedRoot, true);
    const stat = lstatSync(expectedRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.isJunction?.()) {
      throw new Error('refusing a non-directory suite temp root');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('refusing a suite temp root owned by another user');
    }
    const identity = { dev: stat.dev, ino: stat.ino };
    withVerifiedDirectoryCwdSync(expectedRoot, identity, () => {
      verifyOwnerMarkerInVerifiedRootSync(identity);
    });
    rootIdentity = identity;
  }
  cachedRoot = assertNoLinksInsideTemp(expectedRoot, true);
  process.env.OABC_SUITE_TEMP_ROOT ??= cachedRoot;
  process.env.OABC_SUITE_TEMP_RUN_ID ??= SUITE_TEMP_RUN_ID;
  validateJournal();
  installExitHook();
  return cachedRoot;
}

function verifyOwnerMarkerInVerifiedRootSync(rootIdentity) {
  const token = activeOwnerToken;
  if (!token || !SAFE_OWNER_TOKEN.test(token)) {
    throw new Error('refusing an unverified suite temp root');
  }
  assertCwdIdentitySync(rootIdentity);
  // The caller chdir'd into the verified root, so the marker is addressed by
  // its relative name inside that root handle rather than a mutable path.
  const markerName = OWNER_MARKER_NAME;
  const expected = ownerMarkerContent(activeRunId, token);
  const initial = lstatSync(markerName);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.isJunction?.()
    || initial.nlink !== 1) {
    throw new Error('refusing an unverified suite temp root');
  }
  if (typeof process.getuid === 'function' && initial.uid !== process.getuid()) {
    throw new Error('refusing a suite temp root owned by another user');
  }
  let markerFd;
  try {
    markerFd = openSync(markerName, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(markerFd);
    const pathStat = lstatSync(markerName);
    if (!fdStat.isFile() || fdStat.nlink !== 1
      || !pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
      || pathStat.nlink !== 1 || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino
      || pathStat.dev !== initial.dev || pathStat.ino !== initial.ino) {
      throw new Error('refusing an unverified suite temp root');
    }
    if (typeof process.getuid === 'function'
      && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) {
      throw new Error('refusing a suite temp root owned by another user');
    }
    if (readFileSync(markerFd, 'utf8') !== expected) {
      throw new Error('refusing an unverified suite temp root');
    }
    assertCwdIdentitySync(rootIdentity);
  } finally {
    if (markerFd !== undefined) closeSync(markerFd);
  }
}

function assertRootOwnedAtMutationSync() {
  const root = getSuiteTempRoot();
  if (!activeOwnerToken || !SAFE_OWNER_TOKEN.test(activeOwnerToken)) {
    throw new Error('refusing an unverified suite temp root');
  }
  if (!rootIdentity) {
    throw new Error('refusing an unverified suite temp root');
  }
  withVerifiedDirectoryCwdSync(root, rootIdentity, () => {
    verifyOwnerMarkerInVerifiedRootSync(rootIdentity);
  });
  return root;
}

function isSharedTempParent(dirPath) {
  return path.resolve(dirPath) === tempRoot;
}

function assertEntryIsSafeSync(entryPath, stat, { checkOwner = true } = {}) {
  if (stat.isSymbolicLink() || stat.isJunction?.()) {
    throw new Error('refusing a suite temp path that contains a link');
  }
  if (checkOwner && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('refusing a suite temp entry owned by another user');
  }
  if (realpathSync(entryPath) !== entryPath) {
    throw new Error('refusing a redirected suite temp entry');
  }
}

function assertDirectoryIdentitySync(dirPath, identity, options = {}) {
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.isJunction?.()
    || stat.dev !== identity.dev || stat.ino !== identity.ino) {
    throw new Error('refusing a replaced suite temp directory');
  }
  assertEntryIsSafeSync(dirPath, stat, options);
}

function openVerifiedDirectorySync(dirPath, identity, { checkOwner = true } = {}) {
  assertDirectoryIdentitySync(dirPath, identity, { checkOwner });
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
    | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(dirPath, flags);
  try {
    const fdStat = fstatSync(fd);
    const pathStat = lstatSync(dirPath);
    if (!fdStat.isDirectory() || fdStat.dev !== identity.dev || fdStat.ino !== identity.ino
      || !pathStat.isDirectory() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
      || pathStat.dev !== identity.dev || pathStat.ino !== identity.ino
      || realpathSync(dirPath) !== dirPath) {
      throw new Error('refusing a replaced suite temp directory');
    }
    if (checkOwner && typeof process.getuid === 'function'
      && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) {
      throw new Error('refusing a suite temp directory owned by another user');
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function assertSafeEntryName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..'
    || name.includes('/') || name.includes('\\') || path.basename(name) !== name) {
    throw new Error('refusing a suite temp entry outside its verified parent');
  }
}

function assertCwdIdentitySync(identity) {
  const dotStat = lstatSync('.');
  if (!dotStat.isDirectory() || dotStat.dev !== identity.dev || dotStat.ino !== identity.ino) {
    throw new Error('refusing a replaced suite temp directory');
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
    | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync('.', flags);
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isDirectory() || fdStat.dev !== identity.dev || fdStat.ino !== identity.ino) {
      throw new Error('refusing a replaced suite temp directory');
    }
  } finally {
    closeSync(fd);
  }
}

function withVerifiedParentCwdSync(parentPath, parentIdentity, fn) {
  const previousCwd = process.cwd();
  process.chdir(parentPath);
  try {
    assertCwdIdentitySync(parentIdentity);
    return fn();
  } finally {
    process.chdir(previousCwd);
  }
}

function withVerifiedDirectoryCwdSync(dirName, identity, fn) {
  const previousCwd = process.cwd();
  process.chdir(dirName);
  try {
    assertCwdIdentitySync(identity);
    return fn();
  } finally {
    process.chdir(previousCwd);
  }
}

function assertOpenParentIdentitySync(parentFd, parentIdentity) {
  const parentStat = fstatSync(parentFd);
  if (!parentStat.isDirectory()
    || parentStat.dev !== parentIdentity.dev || parentStat.ino !== parentIdentity.ino) {
    throw new Error('refusing a replaced suite temp directory');
  }
}

function unlinkVerifiedFileSync(parentPath, parentIdentity, entryPath) {
  if (path.dirname(entryPath) !== parentPath) {
    throw new Error('refusing to unlink an entry outside its verified parent');
  }
  const entryName = path.basename(entryPath);
  assertSafeEntryName(entryName);
  const parentFd = openVerifiedDirectorySync(parentPath, parentIdentity,
    { checkOwner: !isSharedTempParent(parentPath) });
  let fileFd;
  try {
    const initial = lstatSync(entryPath);
    if (initial.isSymbolicLink() || initial.isJunction?.()) {
      throw new Error('refusing a suite temp path that contains a link');
    }
    if (!initial.isFile()) {
      throw new Error('refusing to remove a non-regular suite temp entry');
    }
    if (initial.nlink !== 1) {
      throw new Error('refusing to unlink a hard-linked suite temp file');
    }
    assertEntryIsSafeSync(entryPath, initial);
    withVerifiedParentCwdSync(parentPath, parentIdentity, () => {
      const relInitial = lstatSync(entryName);
      if (relInitial.isSymbolicLink() || relInitial.isJunction?.()) {
        throw new Error('refusing a suite temp path that contains a link');
      }
      if (!relInitial.isFile()) {
        throw new Error('refusing to remove a non-regular suite temp entry');
      }
      if (relInitial.nlink !== 1) {
        throw new Error('refusing to unlink a hard-linked suite temp file');
      }
      if (relInitial.dev !== initial.dev || relInitial.ino !== initial.ino) {
        throw new Error('refusing a replaced suite temp file');
      }
      if (typeof process.getuid === 'function' && relInitial.uid !== process.getuid()) {
        throw new Error('refusing a suite temp entry owned by another user');
      }
      fileFd = openSync(entryName, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const fdStat = fstatSync(fileFd);
      const pathStat = lstatSync(entryName);
      if (!fdStat.isFile() || fdStat.nlink !== 1
        || !pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
        || pathStat.nlink !== 1 || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino
        || pathStat.dev !== relInitial.dev || pathStat.ino !== relInitial.ino) {
        throw new Error('refusing to unlink an unverified suite temp file');
      }
      if (typeof process.getuid === 'function'
        && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) {
        throw new Error('refusing a suite temp entry owned by another user');
      }
      assertOpenParentIdentitySync(parentFd, parentIdentity);
      assertCwdIdentitySync(parentIdentity);
      assertRootOwnedAtMutationSync();
      assertCwdIdentitySync(parentIdentity);
      const finalStat = lstatSync(entryName);
      if (!finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.isJunction?.()
        || finalStat.nlink !== 1 || finalStat.dev !== fdStat.dev || finalStat.ino !== fdStat.ino
        || (typeof process.getuid === 'function' && finalStat.uid !== process.getuid())) {
        throw new Error('refusing to unlink an unverified suite temp file');
      }
      unlinkSync(entryName);
    });
  } finally {
    if (fileFd !== undefined) closeSync(fileFd);
    closeSync(parentFd);
  }
}

function removeVerifiedOwnerMarkerInVerifiedRootSync(rootIdentity) {
  const token = activeOwnerToken;
  if (!token || !SAFE_OWNER_TOKEN.test(token)) {
    throw new Error('refusing an unverified suite temp root');
  }
  assertCwdIdentitySync(rootIdentity);
  // The caller chdir'd into the verified root, so the marker is addressed by
  // its relative name inside that root handle rather than a mutable path.
  const markerName = OWNER_MARKER_NAME;
  const expected = ownerMarkerContent(activeRunId, token);
  const initial = lstatSync(markerName);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.isJunction?.()
    || initial.nlink !== 1) {
    throw new Error('refusing an unverified suite temp root');
  }
  if (typeof process.getuid === 'function' && initial.uid !== process.getuid()) {
    throw new Error('refusing a suite temp root owned by another user');
  }
  let markerFd;
  try {
    markerFd = openSync(markerName, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(markerFd);
    const pathStat = lstatSync(markerName);
    if (!fdStat.isFile() || fdStat.nlink !== 1
      || !pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
      || pathStat.nlink !== 1 || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino
      || pathStat.dev !== initial.dev || pathStat.ino !== initial.ino) {
      throw new Error('refusing an unverified suite temp root');
    }
    if (typeof process.getuid === 'function'
      && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) {
      throw new Error('refusing a suite temp root owned by another user');
    }
    if (readFileSync(markerFd, 'utf8') !== expected) {
      throw new Error('refusing an unverified suite temp root');
    }
    assertCwdIdentitySync(rootIdentity);
    const finalStat = lstatSync(markerName);
    if (!finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.isJunction?.()
      || finalStat.nlink !== 1 || finalStat.dev !== fdStat.dev || finalStat.ino !== fdStat.ino
      || (typeof process.getuid === 'function' && finalStat.uid !== process.getuid())) {
      throw new Error('refusing an unverified suite temp root');
    }
    assertCwdIdentitySync(rootIdentity);
    unlinkSync(markerName);
  } finally {
    if (markerFd !== undefined) closeSync(markerFd);
  }
}

function rmdirVerifiedDirectorySync(parentPath, parentIdentity, entryPath, identity, { removeMarker = false } = {}) {
  if (path.dirname(entryPath) !== parentPath) {
    throw new Error('refusing to remove a directory outside its verified parent');
  }
  const entryName = path.basename(entryPath);
  assertSafeEntryName(entryName);
  if (!removeMarker) {
    assertRootOwnedAtMutationSync();
  }
  const parentFd = openVerifiedDirectorySync(parentPath, parentIdentity,
    { checkOwner: !isSharedTempParent(parentPath) });
  let dirFd;
  try {
    const initial = lstatSync(entryPath);
    if (!initial.isDirectory() || initial.isSymbolicLink() || initial.isJunction?.()
      || initial.dev !== identity.dev || initial.ino !== identity.ino) {
      throw new Error('refusing a replaced suite temp directory');
    }
    assertEntryIsSafeSync(entryPath, initial);
    withVerifiedParentCwdSync(parentPath, parentIdentity, () => {
      const relInitial = lstatSync(entryName);
      if (!relInitial.isDirectory() || relInitial.isSymbolicLink() || relInitial.isJunction?.()
        || relInitial.dev !== identity.dev || relInitial.ino !== identity.ino) {
        throw new Error('refusing a replaced suite temp directory');
      }
      if (typeof process.getuid === 'function' && relInitial.uid !== process.getuid()) {
        throw new Error('refusing a suite temp directory owned by another user');
      }
      dirFd = openSync(entryName, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0));
      const fdStat = fstatSync(dirFd);
      const pathStat = lstatSync(entryName);
      if (!fdStat.isDirectory() || fdStat.dev !== identity.dev || fdStat.ino !== identity.ino
        || !pathStat.isDirectory() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
        || pathStat.dev !== identity.dev || pathStat.ino !== identity.ino) {
        throw new Error('refusing a replaced suite temp directory');
      }
      if (typeof process.getuid === 'function'
        && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) {
        throw new Error('refusing a suite temp directory owned by another user');
      }
      assertOpenParentIdentitySync(parentFd, parentIdentity);
      assertCwdIdentitySync(parentIdentity);
      const finalStat = lstatSync(entryName);
      if (!finalStat.isDirectory() || finalStat.isSymbolicLink() || finalStat.isJunction?.()
        || finalStat.dev !== identity.dev || finalStat.ino !== identity.ino
        || (typeof process.getuid === 'function' && finalStat.uid !== process.getuid())) {
        throw new Error('refusing a replaced suite temp directory');
      }
      if (removeMarker) {
        // The owner token is verified while removing the marker by its relative
        // name inside the chdir'd verified root; never through the absolute root path.
        assertCwdIdentitySync(parentIdentity);
        const rootBeforeMarker = lstatSync(entryName);
        if (!rootBeforeMarker.isDirectory() || rootBeforeMarker.isSymbolicLink()
          || rootBeforeMarker.isJunction?.() || rootBeforeMarker.dev !== identity.dev
          || rootBeforeMarker.ino !== identity.ino) {
          throw new Error('refusing a replaced suite temp directory');
        }
        withVerifiedDirectoryCwdSync(entryName, identity, () => {
          removeVerifiedOwnerMarkerInVerifiedRootSync(identity);
        });
        assertCwdIdentitySync(parentIdentity);
      } else {
        assertRootOwnedAtMutationSync();
      }
      assertOpenParentIdentitySync(parentFd, parentIdentity);
      assertCwdIdentitySync(parentIdentity);
      // Fresh relative target and handle checks in the verified parent cwd
      // immediately before rmdir, after any marker removal changed the root.
      const finalTargetStat = lstatSync(entryName);
      const finalFdStat = fstatSync(dirFd);
      if (!finalTargetStat.isDirectory() || finalTargetStat.isSymbolicLink()
        || finalTargetStat.isJunction?.()
        || finalTargetStat.dev !== identity.dev || finalTargetStat.ino !== identity.ino
        || typeof process.getuid === 'function' && finalTargetStat.uid !== process.getuid()
        || !finalFdStat.isDirectory()
        || finalFdStat.dev !== identity.dev || finalFdStat.ino !== identity.ino
        || typeof process.getuid === 'function' && finalFdStat.uid !== process.getuid()) {
        throw new Error('refusing a replaced suite temp directory');
      }
      rmdirSync(entryName);
    });
  } finally {
    if (dirFd !== undefined) closeSync(dirFd);
    closeSync(parentFd);
  }
}

function removeDirectoryContentsSync(dirPath, identity, preserveEntry = '') {
  assertDirectoryIdentitySync(dirPath, identity);
  for (const name of readdirSync(dirPath)) {
    const entryPath = path.join(dirPath, name);
    if (preserveEntry && entryPath === preserveEntry) continue;
    const stat = lstatSync(entryPath);
    assertEntryIsSafeSync(entryPath, stat);
    if (stat.isDirectory()) {
      const childIdentity = { dev: stat.dev, ino: stat.ino };
      removeDirectoryContentsSync(entryPath, childIdentity, preserveEntry);
      rmdirVerifiedDirectorySync(dirPath, identity, entryPath, childIdentity);
    } else if (stat.isFile()) {
      if (stat.nlink !== 1) {
        throw new Error('refusing to unlink a hard-linked suite temp file');
      }
      unlinkVerifiedFileSync(dirPath, identity, entryPath);
    } else {
      throw new Error('refusing to remove a non-regular suite temp entry');
    }
  }
}

/**
 * Removes this run's verified root (when `allowRoot` is true) or one direct
 * child directory after re-checking containment under the OS temp folder, the
 * run root identity, the owner marker token, and every entry at deletion time.
 */
export function removeVerifiedSuiteTempTreeSync(target, { allowRoot = false } = {}) {
  const root = assertRootOwnedAtMutationSync();
  const resolved = assertNoLinksInsideTemp(target, true);
  const relative = path.relative(root, resolved);
  const isRoot = relative === '';
  if (isRoot) {
    if (!allowRoot) {
      throw new Error('refusing to remove a suite temp directory not created by this process');
    }
  } else if (relative.startsWith('..') || path.isAbsolute(relative)
    || path.dirname(resolved) !== root || resolved === path.join(root, OWNER_MARKER_NAME)) {
    throw new Error('refusing to remove a suite temp directory not created by this process');
  }
  assertRootOwnedAtMutationSync();
  const stat = lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.isJunction?.()
    || realpathSync(resolved) !== resolved) {
    throw new Error('refusing a replaced suite temp directory');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('refusing a suite temp directory owned by another user');
  }
  const identity = { dev: stat.dev, ino: stat.ino };
  if (isRoot) {
    if (!rootIdentity || stat.dev !== rootIdentity.dev || stat.ino !== rootIdentity.ino) {
      throw new Error('refusing a replaced suite temp root');
    }
    removeDirectoryContentsSync(resolved, identity, path.join(resolved, OWNER_MARKER_NAME));
    assertRootOwnedAtMutationSync();
    const parentPath = path.dirname(resolved);
    const parentStat = lstatSync(parentPath);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || parentStat.isJunction?.()
      || realpathSync(parentPath) !== parentPath) {
      throw new Error('refusing a redirected suite temp parent');
    }
    rmdirVerifiedDirectorySync(parentPath, { dev: parentStat.dev, ino: parentStat.ino },
      resolved, identity, { removeMarker: true });
    return;
  }
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.isJunction?.()
    || !rootIdentity || rootStat.dev !== rootIdentity.dev || rootStat.ino !== rootIdentity.ino) {
    throw new Error('refusing a replaced suite temp root');
  }
  removeDirectoryContentsSync(resolved, identity);
  rmdirVerifiedDirectorySync(root, { dev: rootStat.dev, ino: rootStat.ino }, resolved, identity);
}

function removeOwnedDirSync(dir) {
  const root = assertRootOwnedAtMutationSync();
  const resolved = assertNoLinksInsideTemp(dir, true);
  const relative = path.relative(root, resolved);
  const identity = owned.get(resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !identity) {
    throw new Error('refusing to remove a suite temp directory not created by this process');
  }
  const canonical = realpathSync(resolved);
  if (canonical !== resolved) {
    throw new Error('refusing a non-owned suite temp directory');
  }
  assertDirectoryIdentitySync(canonical, identity);
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.isJunction?.()
    || !rootIdentity || rootStat.dev !== rootIdentity.dev || rootStat.ino !== rootIdentity.ino) {
    throw new Error('refusing a replaced suite temp root');
  }
  removeDirectoryContentsSync(canonical, identity);
  assertRootOwnedAtMutationSync();
  rmdirVerifiedDirectorySync(root, { dev: rootStat.dev, ino: rootStat.ino }, canonical, identity);
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const dir of registered) {
      try {
        removeOwnedDirSync(dir);
      } catch {
        // A refused or failed cleanup is never redirected elsewhere.
      }
    }
    // Direct (non-wrapper) runs created the root themselves, so clean up the
    // marker and then remove the root only when empty and still matching our
    // created identity.
    if (rootOwnedByThisProcess) {
      try {
        const root = assertNoLinksInsideTemp(cachedRoot, true);
        const stat = lstatSync(root);
        if (root === expectedRoot && rootIdentity && stat.isDirectory()
          && !stat.isSymbolicLink() && !stat.isJunction?.()
          && stat.dev === rootIdentity.dev && stat.ino === rootIdentity.ino) {
          const identity = { dev: stat.dev, ino: stat.ino };
          const parentPath = path.dirname(root);
          const parentStat = lstatSync(parentPath);
          if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || parentStat.isJunction?.()
            || realpathSync(parentPath) !== parentPath) {
            throw new Error('refusing a redirected suite temp parent');
          }
          rmdirVerifiedDirectorySync(parentPath, { dev: parentStat.dev, ino: parentStat.ino },
            root, identity, { removeMarker: true });
        }
      } catch {
        // Nonempty or redirected roots are retained.
      }
    }
  });
}

/** Registers a directory only after this helper created it. */
export function registerSuiteTempDir(dir) {
  const root = getSuiteTempRoot();
  const resolved = assertNoLinksInsideTemp(dir, true);
  const relative = path.relative(root, resolved);
  const identity = owned.get(resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !identity) {
    throw new Error('refusing to register a suite temp directory not created by this process');
  }
  const stat = lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()
    || stat.dev !== identity.dev || stat.ino !== identity.ino) {
    throw new Error('refusing to register a replaced suite temp directory');
  }
  registered.add(resolved);
  installExitHook();
  // A journal write failure must fail the suite, not silently lose the path.
  appendJournalEntry(resolved);
  return resolved;
}

function validatePrefix(prefix) {
  if (!prefix || prefix.includes('..') || /[\\/]/.test(prefix)) {
    throw new Error('refusing an invalid suite temp directory prefix');
  }
}

export async function createSuiteTempDir(prefix) {
  validatePrefix(prefix);
  const root = getSuiteTempRoot();
  const created = await mkdtemp(path.join(root, prefix));
  const resolved = assertNoLinksInsideTemp(created, true);
  const stat = lstatSync(resolved);
  owned.set(resolved, { dev: stat.dev, ino: stat.ino });
  return registerSuiteTempDir(resolved);
}

/** Removes one owned directory; keeps it registered until removal works. */
export async function cleanupSuiteTempDir(dir) {
  const root = assertRootOwnedAtMutationSync();
  const resolved = assertNoLinksInsideTemp(dir, false);
  const relative = path.relative(root, resolved);
  const identity = owned.get(resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !identity) {
    throw new Error('refusing to remove a suite temp directory not created by this process');
  }
  let exists = true;
  let canonical = resolved;
  try {
    const stat = lstatSync(resolved);
    canonical = realpathSync(resolved);
    if (canonical !== resolved || !stat.isDirectory() || stat.isSymbolicLink() || stat.isJunction?.()
      || stat.dev !== identity.dev || stat.ino !== identity.ino) {
      throw new Error('refusing a non-owned suite temp directory');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('refusing a suite temp directory owned by another user');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    exists = false;
  }
  if (exists) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const rootStat = lstatSync(root);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.isJunction?.()
          || !rootIdentity || rootStat.dev !== rootIdentity.dev || rootStat.ino !== rootIdentity.ino) {
          throw new Error('refusing a replaced suite temp root');
        }
        removeDirectoryContentsSync(canonical, identity);
        assertRootOwnedAtMutationSync();
        rmdirVerifiedDirectorySync(root, { dev: rootStat.dev, ino: rootStat.ino }, canonical, identity);
        break;
      } catch (error) {
        if (!REMOVAL_RETRY_CODES.has(error?.code) || attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  registered.delete(resolved);
  owned.delete(resolved);
}

/** Removes every registered owned directory, keeping failed entries for retry. */
export async function cleanupSuiteTempDirs() {
  const failures = [];
  for (const dir of [...registered]) {
    try {
      await cleanupSuiteTempDir(dir);
    } catch (error) {
      failures.push(`suite temporary directory removal failed: ${diagnosticErrorCode(error)}`);
    }
  }
  if (failures.length > 0) throw new Error(`suite temporary directory cleanup failed: ${failures.join('; ')}`);
}

/** Lists directories directly inside this run's root (diagnostics only). */
export async function listSuiteTempDirEntries() {
  const root = getSuiteTempRoot();
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(root, entry.name))
    .sort();
}

// ---------------------------------------------------------------------------
// Stale marked root reaper (Windows wrapper pass only)
// ---------------------------------------------------------------------------

const STALE_ROOT_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_SUFFIX = '.old';

function warnRetainedRoot(relativeEntry, error, runId) {
  const entry = String(relativeEntry).replace(/[\r\n]/g, '?');
  const safeRunId = String(runId).replace(/[\r\n]/g, '?');
  const line = `suite temporary directory retained: ${diagnosticErrorCode(error)} run ${safeRunId} entry ${entry}\n`;
  try { process.stderr.write(line); } catch { /* best effort warning */ }
}

function canonicalTempChild(entryPath) {
  try {
    if (path.dirname(entryPath) !== tempRoot) return null;
    const stat = lstatSync(entryPath);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.isJunction?.()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    if (realpathSync(entryPath) !== entryPath) return null;
    return stat;
  } catch {
    return null;
  }
}

function readMatchingSuiteOwnerMarker(rootPath, runId) {
  const markerPath = path.join(rootPath, OWNER_MARKER_NAME);
  try {
    const initial = lstatSync(markerPath);
    if (!initial.isFile() || initial.isSymbolicLink() || initial.isJunction?.()
      || initial.nlink !== 1 || realpathSync(markerPath) !== markerPath) return null;
    if (typeof process.getuid === 'function' && initial.uid !== process.getuid()) return null;
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(markerPath, flags);
    try {
      const fdStat = fstatSync(fd);
      const pathStat = lstatSync(markerPath);
      if (!fdStat.isFile() || fdStat.nlink !== 1
        || !pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
        || pathStat.nlink !== 1 || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino
        || pathStat.dev !== initial.dev || pathStat.ino !== initial.ino) return null;
      if (typeof process.getuid === 'function'
        && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) return null;
      const content = readFileSync(fd, 'utf8');
      if (content.length > 256) return null;
      const expectedPrefix = `${runId}\n`;
      const expectedSuffix = '\nwrapper\n';
      if (!content.startsWith(expectedPrefix) || !content.endsWith(expectedSuffix)) return null;
      const token = content.slice(expectedPrefix.length, content.length - expectedSuffix.length);
      if (!SAFE_OWNER_TOKEN.test(token)) return null;
      return { token, markerMtimeMs: pathStat.mtimeMs };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function withStaleRootContext(root, identity, runId, token, fn) {
  const previous = { cachedRoot, rootIdentity, activeRunId, activeOwnerToken, activeOwnerKind };
  cachedRoot = root;
  rootIdentity = { dev: identity.dev, ino: identity.ino };
  activeRunId = runId;
  activeOwnerToken = token;
  activeOwnerKind = 'wrapper';
  try {
    return fn();
  } finally {
    cachedRoot = previous.cachedRoot;
    rootIdentity = previous.rootIdentity;
    activeRunId = previous.activeRunId;
    activeOwnerToken = previous.activeOwnerToken;
    activeOwnerKind = previous.activeOwnerKind;
  }
}

function removeVerifiedStaleRoot(aliasPath, identity, runId, token) {
  withStaleRootContext(aliasPath, identity, runId, token, () => {
    removeVerifiedSuiteTempTreeSync(aliasPath, { allowRoot: true });
  });
}

function resumeOldAlias(aliasName, runId) {
  const aliasPath = path.join(tempRoot, aliasName);
  const stat = canonicalTempChild(aliasPath);
  if (!stat) return;
  const marker = readMatchingSuiteOwnerMarker(aliasPath, runId);
  if (marker) {
    try {
      removeVerifiedStaleRoot(aliasPath, { dev: stat.dev, ino: stat.ino }, runId, marker.token);
    } catch (error) {
      warnRetainedRoot(aliasName, error, runId);
    }
    return;
  }
  // The marker is removed last before the empty root rmdir. If interruption
  // left an empty unmarked alias, finish with an empty-only rmdir on that
  // exact alias; keep every nonempty unmarked alias.
  let entries;
  try {
    entries = readdirSync(aliasPath);
  } catch {
    return;
  }
  if (entries.length > 0) return;
  try {
    const recheck = canonicalTempChild(aliasPath);
    if (!recheck || recheck.dev !== stat.dev || recheck.ino !== stat.ino) return;
    rmdirSync(aliasPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') warnRetainedRoot(aliasName, error, runId);
  }
}

function reapCandidateBaseRoot(baseName, runId) {
  const rootPath = path.join(tempRoot, baseName);
  const stat = canonicalTempChild(rootPath);
  if (!stat) return;
  const marker = readMatchingSuiteOwnerMarker(rootPath, runId);
  if (!marker) return;
  const cutoff = Date.now() - STALE_ROOT_AGE_MS;
  if (stat.mtimeMs >= cutoff && marker.markerMtimeMs >= cutoff) return;
  const identity = { dev: stat.dev, ino: stat.ino };
  const aliasName = `${baseName}${STALE_SUFFIX}`;
  const aliasPath = path.join(tempRoot, aliasName);
  try {
    // The rename refuses an occupied alias, a live wrapper's open marker or an
    // open file in the tree; the holder keeps running and the root is left.
    renameSync(rootPath, aliasPath);
  } catch (error) {
    warnRetainedRoot(baseName, error, runId);
    return;
  }
  try {
    const aliasStat = canonicalTempChild(aliasPath);
    if (!aliasStat || aliasStat.dev !== identity.dev || aliasStat.ino !== identity.ino) {
      throw new Error('refusing a replaced suite temp directory');
    }
    const aliasMarker = readMatchingSuiteOwnerMarker(aliasPath, runId);
    if (!aliasMarker || aliasMarker.token !== marker.token) {
      throw new Error('refusing an unverified suite temp root');
    }
    removeVerifiedStaleRoot(aliasPath, identity, runId, marker.token);
  } catch (error) {
    warnRetainedRoot(aliasName, error, runId);
  }
}

/**
 * One best-effort Windows pass over direct children of the OS temp folder.
 * It removes only old, marked, canonical wrapper roots after a guarded rename
 * to `.old`, resumes interrupted `.old` deletions and leaves unmarked roots,
 * links, junctions and POSIX directories alone. It never throws.
 */
export function reapOldSuiteRoots() {
  if (process.platform !== 'win32') return;
  let names;
  try {
    names = readdirSync(tempRoot);
  } catch {
    return;
  }
  const oldAliases = [];
  const baseRoots = [];
  for (const name of names) {
    let match = /^orca-suite-([A-Za-z0-9_-]{1,64})\.old$/.exec(name);
    if (match) {
      oldAliases.push({ name, runId: match[1] });
      continue;
    }
    match = /^orca-suite-([A-Za-z0-9_-]{1,64})$/.exec(name);
    if (match) baseRoots.push({ name, runId: match[1] });
  }
  oldAliases.sort((a, b) => a.name.localeCompare(b.name));
  baseRoots.sort((a, b) => a.name.localeCompare(b.name));
  for (const alias of oldAliases) {
    try { resumeOldAlias(alias.name, alias.runId); } catch { /* best effort */ }
  }
  for (const base of baseRoots) {
    try { reapCandidateBaseRoot(base.name, base.runId); } catch { /* best effort */ }
  }
}

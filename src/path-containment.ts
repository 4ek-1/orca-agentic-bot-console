// P3 security fix 2A/3A ? containment checks for files read inside DATA_DIR.
//
// Every file the Store or the read-only snapshot service opens is resolved
// through `realpath` (including the nearest existing ancestor when the target
// does not exist yet) and compared with the canonical DATA_DIR root. A symlink
// or NTFS junction anywhere along the path that points outside DATA_DIR is
// therefore rejected instead of being followed. P3 3A additionally rejects
// *intra-root* links and an aliased DATA_DIR root, and verifies the opened file
// handle itself (`fstat` + post-open `realpath`) so a path swapped between the
// check and the open cannot escape containment. Directory enumeration records
// the directory's `dev + ino` identity before `opendir` and re-verifies it after
// the open and after iteration, discarding every name when it changed. Node's
// `fs.promises.opendir` exposes no cross-platform directory descriptor, so the
// residual swap-back window is documented in `docs/handbook/known-issues.md`.

import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export class PathContainmentError extends Error {
  readonly code = 'PATH_ESCAPE';
  constructor(message = 'path escapes the data directory') {
    super(message);
    this.name = 'PathContainmentError';
  }
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInside(child: string, root: string): boolean {
  const normalizedChild = normalizeForCompare(child);
  const normalizedRoot = normalizeForCompare(root);
  if (normalizedChild === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : normalizedRoot + path.sep;
  return normalizedChild.startsWith(prefix);
}

function isSamePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right);
}

function resolveRealPathClimbingSync(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(resolveRealPathClimbingSync(parent), path.basename(resolved));
  }
}

async function resolveRealPathClimbing(target: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    return await fsp.realpath(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(await resolveRealPathClimbing(parent), path.basename(resolved));
  }
}

/**
 * Canonical DATA_DIR root. An aliased root (a symlink/junction whose spelling
 * differs from its final path) is rejected instead of silently trusted.
 */
function canonicalRootStrictSync(root: string): string {
  const resolved = path.resolve(root);
  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
  if (!isSamePath(real, resolved)) throw new PathContainmentError('aliased data root');
  return real;
}

async function canonicalRootStrict(root: string): Promise<string> {
  const resolved = path.resolve(root);
  let real: string;
  try {
    real = await fsp.realpath(resolved);
  } catch {
    return resolved;
  }
  if (!isSamePath(real, resolved)) throw new PathContainmentError('aliased data root');
  return real;
}

/** True when any existing component from `root` down to `target` is a link. */
function hasLinkComponentSync(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  let current = path.resolve(root);
  for (const part of relative.split(path.sep)) {
    if (!part || part === '.') continue;
    current = path.join(current, part);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
    if (stats.isSymbolicLink()) return true;
  }
  return false;
}

async function hasLinkComponent(root: string, target: string): Promise<boolean> {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  let current = path.resolve(root);
  for (const part of relative.split(path.sep)) {
    if (!part || part === '.') continue;
    current = path.join(current, part);
    let stats: fs.Stats;
    try {
      stats = await fsp.lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
    if (stats.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Strong node identity: `dev + ino` only, shared by files and directories.
 * Size and creation time are not a unique identity and an attacker can
 * reproduce them, so a filesystem that reports inode 0 (or no device/inode)
 * makes verification fail closed instead of falling back to a weaker match.
 */
function sameNodeIdentity(left: fs.Stats, right: fs.Stats): boolean {
  const leftDev = Number(left.dev);
  const leftIno = Number(left.ino);
  const rightDev = Number(right.dev);
  const rightIno = Number(right.ino);
  if (!Number.isFinite(leftDev) || !Number.isFinite(leftIno)) return false;
  if (!Number.isFinite(rightDev) || !Number.isFinite(rightIno)) return false;
  if (leftIno === 0 || rightIno === 0) return false;
  return leftDev === rightDev && leftIno === rightIno;
}

/** Canonical DATA_DIR root; falls back to the resolved spelling when it is missing. */
export function canonicalRoot(root: string): string {
  try {
    return fs.realpathSync(path.resolve(root));
  } catch {
    return path.resolve(root);
  }
}

export async function canonicalRootAsync(root: string): Promise<string> {
  try {
    return await fsp.realpath(path.resolve(root));
  } catch {
    return path.resolve(root);
  }
}

/**
 * True only when `target` is lexically inside `root`, no path component below
 * `root` is a link, and the canonical target still stays inside the canonical
 * root.
 */
export function isContainedPathSync(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(resolvedTarget, resolvedRoot)) return false;
  let canonicalRootValue: string;
  try {
    canonicalRootValue = canonicalRootStrictSync(resolvedRoot);
    if (hasLinkComponentSync(resolvedRoot, resolvedTarget)) return false;
  } catch {
    return false;
  }
  let canonical: string;
  try {
    canonical = resolveRealPathClimbingSync(resolvedTarget);
  } catch {
    return false;
  }
  return isPathInside(canonical, canonicalRootValue);
}

export async function isContainedPath(root: string, target: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(resolvedTarget, resolvedRoot)) return false;
  let canonicalRootValue: string;
  try {
    canonicalRootValue = await canonicalRootStrict(resolvedRoot);
    if (await hasLinkComponent(resolvedRoot, resolvedTarget)) return false;
  } catch {
    return false;
  }
  let canonical: string;
  try {
    canonical = await resolveRealPathClimbing(resolvedTarget);
  } catch {
    return false;
  }
  return isPathInside(canonical, canonicalRootValue);
}

export function assertContainedPathSync(root: string, target: string): string {
  const resolvedTarget = path.resolve(target);
  if (!isContainedPathSync(root, resolvedTarget)) throw new PathContainmentError();
  return resolvedTarget;
}

export async function assertContainedPath(root: string, target: string): Promise<string> {
  const resolvedTarget = path.resolve(target);
  if (!(await isContainedPath(root, resolvedTarget))) throw new PathContainmentError();
  return resolvedTarget;
}

/**
 * Verifies that the directory currently reachable at `dir` is still the same
 * `dev + ino` node that was checked before the open, is still a real directory
 * (not a symlink/junction/reparse point) and still canonicalizes inside
 * `root`. Node's `fs.promises.opendir` does not expose the opened directory
 * descriptor, so this re-check is the strongest cross-platform evidence
 * available; any mismatch fails closed.
 */
async function directoryIdentityMatches(root: string, dir: string, expected: fs.Stats): Promise<boolean> {
  let canonicalRootValue: string;
  try {
    canonicalRootValue = await canonicalRootStrict(root);
  } catch {
    return false;
  }
  let current: fs.Stats;
  try {
    current = await fsp.lstat(dir);
  } catch {
    return false;
  }
  if (current.isSymbolicLink() || !current.isDirectory()) return false;
  if (!sameNodeIdentity(current, expected)) return false;
  const canonical = await fsp.realpath(dir).catch(() => '');
  if (!canonical || !isSamePath(canonical, dir)) return false;
  return isPathInside(canonical, canonicalRootValue);
}

/**
 * Lists a contained directory through `fs.promises.opendir`, never through a
 * pathname `readdir` snapshot. The directory's `dev + ino` identity and
 * canonical path are recorded before the open and re-verified immediately
 * after it and again after iteration; a directory swapped for a link/reparse
 * point or a different node yields no names at all. Every entry is rejected
 * when the iterator reports a link or when `lstat`/`realpath` shows a symlink,
 * junction or other reparse-point spelling. Files must still be opened with
 * `openContainedFile`/`readContainedFile`, which verify the opened handle.
 */
/**
 * Best-effort listing for ordinary readers: a vanished entry is skipped and a
 * directory-level failure yields an empty result. Import snapshots must use the
 * strict variant below, which fails closed.
 */
export async function listContainedDirectory(root: string, dir: string): Promise<string[]> {
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  if (!isPathInside(resolvedDir, resolvedRoot)) return [];
  if (!(await isContainedPath(resolvedRoot, resolvedDir))) return [];
  let expected: fs.Stats;
  try {
    expected = await fsp.lstat(resolvedDir);
  } catch {
    return [];
  }
  if (expected.isSymbolicLink() || !expected.isDirectory()) return [];
  let directory: fs.Dir;
  try {
    directory = await fsp.opendir(resolvedDir);
  } catch {
    return [];
  }
  const names: string[] = [];
  let identityHeld = false;
  try {
    identityHeld = await directoryIdentityMatches(resolvedRoot, resolvedDir, expected);
    if (identityHeld) {
      for await (const entry of directory) {
        if (entry.isSymbolicLink()) continue;
        const entryPath = path.join(resolvedDir, entry.name);
        let stats: fs.Stats;
        try {
          stats = await fsp.lstat(entryPath);
        } catch {
          continue;
        }
        if (stats.isSymbolicLink()) continue;
        if (!(await isContainedPath(resolvedRoot, entryPath))) continue;
        names.push(entry.name);
      }
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  if (!identityHeld) return [];
  if (!(await directoryIdentityMatches(resolvedRoot, resolvedDir, expected))) return [];
  return names;
}

/**
 * Strict variant used where an unreadable listing must fail closed instead of
 * looking like an empty directory (for example an import snapshot before any
 * file is written). Every containment, identity or iteration failure throws.
 */
export async function listContainedDirectoryStrict(root: string, dir: string): Promise<string[]> {
  const resolvedRoot = path.resolve(root);
  const resolvedDir = path.resolve(dir);
  if (!isPathInside(resolvedDir, resolvedRoot)) throw new PathContainmentError();
  if (!(await isContainedPath(resolvedRoot, resolvedDir))) throw new PathContainmentError();
  let expected: fs.Stats;
  try {
    expected = await fsp.lstat(resolvedDir);
  } catch {
    throw new PathContainmentError();
  }
  if (expected.isSymbolicLink() || !expected.isDirectory()) throw new PathContainmentError();
  let directory: fs.Dir;
  try {
    directory = await fsp.opendir(resolvedDir);
  } catch {
    throw new PathContainmentError();
  }
  const names: string[] = [];
  let identityHeld = false;
  try {
    // Post-open identity check: abort every entry when the opened path is no
    // longer the directory that passed the pre-open check.
    identityHeld = await directoryIdentityMatches(resolvedRoot, resolvedDir, expected);
    if (!identityHeld) throw new PathContainmentError();
    for await (const entry of directory) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(resolvedDir, entry.name);
      let stats: fs.Stats;
      try {
        stats = await fsp.lstat(entryPath);
      } catch {
        throw new PathContainmentError();
      }
      if (stats.isSymbolicLink()) continue;
      // A non-contained entry is a policy exclusion AND an unreadable entry is
      // an I/O failure; the strict import snapshot refuses both rather than
      // silently omitting a stored file from its before-image plan.
      if (!(await isContainedPath(resolvedRoot, entryPath))) throw new PathContainmentError();
      names.push(entry.name);
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  // A directory swapped during iteration (and swapped back before the check
  // above) is still detected here: the collected names are discarded.
  if (!(await directoryIdentityMatches(resolvedRoot, resolvedDir, expected))) {
    throw new PathContainmentError();
  }
  return names;
}

async function verifyOpenedHandle(
  root: string,
  target: string,
  handle: fsp.FileHandle,
  expectedCanonical: string,
): Promise<void> {
  const canonicalRootValue = await canonicalRootStrict(root);
  const handleStats = await handle.stat();
  if (!handleStats.isFile()) throw new PathContainmentError();
  // Compare the opened descriptor's identity (`dev + ino`) with the canonical
  // target. A handle that no longer matches cannot prove containment; the
  // comparison fails closed when the filesystem does not expose an inode.
  const pathStats = await fsp.stat(expectedCanonical);
  if (!sameNodeIdentity(handleStats, pathStats)) throw new PathContainmentError();
  // Re-resolve after the open. A path swapped in between the pre-check and the
  // open resolves somewhere else (or no longer exists) and is rejected.
  const canonicalAfter = await fsp.realpath(path.resolve(target)).catch(() => '');
  if (!canonicalAfter || !isSamePath(canonicalAfter, expectedCanonical)) throw new PathContainmentError();
  if (!isPathInside(canonicalAfter, canonicalRootValue)) throw new PathContainmentError();
}

/**
 * Opens a DATA_DIR file for reading and verifies the opened descriptor before
 * handing it to a caller. This removes the check-then-open window: the handle
 * is only returned when `fstat` and the post-open final path agree with the
 * contained canonical target.
 */
export async function openContainedFile(root: string, target: string): Promise<fsp.FileHandle> {
  const canonicalRootValue = await canonicalRootStrict(root);
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(resolvedTarget, path.resolve(root))) throw new PathContainmentError();
  if (await hasLinkComponent(path.resolve(root), resolvedTarget)) throw new PathContainmentError();
  const canonical = await resolveRealPathClimbing(resolvedTarget);
  if (!isPathInside(canonical, canonicalRootValue)) throw new PathContainmentError();
  const handle = await fsp.open(resolvedTarget, 'r');
  try {
    await verifyOpenedHandle(root, resolvedTarget, handle, canonical);
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

function verifyOpenedFdSync(root: string, target: string, fd: number, expectedCanonical: string): void {
  const canonicalRootValue = canonicalRootStrictSync(root);
  const handleStats = fs.fstatSync(fd);
  if (!handleStats.isFile()) throw new PathContainmentError();
  const pathStats = fs.statSync(expectedCanonical);
  if (!sameNodeIdentity(handleStats, pathStats)) throw new PathContainmentError();
  let canonicalAfter: string;
  try {
    canonicalAfter = fs.realpathSync(path.resolve(target));
  } catch {
    throw new PathContainmentError();
  }
  if (!isSamePath(canonicalAfter, expectedCanonical)) throw new PathContainmentError();
  if (!isPathInside(canonicalAfter, canonicalRootValue)) throw new PathContainmentError();
}

/** Synchronous variant of `openContainedFile`; the caller must close the fd. */
export function openContainedFileSync(root: string, target: string): number {
  const canonicalRootValue = canonicalRootStrictSync(root);
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(resolvedTarget, path.resolve(root))) throw new PathContainmentError();
  if (hasLinkComponentSync(path.resolve(root), resolvedTarget)) throw new PathContainmentError();
  const canonical = resolveRealPathClimbingSync(resolvedTarget);
  if (!isPathInside(canonical, canonicalRootValue)) throw new PathContainmentError();
  const fd = fs.openSync(resolvedTarget, 'r');
  try {
    verifyOpenedFdSync(root, resolvedTarget, fd, canonical);
    return fd;
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
    throw error;
  }
}

/** Reads a contained file as UTF-8 from a verified handle. */
export async function readContainedFile(root: string, target: string, encoding: BufferEncoding = 'utf8'): Promise<string> {
  const handle = await openContainedFile(root, target);
  try {
    return await handle.readFile({ encoding });
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Reads a contained file as raw bytes from a verified handle. Used where exact
 * bytes must be preserved (a corrupt file quarantined verbatim) so a text
 * round-trip cannot replace invalid UTF-8 with U+FFFD.
 */
export async function readContainedFileBuffer(root: string, target: string): Promise<Buffer> {
  const handle = await openContainedFile(root, target);
  try {
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Synchronous contained UTF-8 read (used where Store already reads sync). */
export function readContainedFileSync(root: string, target: string, encoding: BufferEncoding = 'utf8'): string {
  const fd = openContainedFileSync(root, target);
  try {
    return fs.readFileSync(fd, { encoding });
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
  }
}

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { mkdirSync, realpathSync, lstatSync, rmSync, appendFileSync, mkdtempSync, rmdirSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const SAFE_RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const tempRoot = realpathSync(os.tmpdir());
const inheritedRunId = process.env.OABC_SUITE_TEMP_RUN_ID;
if (inheritedRunId !== undefined && (!SAFE_RUN_ID.test(inheritedRunId) || inheritedRunId.includes('..'))) {
  throw new Error('refusing an invalid suite temp run id');
}
export const SUITE_TEMP_RUN_ID = inheritedRunId || randomBytes(8).toString('hex');
const expectedRoot = path.join(tempRoot, `orca-suite-${SUITE_TEMP_RUN_ID}`);
const inheritedRoot = process.env.OABC_SUITE_TEMP_ROOT;
if (inheritedRoot !== undefined && (!inheritedRoot || path.resolve(inheritedRoot) !== path.resolve(expectedRoot))) {
  throw new Error('refusing a suite temp root that does not match this run id');
}
const directRun = inheritedRoot === undefined;
let rootOwnedByThisProcess = false;
let rootIdentity: { dev: number; ino: number } | undefined;
let cachedRoot = '';
const owned = new Map<string, { dev: number; ino: number }>();
const registered = new Set<string>();
let exitHookInstalled = false;

const DIAGNOSTIC_ERROR_CODES = new Set([
  'ENOENT', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EIO',
]);

export function diagnosticErrorCode(error: unknown): string {
  const code = error && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined;
  return typeof code === 'string' && DIAGNOSTIC_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}

function assertNoLinksInsideTemp(candidate: string, mustExist: boolean): string {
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
      if (stat.isSymbolicLink() || (stat as typeof stat & { isJunction?: () => boolean }).isJunction?.()) {
        throw new Error('refusing a suite temp path that crosses a link');
      }
      if (realpathSync(probe) !== probe) throw new Error('refusing a redirected suite temp path');
    } catch (error) {
      if (mustExist || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      break;
    }
  }
  return absolute;
}

export function getSuiteTempRoot(): string {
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
  } else {
    assertNoLinksInsideTemp(expectedRoot, true);
    const stat = lstatSync(expectedRoot);
    if (!stat.isDirectory()) throw new Error('refusing a non-directory suite temp root');
  }
  cachedRoot = assertNoLinksInsideTemp(expectedRoot, true);
  process.env.OABC_SUITE_TEMP_ROOT ??= cachedRoot;
  process.env.OABC_SUITE_TEMP_RUN_ID ??= SUITE_TEMP_RUN_ID;
  validateJournal();
  installExitHook();
  return cachedRoot;
}

function validateJournal(): string | undefined {
  const journal = process.env.OABC_SUITE_TEMP_JOURNAL;
  if (journal === undefined) return undefined;
  if (!journal) throw new Error('refusing an empty suite temp journal path');
  const root = cachedRoot || expectedRoot;
  const absolute = path.resolve(journal);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('refusing a suite temp journal outside this run root');
  }
  // Its parent must already be the verified run root; the journal itself may
  // not exist yet, but an existing link or non-file is never trusted.
  if (path.dirname(absolute) !== root) throw new Error('refusing a redirected suite temp journal');
  try {
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(absolute) !== absolute) {
      throw new Error('refusing a redirected suite temp journal');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return absolute;
}

function verifyOwnedPath(dir: string, allowMissing: boolean): { resolved: string; exists: boolean } {
  const root = getSuiteTempRoot();
  const resolved = assertNoLinksInsideTemp(dir, !allowMissing);
  const relative = path.relative(root, resolved);
  const identity = owned.get(resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !identity) {
    throw new Error('refusing to remove a suite temp directory not created by this process');
  }
  try {
    const stat = lstatSync(resolved);
    if (!stat.isDirectory() || stat.isSymbolicLink()
      || stat.dev !== identity.dev || stat.ino !== identity.ino) {
      throw new Error('refusing a non-owned suite temp directory');
    }
    return { resolved, exists: true };
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { resolved, exists: false };
    }
    throw error;
  }
}

function assertOwned(dir: string): string {
  return verifyOwnedPath(dir, false).resolved;
}

function warnRetained(relativeEntry: string, error: unknown): void {
  const entry = relativeEntry.replace(/[\r\n]/g, '?');
  const line = `suite temporary directory retained: ${diagnosticErrorCode(error)} run ${SUITE_TEMP_RUN_ID} entry ${entry}\n`;
  try { writeSync(2, line); } catch { /* best effort warning */ }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const dir of [...registered]) {
      let entry = path.basename(dir);
      try {
        const root = getSuiteTempRoot();
        const safe = assertOwned(dir);
        entry = path.relative(root, safe) || path.basename(safe);
        rmSync(safe, { recursive: true, force: true });
      } catch (error) {
        // A refused or failed cleanup is never redirected elsewhere.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnRetained(entry, error);
      }
    }
    if (rootOwnedByThisProcess) {
      try {
        const root = assertNoLinksInsideTemp(cachedRoot, true);
        const stat = lstatSync(root);
        if (root === expectedRoot && rootIdentity
          && stat.dev === rootIdentity.dev && stat.ino === rootIdentity.ino) {
          rmdirSync(root); // Empty-only: never recursively remove root contents.
        }
      } catch (error) {
        // Nonempty or redirected roots are retained.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnRetained('.', error);
      }
    }
  });
}

/** Registers a directory only after this helper created it. */
export function registerSuiteTempDir(dir: string): string {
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
  const journal = validateJournal();
  if (journal) appendFileSync(journal, `${resolved}\n`);
  return resolved;
}

function validatePrefix(prefix: string): void {
  if (!prefix || prefix.includes('..') || /[\\/]/.test(prefix)) {
    throw new Error('refusing an invalid suite temp directory prefix');
  }
}

export async function createSuiteTempDir(prefix: string): Promise<string> {
  validatePrefix(prefix);
  const root = getSuiteTempRoot();
  const created = await mkdtemp(path.join(root, prefix));
  const resolved = assertNoLinksInsideTemp(created, true);
  const stat = lstatSync(resolved);
  owned.set(resolved, { dev: stat.dev, ino: stat.ino });
  return registerSuiteTempDir(resolved);
}

export function createSuiteTempDirSync(prefix: string): string {
  validatePrefix(prefix);
  const root = getSuiteTempRoot();
  const created = mkdtempSync(path.join(root, prefix));
  const resolved = assertNoLinksInsideTemp(created, true);
  const stat = lstatSync(resolved);
  owned.set(resolved, { dev: stat.dev, ino: stat.ino });
  return registerSuiteTempDir(resolved);
}

export async function cleanupSuiteTempDir(dir: string): Promise<void> {
  let entry = path.basename(path.resolve(dir));
  let resolved = path.resolve(dir);
  try {
    const root = getSuiteTempRoot();
    const checked = verifyOwnedPath(dir, true);
    resolved = checked.resolved;
    entry = path.relative(root, resolved) || path.basename(resolved);
    if (checked.exists) {
      // One removal attempt per cleanup path; no retry timers or delays.
      try {
        await rm(resolved, { recursive: true, force: true });
      } catch (error) {
        warnRetained(entry, error);
        return;
      }
    }
    registered.delete(resolved);
    owned.delete(resolved);
  } catch (error) {
    warnRetained(entry, error);
  }
}

export async function cleanupSuiteTempDirs(): Promise<void> {
  for (const dir of [...registered]) {
    await cleanupSuiteTempDir(dir);
  }
}

export async function listSuiteTempDirEntries(): Promise<string[]> {
  const root = getSuiteTempRoot();
  return (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => path.join(root, entry.name))
    .sort();
}

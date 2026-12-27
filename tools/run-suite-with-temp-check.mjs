import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Runs one suite script inside a single per-run root and then deletes only that
 * root. Every suite temp directory is created under `%TEMP%/orca-suite-<runId>`
 * and the journal/scan are diagnostics only, never deletion targets.
 *
 * The wrapper does not try to prove that every descendant stopped. A process
 * that outlives the suite can only touch this run's own root, so the safe unit
 * is the root: scan it for leaks (warning only), recheck its identity, delete
 * it once, and warn without changing the suite result if it survives. Nothing
 * else is ever deleted or killed here; stale marked roots are handled by the
 * separate best-effort Windows pass in tools/suite-temp-dirs.mjs.
 */
const script = process.argv[2];
if (!script) {
  console.error('usage: node tools/run-suite-with-temp-check.mjs <npm-script>');
  process.exit(2);
}

const runId = randomBytes(8).toString('hex');
const ownerToken = randomBytes(24).toString('hex');
const tempRoot = realpathSync(os.tmpdir());
const runRoot = path.join(tempRoot, `orca-suite-${runId}`);
// Fixture bots live below this root, and Windows paths stop at 259 characters. A long TEMP
// makes the write tests answer `kept-too-long` although nothing is wrong with the app.
const LONGEST_TEMP = 64;
if (process.platform === 'win32' && tempRoot.length > LONGEST_TEMP) {
  console.error(`TEMP is ${tempRoot.length} characters long, tests need ${LONGEST_TEMP} or fewer. Set TEMP and TMP to %LOCALAPPDATA%\\Temp for this run.`);
  process.exit(2);
}
const journal = path.join(runRoot, 'journal.txt');
const botsGuardLog = path.join(runRoot, 'bots-guard.log');
const ownerMarker = path.join(runRoot, '.orca-suite-owner');
// Resolve this before any test can replace HOME/USERPROFILE. The preload also
// publishes it to child processes that inherit NODE_OPTIONS.
const realBotsRoot = path.join(process.env.OABC_REAL_USERPROFILE || os.homedir(), '.orca', 'bots');
const botsGuard = fileURLToPath(new URL('./bots-path-guard.cjs', import.meta.url));
const testHome = path.join(runRoot, 'home');
const DIAGNOSTIC_ERROR_CODES = new Set([
  'ENOENT', 'EPERM', 'EBUSY', 'ETIMEDOUT', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EIO',
]);
function diagnosticErrorCode(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  return typeof code === 'string' && DIAGNOSTIC_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}
function warnRetainedRoot(relativeEntry, error) {
  const entry = String(relativeEntry).replace(/[\r\n]/g, '?');
  console.error(`suite temporary directory retained: ${diagnosticErrorCode(error)} run ${runId} entry ${entry}`);
}
const ownedDirectoryIds = new Map();
await mkdir(runRoot, { recursive: false });
rememberOwnedDirectory(runRoot);
assertOwnedDirectory(runRoot, tempRoot, `orca-suite-${runId}`);
await mkdir(testHome, { recursive: false });
rememberOwnedDirectory(testHome);
assertOwnedDirectory(testHome, runRoot, 'home');
await writeFile(journal, '');
const ownerMarkerFd = openSync(ownerMarker,
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
writeSync(ownerMarkerFd, `${runId}\n${ownerToken}\nwrapper\n`);
// The wrapper provenance line marks this as a wrapper-owned root for stale
// cleanup; standalone MJS roots carry only run id and token and are left alone.
// The marker handle stays open until the wrapper's end cleanup; an open
// marker blocks another wrapper's stale-root rename while this run is alive.
// The shared helper validates this run's root and owner token from these
// values; it never deletes an unverified path.
process.env.OABC_SUITE_TEMP_WRAPPER = '1';
process.env.OABC_SUITE_TEMP_ROOT = runRoot;
process.env.OABC_SUITE_TEMP_RUN_ID = runId;
process.env.OABC_SUITE_TEMP_OWNER_TOKEN = ownerToken;
process.env.OABC_SUITE_TEMP_JOURNAL = journal;
const { removeVerifiedSuiteTempTreeSync } = await import('./suite-temp-dirs.mjs');
console.log(`ORCA_SUITE_ROOT_OWNER ${runId} ${runRoot}`);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// NODE_OPTIONS parses its own quoting, and Windows backslashes are consumed
// there. Forward slashes keep the exact path on every Node version.
const botsGuardOption = botsGuard.replace(/\\/g, '/');
const nodeOptions = [process.env.NODE_OPTIONS, `--require "${botsGuardOption}"`].filter(Boolean).join(' ');
const child = spawn(npm, ['run', script], {
  stdio: 'inherit',
  windowsHide: true,
  shell: process.platform === 'win32',
  detached: process.platform !== 'win32',
  env: {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    // The guard preload redirects os.homedir() to this synthetic home inside
    // the run root, so default source paths resolve there. The environment
    // itself stays real: Chrome refuses remote debugging when USERPROFILE is
    // overridden, and the browser fixtures inherit it.
    OABC_SYNTH_HOME: testHome,
    OABC_REAL_BOTS_ROOT: realBotsRoot,
    OABC_BOTS_GUARD_LOG: botsGuardLog,
    OABC_SUITE_TEMP_ROOT: runRoot,
    OABC_SUITE_TEMP_JOURNAL: journal,
    OABC_SUITE_TEMP_RUN_ID: runId,
    OABC_SUITE_TEMP_OWNER_TOKEN: ownerToken,
  },
});
startOldRootReaper();

function startOldRootReaper() {
  if (process.platform !== 'win32') return;
  try {
    const moduleUrl = new URL('./suite-temp-dirs.mjs', import.meta.url).href;
    const script = [
      "process.stderr.on('error', () => {});",
      `import(${JSON.stringify(moduleUrl)}).then((module) => { try { module.reapOldSuiteRoots(); } catch {} }, () => {});`,
    ].join('\n');
    const env = { ...process.env };
    delete env.OABC_SUITE_TEMP_ROOT;
    delete env.OABC_SUITE_TEMP_RUN_ID;
    delete env.OABC_SUITE_TEMP_OWNER_TOKEN;
    delete env.OABC_SUITE_TEMP_JOURNAL;
    delete env.OABC_SUITE_TEMP_WRAPPER;
    const reaper = spawn(process.execPath, ['--input-type=module', '--eval', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env,
    });
    reaper.on('error', () => {});
    const warningChannel = reaper.stderr;
    if (warningChannel) {
      warningChannel.setEncoding('utf8');
      warningChannel.on('data', (chunk) => {
        try { process.stderr.write(chunk); } catch { /* parent already exiting */ }
      });
      warningChannel.on('error', () => {});
      warningChannel.unref?.();
    }
    reaper.unref();
  } catch {
    // Stale-root cleanup is best effort and never blocks or fails a run.
  }
}

function assertOwnedDirectory(target, parent, basename) {
  const absolute = path.resolve(target);
  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || realpathSync(parent) !== parent) {
    throw new Error('refusing a redirected suite temp parent');
  }
  if (path.dirname(absolute) !== parent || path.basename(absolute) !== basename) {
    throw new Error('refusing a suite temp directory outside its expected parent');
  }
  const stat = lstatSync(absolute);
  const identity = ownedDirectoryIds.get(absolute);
  if (!identity || !stat.isDirectory() || stat.isSymbolicLink()
    || stat.dev !== identity.dev || stat.ino !== identity.ino
    || realpathSync(absolute) !== absolute) {
    throw new Error('refusing a redirected suite temp directory');
  }
  return absolute;
}

function rememberOwnedDirectory(target) {
  const absolute = path.resolve(target);
  const stat = lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(absolute) !== absolute) {
    throw new Error('refusing a redirected suite temp directory');
  }
  ownedDirectoryIds.set(absolute, { dev: stat.dev, ino: stat.ino });
}

function assertRunFile(target, basename) {
  const absolute = path.resolve(target);
  assertOwnedDirectory(runRoot, tempRoot, `orca-suite-${runId}`);
  const stat = lstatSync(absolute);
  if (path.dirname(absolute) !== runRoot || path.basename(absolute) !== basename
    || !stat.isFile() || stat.isSymbolicLink() || stat.isJunction?.()
    || stat.nlink !== 1 || realpathSync(absolute) !== absolute) {
    throw new Error('refusing a redirected suite temp file');
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error('refusing a suite temp file owned by another user');
  }
  return absolute;
}

function readRunFile(target, basename) {
  const absolute = assertRunFile(target, basename);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(absolute, flags);
  try {
    const fdStat = fstatSync(fd);
    const pathStat = lstatSync(absolute);
    if (!fdStat.isFile() || fdStat.nlink !== 1
      || !pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.isJunction?.()
      || pathStat.nlink !== 1 || pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino
      || realpathSync(absolute) !== absolute) {
      throw new Error('refusing a redirected suite temp file');
    }
    if (typeof process.getuid === 'function'
      && (fdStat.uid !== process.getuid() || pathStat.uid !== process.getuid())) {
      throw new Error('refusing a suite temp file owned by another user');
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function killLauncherTree() {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 15_000,
      killSignal: 'SIGKILL',
    });
    return result.status === 0 && !result.error;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
  return true;
}

const childTimeoutMs = Number(process.env.OABC_SUITE_TEMP_TIMEOUT_MS || 15 * 60_000);
let timedOut = false;
let launcherStuck = false;
let forcedResolve;
const forcedExit = new Promise((resolve) => { forcedResolve = resolve; });
const timeout = setTimeout(() => {
  timedOut = true;
  killLauncherTree();
  // One fallback signal only while the launcher is still alive, then a fixed
  // bound: never wait forever and never signal after the exit event.
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* already gone */ }
    }
  }, 1_000).unref?.();
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      launcherStuck = true;
      forcedResolve({ code: 1, signal: null });
    }
  }, 7_000).unref?.();
}, childTimeoutMs);
timeout.unref?.();

const exitResult = new Promise((resolve) => {
  child.once('error', (error) => resolve({ code: 1, error }));
  child.once('exit', (code, signal) => resolve({ code: code ?? 1, signal }));
});
const childResult = await Promise.race([exitResult, forcedExit]);
clearTimeout(timeout);

const problems = [];
let checkFailed = false;
let runRootSafe = !launcherStuck;
if (launcherStuck) {
  checkFailed = true;
  problems.push(`launcher did not stop; run-root deletion skipped: ${runRoot}`);
}

if (runRootSafe) {
  try { assertOwnedDirectory(runRoot, tempRoot, `orca-suite-${runId}`); }
  catch {
    runRootSafe = false;
    checkFailed = true;
    problems.push('refusing to inspect a redirected suite run root');
  }
}

// A test process (or a child) tried to open a path under the real bots folder.
// The preload keeps a log so a caught error still fails the suite.
let botsGuardHits = 0;
if (runRootSafe && existsSync(botsGuardLog)) {
  try {
    botsGuardHits = readRunFile(botsGuardLog, 'bots-guard.log')
      .split(/\r?\n/).filter(Boolean).length;
  } catch {
    checkFailed = true;
    problems.push('the bots-path guard log was unreadable');
  }
}
if (botsGuardHits > 0) {
  checkFailed = true;
  problems.push(`the bots-path guard refused ${botsGuardHits} access(es) under the real bots folder`);
}

if (runRootSafe && !existsSync(journal)) {
  problems.push('the suite temp journal is missing (diagnostic only)');
} else if (runRootSafe) {
  try {
    readRunFile(journal, 'journal.txt');
  } catch (error) {
    problems.push(`the suite temp journal is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

let entries = [];
let leakFound = false;
if (runRootSafe) {
  // The synthetic home is this run's own directory and is removed with the
  // run root below; it is not a test leak. Removing it separately here is not
  // needed, so the wrapper-end path tries the root removal once only.
  try {
    entries = (await readdir(runRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name !== 'home')
      .map((entry) => path.join(runRoot, entry.name))
      .sort();
  } catch (error) {
    problems.push(`could not scan the run root: ${error instanceof Error ? error.message : String(error)}`);
  }
  leakFound = entries.length > 0;
  if (leakFound) {
    problems.push(`${entries.length} suite temp dir(s) left in the run root:`);
    for (const dir of entries) problems.push(`  ${path.basename(dir)}`);
  }

  // Ownership guard: the only deletion target is exactly this run's root directly
  // under the OS temp root and named with this run id. One removal attempt;
  // failure only warns and never changes the suite result.
  let retainedWarned = false;
  try {
    const safeRoot = assertOwnedDirectory(runRoot, tempRoot, `orca-suite-${runId}`);
    removeVerifiedSuiteTempTreeSync(safeRoot, { allowRoot: true });
  } catch (error) {
    retainedWarned = true;
    warnRetainedRoot(path.basename(runRoot), error);
  }
  if (existsSync(runRoot) && !retainedWarned) {
    warnRetainedRoot(path.basename(runRoot), { code: 'UNKNOWN' });
  }
}

if (problems.length > 0) {
  console.error('suite temp-dir check: diagnostics');
  for (const problem of problems) console.error(`suite temp-dir check: ${problem}`);
}
if (childResult.error) console.error(`suite temp-dir check: ${childResult.error.message}`);
if (childResult.code !== 0) console.error(`suite temp-dir check: "${script}" exited with code ${childResult.code}${childResult.signal ? ` (${childResult.signal})` : ''}`);
if (timedOut) console.error(`suite temp-dir check: "${script}" timed out after ${childTimeoutMs} ms`);

let exitCode;
if (childResult.signal) {
  exitCode = 128 + (os.constants.signals[childResult.signal] || 1);
} else if (childResult.code !== 0) {
  exitCode = childResult.code;
} else {
  exitCode = checkFailed || timedOut ? 1 : 0;
}
if (leakFound) console.error('suite temp-dir check: WARNING (the suite left temporary directories; the run result is unchanged)');
if (checkFailed) console.error('suite temp-dir check: FAILED (run check incomplete)');
try { closeSync(ownerMarkerFd); } catch { /* already closed */ }
process.exit(exitCode);

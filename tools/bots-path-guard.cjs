'use strict';

/*
 * Test-only preload: fail a test run when any Node process (or a child that
 * inherits NODE_OPTIONS) opens a path under the real Orca bots folder.
 *
 * The suite runner sets OABC_REAL_BOTS_ROOT before a test can override HOME or
 * USERPROFILE, and passes this file through NODE_OPTIONS. OABC_BOTS_GUARD_LOG
 * lets the runner fail even when the test code catches the thrown error.
 *
 * The guard only refuses an access; it never opens a path under the protected
 * root itself. Lexical containment is checked first. For every other path each
 * segment is walked with lstat; a symlink or junction is replaced by its
 * readlink target lexically, and the walk refuses as soon as any step would
 * land inside the protected root, without resolving or probing that root.
 * `fs.glob`, `fs.globSync` and `fs/promises.glob` are refused outright because
 * native glob traversal can follow a descendant link into the protected root
 * before results are checked.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fileURLToPath } = require('node:url');

const MARKER = 'BOTS_PATH_GUARD';
const STATE = Symbol.for('orca-console.bots-path-guard');

if (globalThis[STATE]) {
  module.exports = globalThis[STATE];
} else {
  const realRoot = resolveRealRoot();
  const realpathSyncNative = fs.realpathSync.native.bind(fs.realpathSync);
  const lstatSyncNative = fs.lstatSync.bind(fs);
  const readlinkSyncNative = fs.readlinkSync.bind(fs);
  const state = { realRoot, refused: false, original: { fs: {}, fsp: {} } };
  globalThis[STATE] = state;
  module.exports = state;

  installSyntheticHomedir();

  install(fs, state.original.fs);
  install(fsp, state.original.fsp);
  // `node:fs` and `node:fs/promises` are the same module objects as `fs` and
  // `fs/promises`, but patch both names defensively.
  try { install(require('node:fs'), state.original.fs); } catch { /* same object */ }
  try { install(require('node:fs/promises'), state.original.fsp); } catch { /* same object */ }

  function resolveRealRoot() {
    const override = process.env.OABC_REAL_BOTS_ROOT;
    const home = process.env.OABC_REAL_USERPROFILE || os.homedir();
    const root = override ? path.resolve(override) : path.join(home, '.orca', 'bots');
    // Publish it for child processes that inherit this preload after a test
    // replaced HOME/USERPROFILE.
    process.env.OABC_REAL_BOTS_ROOT = root;
    return root;
  }

  // Redirect os.homedir() to the wrapper's synthetic home so default source
  // paths (computed from homedir at import) resolve inside the suite temp
  // root. The process environment is left untouched: real Chrome refuses
  // remote debugging when USERPROFILE is overridden, and its fixtures inherit
  // this process's environment. The real home is derived from the protected
  // root (<home>/.orca/bots). When this process already resolved to a
  // different home (a spawner isolated it, or a test preload does), the
  // native resolution is kept; likewise once the environment's home changes
  // after preload, homedir() follows the environment again.
  function installSyntheticHomedir() {
    const synthHome = process.env.OABC_SYNTH_HOME;
    if (!synthHome) return;
    const nativeHomedir = os.homedir;
    const realHome = path.resolve(realRoot, '..', '..');
    if (comparable(nativeHomedir.call(os)) !== comparable(realHome)) return;
    os.homedir = function homedir() {
      const current = nativeHomedir.call(os);
      return comparable(current) === comparable(realHome) ? synthHome : current;
    };
  }

  function comparable(value) {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function insideRoot(candidate) {
    const root = comparable(realRoot);
    const value = comparable(candidate);
    const relative = path.relative(root, value);
    return relative === '' || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative));
  }

  function asPath(value) {
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value)) return value.toString();
    if (value instanceof URL) {
      try { return fileURLToPath(value); } catch { return null; }
    }
    return null;
  }

  function normalizeWindowsPath(value) {
    if (process.platform !== 'win32') return value;
    let normalized = value.replace(/\//g, '\\');
    for (;;) {
      const lower = normalized.toLowerCase();
      if (lower.startsWith('\\\\?\\unc\\')
        || lower.startsWith('\\\\.\\unc\\')
        || lower.startsWith('\\??\\unc\\')) {
        normalized = `\\\\${normalized.slice(8)}`;
        continue;
      }
      if (normalized.startsWith('\\\\?\\') || normalized.startsWith('\\\\.\\')
        || normalized.startsWith('\\??\\')) {
        normalized = normalized.slice(4);
        continue;
      }
      return normalized;
    }
  }

  function splitWalkSegments(value) {
    return value.split(path.sep).filter(Boolean);
  }

  function remainingEntersRoot(base, segments) {
    return insideRoot(segments.length === 0 ? base : path.resolve(base, ...segments));
  }

  function resolvesIntoRoot(value) {
    const candidate = asPath(value);
    if (candidate === null || candidate === '') return false;
    const normalized = normalizeWindowsPath(candidate);
    if (normalized === '') return false;

    // Independent lexical check on the complete normalized path spelling
    // first. This blocks paths lexically inside the root even when an
    // intermediate directory does not exist (or is hidden by a lookup error).
    if (insideRoot(path.resolve(normalized))) return true;

    // Walk the raw path segment by segment without realpath() or path.resolve()
    // on the input: resolving `..` before checking a symlink/junction at the
    // current segment would disagree with the filesystem's walk order. Each
    // symlink/junction is replaced by its readlink target segments, resolved
    // relative to the directory that contains the link.
    const parsed = path.parse(normalized);
    let current;
    let pending;
    if (path.isAbsolute(normalized)) {
      current = parsed.root;
      if (process.platform === 'win32' && current === '\\') {
        const driveRoot = path.parse(process.cwd()).root;
        if (/^[A-Za-z]:\\$/.test(driveRoot)) current = driveRoot;
      }
      pending = splitWalkSegments(normalized.slice(parsed.root.length));
    } else if (process.platform === 'win32' && /^[A-Za-z]:$/.test(parsed.root)) {
      const cwd = process.cwd();
      if (path.parse(cwd).root.toLowerCase() !== `${parsed.root}\\`.toLowerCase()) return true;
      current = cwd;
      pending = splitWalkSegments(normalized.slice(parsed.root.length));
    } else {
      current = process.cwd();
      pending = splitWalkSegments(normalized);
    }
    if (insideRoot(current)) return true;

    let linkBudget = 40;
    while (pending.length > 0) {
      const segment = pending.shift();
      if (segment === '.') continue;
      if (segment === '..') {
        const parent = path.dirname(current);
        current = parent === current ? current : parent;
        if (insideRoot(current)) return true;
        continue;
      }
      const next = path.join(current, segment);
      if (insideRoot(next)) return true;
      let stat;
      try {
        stat = lstatSyncNative(next);
      } catch {
        // Never report outside early on an intermediate lookup error: the
        // remaining normalized path may still resolve into the protected root.
        if (remainingEntersRoot(next, pending)) return true;
        return false;
      }
      if (stat.isSymbolicLink() || stat.isJunction?.()) {
        if (--linkBudget < 0) return true;
        let target;
        try {
          target = readlinkSyncNative(next);
        } catch {
          if (remainingEntersRoot(next, pending)) return true;
          return false;
        }
        if (Buffer.isBuffer(target)) target = target.toString();
        const targetNormalized = normalizeWindowsPath(target);
        if (targetNormalized === '') return false;
        const targetParsed = path.parse(targetNormalized);
        let targetCurrent = current;
        let targetSegments;
        if (path.isAbsolute(targetNormalized)) {
          targetCurrent = targetParsed.root;
          if (process.platform === 'win32' && targetCurrent === '\\') {
            const driveRoot = path.parse(current).root;
            if (/^[A-Za-z]:\\$/.test(driveRoot)) targetCurrent = driveRoot;
          }
          targetSegments = splitWalkSegments(targetNormalized.slice(targetParsed.root.length));
        } else if (process.platform === 'win32' && /^[A-Za-z]:$/.test(targetParsed.root)) {
          if (path.parse(current).root.toLowerCase()
            !== `${targetParsed.root}\\`.toLowerCase()) return true;
          targetSegments = splitWalkSegments(targetNormalized.slice(targetParsed.root.length));
        } else {
          targetSegments = splitWalkSegments(targetNormalized);
        }
        if (insideRoot(targetCurrent)) return true;
        current = targetCurrent;
        pending = targetSegments.concat(pending);
        continue;
      }
      current = next;
    }
    return insideRoot(current);
  }

  function refuse(api) {
    state.refused = true;
    // The runner checks this log, so a caller that catches the error cannot
    // turn an attempted access into a passing suite.
    try {
      const logPath = safeGuardLogPath();
      if (logPath) {
        const line = `${new Date().toISOString()} pid=${process.pid} api=${api}\n`;
        state.original.fs.appendFileSync(logPath, line);
      }
    } catch { /* the throw below still fails this process */ }
    try {
      process.stderr.write(`${MARKER}: refusing to open a path under the real bots folder (${api})\n`);
    } catch { /* ignore a closed stderr */ }
    process.exitCode = 1;
    const error = new Error(`${MARKER}: refusing to open a path under the real bots folder`);
    error.code = MARKER;
    throw error;
  }

  function safeGuardLogPath() {
    const configured = process.env.OABC_BOTS_GUARD_LOG;
    const suiteRoot = process.env.OABC_SUITE_TEMP_ROOT;
    if (!configured || !suiteRoot) return null;
    // Check the configurable paths against the protected root lexically and
    // segment by segment before any realpath() probes them.
    if (resolvesIntoRoot(configured) || resolvesIntoRoot(suiteRoot)
      || resolvesIntoRoot(os.tmpdir())) return null;
    const temp = realpathSyncNative(os.tmpdir());
    const root = path.resolve(suiteRoot);
    const logPath = path.resolve(configured);
    if (path.dirname(root) !== temp || !path.basename(root).startsWith('orca-suite-')
      || path.dirname(logPath) !== root) return null;
    if (resolvesIntoRoot(root) || resolvesIntoRoot(logPath)) return null;
    try {
      if (realpathSyncNative(root) !== root) return null;
    } catch { return null; }
    try {
      const stat = state.original.fs.lstatSync(logPath);
      if (!stat.isFile() || stat.isSymbolicLink() || realpathSyncNative(logPath) !== logPath) return null;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') return null;
    }
    return logPath;
  }

  function wrapFunction(owner, name, stateOriginal, pathIndexes) {
    if (stateOriginal[name]) return;
    const original = owner && owner[name];
    if (typeof original !== 'function') return;
    stateOriginal[name] = original;
    const guarded = function guarded(...args) {
      for (const index of pathIndexes) {
        if (resolvesIntoRoot(args[index])) return refuse(name);
      }
      return original.apply(this, args);
    };
    // fs.realpathSync.native is part of the public API; callers such as the
    // store and its tests must keep it.
    if (typeof original.native === 'function') {
      const native = original.native;
      guarded.native = function guardedNative(...args) {
        if (resolvesIntoRoot(args[0])) return refuse(`${name}.native`);
        return native.apply(this, args);
      };
    }
    owner[name] = guarded;
  }

  function wrapGlob(owner, name, stateOriginal) {
    if (stateOriginal[name]) return;
    const original = owner && owner[name];
    if (typeof original !== 'function') return;
    stateOriginal[name] = original;
    // Native glob traversal can follow a descendant symlink/junction into the
    // protected root before any result is returned. Refuse the API entirely so
    // no traversal ever starts in a caller-controlled base.
    owner[name] = function blockedGlob() {
      return refuse(name);
    };
  }

  function install(owner, stateOriginal) {
    if (!owner) return;
    const one = [
      'access', 'accessSync', 'appendFile', 'appendFileSync', 'chmod', 'chmodSync',
      'chown', 'chownSync', 'createReadStream', 'createWriteStream', 'exists', 'existsSync',
      'lchmod', 'lchmodSync', 'lchown', 'lchownSync', 'lstat', 'lstatSync', 'lutimes',
      'lutimesSync', 'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempDisposable', 'mkdtempDisposableSync',
      'mkdtempSync', 'open', 'openAsBlob', 'openAsBlobSync', 'openSync', 'opendir', 'opendirSync',
      'readFile', 'readFileSync', 'readdir', 'readdirSync',
      'readlink', 'readlinkSync', 'realpath', 'realpathSync', 'rm', 'rmSync', 'rmdir',
      'rmdirSync', 'stat', 'statSync', 'statfs', 'statfsSync', 'truncate', 'truncateSync',
      'unlink', 'unlinkSync', 'utimes', 'utimesSync', 'watch', 'watchFile', 'writeFile',
      'writeFileSync',
    ];
    const two = [
      'copyFile', 'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'rename',
      'renameSync', 'symlink', 'symlinkSync',
    ];
    for (const name of one) wrapFunction(owner, name, stateOriginal, [0]);
    for (const name of two) wrapFunction(owner, name, stateOriginal, [0, 1]);
    for (const name of ['glob', 'globSync']) wrapGlob(owner, name, stateOriginal);
  }
}

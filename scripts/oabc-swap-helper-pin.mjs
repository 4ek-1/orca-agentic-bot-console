#!/usr/bin/env node
// Build/release pin updater for the OABC swap helper executable.
//
// The Node backend only launches the Windows swap helper when its SHA-256
// matches a pin in `oabc-swap-helper-pin.json` at the app root (or
// ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE) or the explicit release/test override
// ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256. After building the helper executable
// (normally the Tauri/Orca Agentic Bot Console binary that implements `--oabc-file-swap`),
// run:
//
//   node scripts/oabc-swap-helper-pin.mjs <path-to-helper-executable>
//   node scripts/oabc-swap-helper-pin.mjs <path> --check
//   node scripts/oabc-swap-helper-pin.mjs <path> --name orca-console.exe --manifest <path>
//
// The update replaces the pin entry for the same basename/name so an older
// build cannot remain trusted. The manifest is a local build artifact (ignored
// by git) generated again whenever the helper binary changes; Tauri's
// beforeBundleCommand runs this script for the built release executable and
// bundles the manifest as server/oabc-swap-helper-pin.json. scripts/tauri-build.mjs
// passes `--no-binary-patching` so Tauri does not rewrite the packaged
// executable after this hook; Authenticode signing is rejected fail-closed
// because it would also change the executable bytes after the pin is written.
//
// Safety properties:
// - The helper is opened once by file descriptor; fstat rejects non-regular
//   files and the SHA-256 is read from that same fd, with lstat/realpath path
//   identity confirmed before and after the read.
// - The destination manifest directory is validated component-by-component
//   (absolute, no symlinks/reparse redirects); a symlinked/redirected manifest
//   file is refused.
// - The manifest is written to a temp file in the same directory, fsynced,
//   closed, and atomically renamed into place. An exclusive per-manifest
//   writer lockfile in the validated directory is held across the read, merge,
//   probe and rename so concurrent publishers are refused rather than losing
//   an update.

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PIN_SCHEMA_VERSION = 1;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const WINDOWS_DRIVE_QUALIFIED = /^[A-Za-z]:[\\/]/;
const MANIFEST_MAX_BYTES = 1024 * 1024;
const HELPER_MAX_BYTES = 512 * 1024 * 1024;
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const defaultManifestPath = path.join(appRoot, 'oabc-swap-helper-pin.json');

class PinFailure extends Error {}

function fail(message) {
  throw new PinFailure(message);
}

function samePath(left, right) {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function sameFingerprint(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs;
}

function resolveTrustedWindowsPowerShell(env = process.env) {
  if (process.platform !== 'win32') return null;
  const rawRoot = typeof env.SystemRoot === 'string' && env.SystemRoot.length > 0
    ? env.SystemRoot
    : typeof env.WINDIR === 'string' ? env.WINDIR : '';
  if (!WINDOWS_DRIVE_QUALIFIED.test(rawRoot)) return null;
  if (rawRoot.split(/[\\/]/).includes('..')) return null;
  const root = path.win32.resolve(rawRoot);
  if (!WINDOWS_DRIVE_QUALIFIED.test(root)) return null;
  const candidate = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!WINDOWS_DRIVE_QUALIFIED.test(candidate)) return null;
  try {
    const parsed = path.win32.parse(candidate);
    let current = parsed.root;
    let stats = fs.lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    for (const segment of candidate.slice(parsed.root.length).split(path.win32.sep).filter(Boolean)) {
      current = path.win32.join(current, segment);
      stats = fs.lstatSync(current);
      if (stats.isSymbolicLink()) return null;
      if (current === candidate) {
        if (!stats.isFile()) return null;
      } else if (!stats.isDirectory()) {
        return null;
      }
    }
    const real = fs.realpathSync(candidate);
    if (real.toLowerCase() !== path.win32.resolve(candidate).toLowerCase()) return null;
  } catch {
    return null;
  }
  return { path: candidate, systemRoot: root };
}

function windowsSystemChildEnvironment(systemRoot, extra = {}) {
  const system32 = path.win32.join(systemRoot, 'System32');
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    SystemDrive: systemRoot.slice(0, 2),
    ComSpec: path.win32.join(system32, 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: [
      system32,
      systemRoot,
      path.win32.join(system32, 'Wbem'),
      path.win32.join(system32, 'WindowsPowerShell', 'v1.0'),
    ].join(';'),
    ...extra,
  };
}

function windowsPathsHaveNoReparsePoints(paths) {
  if (process.platform !== 'win32') return true;
  if (!Array.isArray(paths) || paths.length === 0) return false;
  for (const entry of paths) {
    if (typeof entry !== 'string' || entry.length === 0) return false;
    if (!WINDOWS_DRIVE_QUALIFIED.test(entry)) return false;
    if (entry.split(/[\\/]/).includes('..')) return false;
  }
  const trusted = resolveTrustedWindowsPowerShell();
  if (!trusted) return false;
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$paths = ConvertFrom-Json $env:OABC_REPARSE_PROBE_PATHS',
    'foreach ($p in $paths) {',
    '  if ([string]::IsNullOrWhiteSpace($p)) { Write-Output "1"; continue }',
    '  try {',
    '    $a = [System.IO.File]::GetAttributes($p)',
    '    if (($a -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { Write-Output "1" } else { Write-Output "0" }',
    '  } catch { Write-Output "1" }',
    '}',
  ].join('; ');
  try {
    const output = execFileSync(trusted.path, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], {
      env: windowsSystemChildEnvironment(trusted.systemRoot, { OABC_REPARSE_PROBE_PATHS: JSON.stringify(paths) }),
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = String(output).split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    if (lines.length !== paths.length) return false;
    return lines.every((line) => line === '0');
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  let helper = '';
  let name = '';
  let manifest = defaultManifestPath;
  let check = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--name') {
      name = argv[index + 1] ?? '';
      index += 1;
    } else if (arg === '--manifest') {
      const value = argv[index + 1] ?? '';
      if (!value) fail('--manifest requires a path');
      manifest = path.resolve(value);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('usage: node scripts/oabc-swap-helper-pin.mjs <helper-exe> [--name <basename>] [--manifest <file>] [--check]');
      process.exit(0);
    } else if (arg.startsWith('-')) {
      fail(`unknown option ${arg}`);
    } else if (!helper) {
      helper = arg;
    } else {
      fail('only one helper executable may be given');
    }
  }
  if (!helper) fail('missing helper executable path');
  return { helper: path.resolve(helper), name, manifest, check };
}

function assertSafeDirectory(directory, label) {
  if (typeof directory !== 'string' || directory.length === 0 || !path.isAbsolute(directory)) {
    fail(`${label} must be an absolute path`);
  }
  if (directory.split(/[\\/]/).includes('..')) fail(`${label} must not contain parent traversal`);
  if (process.platform === 'win32' && !WINDOWS_DRIVE_QUALIFIED.test(directory)) {
    fail(`${label} must be drive-qualified`);
  }
  const resolved = path.resolve(directory);
  try {
    const parsed = path.parse(resolved);
    let current = parsed.root;
    let stats = fs.lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      fail(`${label} must not be a symlink or reparse point`);
    }
    const components = [current];
    const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (const segment of segments) {
      current = path.join(current, segment);
      stats = fs.lstatSync(current);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        fail(`${label} must be a real directory without symlinks or reparse redirects`);
      }
      components.push(current);
    }
    const real = fs.realpathSync(resolved);
    if (!samePath(real, resolved)) fail(`${label} must not be redirected`);
    if (process.platform === 'win32' && !windowsPathsHaveNoReparsePoints(components)) {
      fail(`${label} must not contain reparse points`);
    }
  } catch (error) {
    if (error instanceof PinFailure) throw error;
    fail(`${label} is not accessible`);
  }
  return resolved;
}

function inspectRegularFileNoRedirect(filePath, label) {
  let stats;
  try {
    stats = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    fail(`${label} is unreadable`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    fail(`${label} must be a regular non-symlink file`);
  }
  let real;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    fail(`${label} path is not accessible`);
  }
  if (!samePath(real, path.resolve(filePath))) {
    fail(`${label} path must not be redirected`);
  }
  return stats;
}

function readAllFromFd(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    const read = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (read === 0) break;
    total += read;
    if (total > maxBytes) fail('file exceeds the supported size');
    chunks.push(Buffer.from(chunk.subarray(0, read)));
  }
  return Buffer.concat(chunks, total);
}

function hashAllFromFd(fd, expectedSize) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let total = 0n;
  for (;;) {
    const read = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (read === 0) break;
    total += BigInt(read);
    if (total > expectedSize) fail('helper executable changed while reading');
    hash.update(chunk.subarray(0, read));
  }
  if (total !== expectedSize) fail('helper executable was truncated while reading');
  return hash.digest('hex');
}

function readStableFileBytes(filePath, label, maxBytes) {
  const before = inspectRegularFileNoRedirect(filePath, label);
  if (!before) fail(`${label} does not exist`);
  if (before.size > BigInt(maxBytes)) fail(`${label} exceeds the supported size`);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(maxBytes) || !sameFingerprint(opened, before)) {
      fail(`${label} changed before it could be read`);
    }
    const bytes = readAllFromFd(fd, maxBytes);
    if (BigInt(bytes.length) !== opened.size) fail(`${label} changed while reading`);
    const afterFd = fs.fstatSync(fd, { bigint: true });
    if (!sameFingerprint(afterFd, opened)) fail(`${label} changed while reading`);
    const afterPath = inspectRegularFileNoRedirect(filePath, label);
    if (!afterPath || !sameFingerprint(afterPath, opened)) {
      fail(`${label} path changed while reading`);
    }
    return bytes;
  } catch (error) {
    if (error instanceof PinFailure) throw error;
    fail(`${label} could not be read safely`);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* fd already closed */ }
    }
  }
}

function readPinnedHelperBytes(helperPath) {
  const directory = path.dirname(helperPath);
  assertSafeDirectory(directory, 'helper executable directory');
  const before = inspectRegularFileNoRedirect(helperPath, 'helper executable');
  if (!before) fail('helper executable does not exist');
  if (before.size > BigInt(HELPER_MAX_BYTES)) fail('helper executable exceeds the supported size');
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd;
  try {
    fd = fs.openSync(helperPath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(HELPER_MAX_BYTES) || !sameFingerprint(opened, before)) {
      fail('helper executable changed before it could be hashed');
    }
    const sha256 = hashAllFromFd(fd, opened.size);
    const afterFd = fs.fstatSync(fd, { bigint: true });
    if (!sameFingerprint(afterFd, opened)) fail('helper executable changed while hashing');
    const afterPath = inspectRegularFileNoRedirect(helperPath, 'helper executable');
    if (!afterPath || !sameFingerprint(afterPath, opened)) {
      fail('helper executable path changed while hashing');
    }
    return sha256;
  } catch (error) {
    if (error instanceof PinFailure) throw error;
    fail('helper executable could not be hashed safely');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* fd already closed */ }
    }
  }
}

function validatedManifestDirectory(manifestPath) {
  const directory = assertSafeDirectory(path.dirname(manifestPath), 'pin manifest directory');
  if (!samePath(path.resolve(manifestPath), path.join(directory, path.basename(manifestPath)))) {
    fail('pin manifest path must not be redirected');
  }
  return directory;
}

function manifestLockPath(manifestPath, directory) {
  return path.join(directory, `${path.basename(manifestPath)}.lock`);
}

function acquireManifestWriteLock(manifestPath) {
  const directory = validatedManifestDirectory(manifestPath);
  const lockPath = manifestLockPath(manifestPath, directory);
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : '';
    if (code === 'EEXIST') fail('pin manifest is locked by another publisher');
    fail('pin manifest lock could not be acquired');
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) fail('pin manifest lock must be a regular non-symlink file');
    const inspected = inspectRegularFileNoRedirect(lockPath, 'pin manifest lock');
    if (!inspected || !sameFingerprint(inspected, opened)) {
      fail('pin manifest lock was redirected before it could be verified');
    }
    if (process.platform === 'win32'
      && !windowsPathsHaveNoReparsePoints([path.resolve(lockPath)])) {
      fail('pin manifest lock must not be a reparse point');
    }
    return { path: lockPath, fd, fingerprint: opened };
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* fd already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* lock file may not exist */ }
    throw error;
  }
}

function releaseManifestWriteLock(lock) {
  if (!lock) return;
  if (lock.fd !== undefined) {
    try { fs.closeSync(lock.fd); } catch { /* fd already closed */ }
    lock.fd = undefined;
  }
  try {
    const stats = fs.lstatSync(lock.path, { bigint: true });
    if (stats.isFile() && !stats.isSymbolicLink() && sameFingerprint(stats, lock.fingerprint)) {
      fs.unlinkSync(lock.path);
    }
  } catch { /* lock file already removed or replaced */ }
}

function readManifest(manifestPath) {
  validatedManifestDirectory(manifestPath);
  const before = inspectRegularFileNoRedirect(manifestPath, 'pin manifest');
  if (!before) {
    return {
      manifest: { schemaVersion: PIN_SCHEMA_VERSION, helpers: [] },
      fingerprint: null,
    };
  }
  if (before.size > BigInt(MANIFEST_MAX_BYTES)) fail('pin manifest exceeds the supported size');
  if (process.platform === 'win32'
    && !windowsPathsHaveNoReparsePoints([path.resolve(manifestPath)])) {
    fail('pin manifest must not be a reparse point');
  }
  const bytes = readStableFileBytes(manifestPath, 'pin manifest', MANIFEST_MAX_BYTES);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('pin manifest is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || parsed.schemaVersion !== PIN_SCHEMA_VERSION || !Array.isArray(parsed.helpers)) {
    fail('pin manifest has an unsupported shape');
  }
  const helpers = [];
  const seen = new Set();
  for (const entry of parsed.helpers) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.name !== 'string' || !entry.name || entry.name !== path.basename(entry.name)
      || typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) {
      fail('pin manifest contains an invalid entry');
    }
    const key = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
    if (seen.has(key)) fail('pin manifest contains duplicate helper entries');
    seen.add(key);
    helpers.push({ name: entry.name, sha256: entry.sha256 });
  }
  return {
    manifest: { schemaVersion: PIN_SCHEMA_VERSION, helpers },
    fingerprint: before,
  };
}

function publishManifestAtomically(manifestPath, manifest, expectedFingerprint) {
  const directory = validatedManifestDirectory(manifestPath);
  const existing = expectedFingerprint;
  const data = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const tempPath = path.join(
    directory,
    `.oabc-swap-helper-pin-${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
  );
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o644);
    let offset = 0;
    while (offset < data.length) {
      const written = fs.writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) fail('pin manifest temp file could not be written');
      offset += written;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    assertSafeDirectory(directory, 'pin manifest directory');
    const recheck = inspectRegularFileNoRedirect(manifestPath, 'pin manifest');
    if (existing === null) {
      if (recheck !== null) fail('pin manifest changed during update');
    } else if (recheck === null || !sameFingerprint(recheck, existing)) {
      fail('pin manifest changed during update');
    }
    if (recheck !== null && process.platform === 'win32'
      && !windowsPathsHaveNoReparsePoints([path.resolve(manifestPath)])) {
      fail('pin manifest must not be a reparse point');
    }
    fs.renameSync(tempPath, manifestPath);
    renamed = true;
  } catch (error) {
    if (error instanceof PinFailure) throw error;
    fail('pin manifest could not be published');
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* fd already closed */ }
    }
    if (!renamed) {
      try { fs.unlinkSync(tempPath); } catch { /* temp file may not exist */ }
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const helperName = options.name || path.basename(options.helper);
  if (!helperName || helperName !== path.basename(helperName)) fail('helper name must be a basename');
  if (process.platform === 'win32' && !/\.exe$/i.test(helperName)) fail('Windows helper name must end in .exe');
  const sha256 = readPinnedHelperBytes(options.helper);
  if (options.check) {
    const { manifest } = readManifest(options.manifest);
    const sameName = (left, right) => (
      process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
    );
    const existing = manifest.helpers.filter((entry) => sameName(entry.name, helperName));
    if (existing.length === 0) fail('no pin entry for this helper name');
    if (existing.length !== 1 || existing[0].sha256 !== sha256) fail('pin mismatch');
    console.log(`OABC_SWAP_HELPER_PIN_OK name=${helperName} sha256=${sha256}`);
    return;
  }
  const lock = acquireManifestWriteLock(options.manifest);
  try {
    const { manifest, fingerprint } = readManifest(options.manifest);
    const sameName = (left, right) => (
      process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
    );
    const helpers = [
      ...manifest.helpers.filter((entry) => !sameName(entry.name, helperName)),
      { name: helperName, sha256 },
    ].sort((left, right) => left.name.localeCompare(right.name) || left.sha256.localeCompare(right.sha256));
    const next = { schemaVersion: PIN_SCHEMA_VERSION, helpers };
    publishManifestAtomically(options.manifest, next, fingerprint);
    console.log(`OABC_SWAP_HELPER_PIN_UPDATED name=${helperName} sha256=${sha256} entries=${helpers.length}`);
  } finally {
    releaseManifestWriteLock(lock);
  }
}

try {
  main();
} catch (error) {
  if (error instanceof PinFailure) {
    console.error(`oabc-swap-helper-pin: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

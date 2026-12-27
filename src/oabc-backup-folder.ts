// OABC B2 (a) machine-local backup folder reader and validation.
// B1b validateBackupRoot is the authority for protected roots and volume eligibility.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { validateBackupRoot, type BackupProtectedRoots, type BackupRootCapability } from './oabc-backup';
import { inspectLocalPathSpelling } from './oabc-path-guard';
import { readContainedFileSync } from './path-containment';
export type { BackupProtectedRoots } from './oabc-backup';
export type BackupFolderWarning = 'same-disk';
export type BackupSameDiskProbe = (folder: string, botHome: string) => boolean | Promise<boolean>;
export type BackupFolderSettingResult =
  | { readonly ok: true; readonly folder: string }
  | { readonly ok: false; readonly reason: 'settings-unreadable' | 'folder-unset' | 'folder-invalid' };
export interface BackupFolderOkResult {
  readonly ok: true; readonly code: 'ok'; readonly folder: string;
  readonly root: string; readonly capability: BackupRootCapability; readonly warnings: readonly BackupFolderWarning[];
}
export type BackupFolderValidationResult =
  | BackupFolderOkResult
  | { readonly ok: false; readonly code: 'checkout-refused'; readonly folder: string; readonly warnings: readonly [] }
  | { ok: false; code: 'folder-missing'; folder: string; parent: string; parentIdentity: string; warnings: readonly [] }
  | { ok: false; code: 'folder-invalid'; folder: string | null; reason: string; warnings: readonly [] }
  | { readonly ok: false; readonly code: 'same-physical-disk'; readonly folder: string;
    readonly reason: 'same-physical-disk'; readonly warnings: readonly [] }
  | { readonly ok: false; readonly code: 'disk-probe-unavailable'; readonly folder: string;
    readonly reason: 'disk-probe-unavailable'; readonly warnings: readonly [] };
export interface ValidateBackupFolderOptions { folder: unknown; protectedRoots: BackupProtectedRoots; sameDiskProbe?: BackupSameDiskProbe }
export interface CreateConfirmedBackupFolderOptions extends ValidateBackupFolderOptions { readonly confirmCreate: boolean }
export interface ResolveBackupFolderOptions extends Omit<ValidateBackupFolderOptions, 'folder'> { readonly dataDir: string }
export type BackupFolderUseResult =
  | BackupFolderOkResult
  | { readonly ok: false; readonly code: 'folder-required'; readonly reason: string };
type DirectoryChainResult =
  | { readonly ok: true; readonly exists: boolean; readonly nearest: string }
  | { readonly ok: false; readonly reason: string };
export const SAME_DISK_DEADLINE_MS = 5000;
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function withInstallCheckout(raw: BackupProtectedRoots): BackupProtectedRoots {
  if (!isPlainObject(raw)) return raw;
  const own = (key: string): boolean => Object.prototype.hasOwnProperty.call(raw, key);
  if (!own('checkout') || !own('install')) return raw;
  const checkout = raw.checkout as unknown;
  const install = raw.install as unknown;
  if (!Array.isArray(checkout) || checkout.length !== 0 || !Array.isArray(install)) return raw;
  return { ...raw, checkout: [...install] as string[] };
}
function invalidFolder(folder: string | null, reason: string): BackupFolderValidationResult {
  return { ok: false, code: 'folder-invalid', folder, reason, warnings: [] };
}
function checkoutRefused(folder: string): BackupFolderValidationResult {
  return { ok: false, code: 'checkout-refused', folder, warnings: [] };
}
function samePhysicalDisk(folder: string): BackupFolderValidationResult {
  return { ok: false, code: 'same-physical-disk', folder, reason: 'same-physical-disk', warnings: [] };
}
function diskProbeUnavailable(folder: string): BackupFolderValidationResult {
  return { ok: false, code: 'disk-probe-unavailable', folder, reason: 'disk-probe-unavailable', warnings: [] };
}
function hasGitEntryAt(directory: string): boolean {
  try {
    fs.lstatSync(path.join(directory, '.git'));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}
function isWithinGitCheckout(folder: string): boolean {
  let current = path.resolve(folder);
  for (;;) {
    if (hasGitEntryAt(current)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
function inspectDirectoryChain(absolutePath: string): DirectoryChainResult {
  const parsed = path.parse(absolutePath);
  let current = parsed.root;
  const segments = absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (const segment of segments) {
    const next = path.join(current, segment);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: true, exists: false, nearest: current };
      return { ok: false, reason: 'invalid-input' };
    }
    if (stats.isSymbolicLink()) return { ok: false, reason: 'link' };
    if (!stats.isDirectory()) return { ok: false, reason: 'root-not-directory' };
    current = next;
  }
  return { ok: true, exists: true, nearest: absolutePath };
}
function directoryIdentity(directory: string): string | null {
  try {
    const stats = fs.lstatSync(directory, { bigint: true });
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return null;
  }
}
function missingLocationRecheck(folder: string, parent: string, parentIdentity: string): BackupFolderValidationResult | null {
  const chain = inspectDirectoryChain(folder);
  if (!chain.ok) return invalidFolder(folder, chain.reason);
  if (chain.exists || chain.nearest !== parent) return invalidFolder(folder, 'parent-changed');
  if (directoryIdentity(parent) !== parentIdentity) return invalidFolder(folder, 'parent-changed');
  if (isWithinGitCheckout(folder)) return checkoutRefused(folder);
  return null;
}
function presentLocationRecheck(folder: string, identity: string): BackupFolderValidationResult | null {
  const chain = inspectDirectoryChain(folder);
  if (!chain.ok) return invalidFolder(folder, chain.reason);
  if (!chain.exists || chain.nearest !== folder) return invalidFolder(folder, 'root-changed');
  if (directoryIdentity(folder) !== identity) return invalidFolder(folder, 'root-changed');
  if (isWithinGitCheckout(folder)) return checkoutRefused(folder);
  return null;
}
function createMissingComponents(folder: string, parent: string, expectedIdentity: string): BackupFolderValidationResult | null {
  const relative = path.relative(parent, folder);
  const segments = relative ? relative.split(path.sep) : [];
  if (path.isAbsolute(relative) || segments.length === 0 || segments.includes('..') || segments.includes('')) {
    return invalidFolder(folder, 'parent-changed');
  }
  let current = parent;
  for (const segment of segments) {
    const next = path.join(current, segment);
    const chain = inspectDirectoryChain(next);
    if (!chain.ok) return invalidFolder(folder, chain.reason);
    if (chain.exists) return invalidFolder(folder, 'already-exists');
    if (chain.nearest !== current || directoryIdentity(current) !== expectedIdentity) {
      return invalidFolder(folder, 'parent-changed');
    }
    if (isWithinGitCheckout(next)) return checkoutRefused(folder);
    try {
      fs.mkdirSync(next);
      const stats = fs.lstatSync(next, { bigint: true });
      if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error('unsafe-created');
      expectedIdentity = `${stats.dev}:${stats.ino}`;
      current = next;
    } catch {
      return invalidFolder(folder, 'create-failed');
    }
  }
  return null;
}
function volumeRootOf(value: string): string | null {
  const root = path.parse(path.resolve(value)).root;
  return root || null;
}
interface DiskProbeRecord {
  readonly diskNumber: number;
  readonly busType: string;
  readonly uniqueId: string;
}
// Directly attached physical buses only. SCSI and SAS are excluded because a
// Windows guest can expose file-backed virtual disks through them with distinct
// disk numbers and IDs, so they cannot prove separate physical backing without
// independent host-side evidence. IDE is included because Windows exposes real
// physical SATA/PATA disks behind legacy IDE controllers through Win32_DiskDrive
// even when Get-Disk/Get-Partition omit them.
const PHYSICAL_DISK_BUS_TYPES = new Set([
  'IDE', 'ATA', 'SATA', 'NVME', 'USB', 'SD', 'MMC',
]);
const DISK_PROBE_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_DRIVE_QUALIFIED = /^[A-Za-z]:[\\/]/;
const WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const WINDOWS_INVALID_FILE_ATTRIBUTES = 0xffffffff;
const WINDOWS_GLOBAL_SYSTEM_ROOT = '\\\\?\\GLOBALROOT\\SystemRoot';
export interface WindowsPowerShellTrustOptions {
  /**
   * Optional native attribute reader for the trusted system path components.
   * Production callers omit this and use Win32 `GetFileAttributesW`
   * (fail-closed when the native API is unavailable).
   */
  readonly fileAttributes?: (target: string) => number | null;
  /**
   * Optional independent system-directory provenance provider. Production
   * uses Win32 `GetSystemDirectoryW`; missing/mismatched provenance fails
   * closed (`null`).
   */
  readonly systemDirectory?: () => string | null;
  /**
   * Optional independent system-root provenance provider. Production resolves
   * the NT kernel object namespace `\\?\\GLOBALROOT\\SystemRoot`, which does
   * not depend on the process environment.
   */
  readonly systemRoot?: () => string | null;
  /**
   * Test seam overriding the `node:ffi` module loader. Production callers omit
   * this and load the built-in `node:ffi` module.
   */
  readonly loadFfiModule?: () => unknown;
}
interface WindowsNativeSystemApi {
  readonly fileAttributes: (target: string) => number | null;
  readonly systemDirectory: () => string | null;
}
type WindowsFfiModule = {
  dlopen(dll: string, definitions: Record<string, { arguments: string[]; return: string }>): {
    lib: unknown;
    functions: Record<string, (...args: unknown[]) => unknown>;
  };
};
type WindowsNativeSystemApiLoad =
  | { readonly status: 'available'; readonly api: WindowsNativeSystemApi }
  | { readonly status: 'builtin-missing' }
  | { readonly status: 'failed' };
let cachedWindowsNativeSystemApiLoad: WindowsNativeSystemApiLoad | undefined;
function isUnknownBuiltinModuleError(error: unknown): boolean {
  return error !== null && typeof error === 'object'
    && (error as { readonly code?: unknown }).code === 'ERR_UNKNOWN_BUILTIN_MODULE';
}
function buildWindowsNativeSystemApi(ffi: unknown): WindowsNativeSystemApi | null {
  try {
    if (ffi === null || (typeof ffi !== 'object' && typeof ffi !== 'function')) return null;
    const dlopen = (ffi as { readonly dlopen?: unknown }).dlopen;
    if (typeof dlopen !== 'function') return null;
    const loaded = (dlopen as WindowsFfiModule['dlopen']).call(ffi, 'kernel32.dll', {
      GetFileAttributesW: { arguments: ['buffer'], return: 'uint32' },
      GetSystemDirectoryW: { arguments: ['buffer', 'uint32'], return: 'uint32' },
    });
    if (loaded === null || typeof loaded !== 'object') return null;
    const getFileAttributes = loaded.functions?.GetFileAttributesW;
    const getSystemDirectory = loaded.functions?.GetSystemDirectoryW;
    if (typeof getFileAttributes !== 'function' || typeof getSystemDirectory !== 'function') return null;
    const keepLibraryAlive = loaded.lib;
    return {
      fileAttributes(target) {
        void keepLibraryAlive;
        try {
          if (typeof target !== 'string' || target.length === 0 || target.includes('\0')) return null;
          if (!WINDOWS_DRIVE_QUALIFIED.test(target)) return null;
          if (target.split(/[\\/]/).includes('..')) return null;
          const buffer = Buffer.from(`${target}\0`, 'utf16le');
          const raw = getFileAttributes(buffer);
          if (typeof raw !== 'number' || !Number.isInteger(raw)) return null;
          const attributes = raw >>> 0;
          if (attributes === WINDOWS_INVALID_FILE_ATTRIBUTES) return null;
          return attributes;
        } catch {
          return null;
        }
      },
      systemDirectory() {
        void keepLibraryAlive;
        try {
          const capacity = 260;
          const buffer = Buffer.alloc(capacity * 2);
          const length = getSystemDirectory(buffer, capacity);
          if (typeof length !== 'number' || !Number.isInteger(length) || length <= 0 || length >= capacity) {
            return null;
          }
          const text = buffer.toString('utf16le', 0, length * 2);
          if (text.includes('\0')) return null;
          if (!WINDOWS_DRIVE_QUALIFIED.test(text)) return null;
          if (text.split(/[\\/]/).includes('..')) return null;
          const resolved = path.win32.resolve(text);
          if (!WINDOWS_DRIVE_QUALIFIED.test(resolved)) return null;
          return resolved;
        } catch {
          return null;
        }
      },
    };
  } catch {
    return null;
  }
}
function loadWindowsNativeSystemApi(loadFfiModule?: () => unknown): WindowsNativeSystemApiLoad {
  if (typeof loadFfiModule === 'function') {
    let ffi: unknown;
    try {
      ffi = loadFfiModule();
    } catch (error) {
      return isUnknownBuiltinModuleError(error)
        ? { status: 'builtin-missing' }
        : { status: 'failed' };
    }
    const api = buildWindowsNativeSystemApi(ffi);
    return api ? { status: 'available', api } : { status: 'failed' };
  }
  if (cachedWindowsNativeSystemApiLoad !== undefined) return cachedWindowsNativeSystemApiLoad;
  let ffi: unknown;
  try {
    const requireHere = createRequire(__filename);
    ffi = requireHere('node:ffi');
  } catch (error) {
    cachedWindowsNativeSystemApiLoad = isUnknownBuiltinModuleError(error)
      ? { status: 'builtin-missing' }
      : { status: 'failed' };
    return cachedWindowsNativeSystemApiLoad;
  }
  const api = buildWindowsNativeSystemApi(ffi);
  cachedWindowsNativeSystemApiLoad = api ? { status: 'available', api } : { status: 'failed' };
  return cachedWindowsNativeSystemApiLoad;
}
function readIndependentWindowsSystemRoot(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    let resolved = fs.realpathSync.native(WINDOWS_GLOBAL_SYSTEM_ROOT);
    if (resolved.startsWith('\\\\?\\')) resolved = resolved.slice(4);
    if (!WINDOWS_DRIVE_QUALIFIED.test(resolved)) return null;
    if (resolved.split(/[\\/]/).includes('..')) return null;
    const root = path.win32.resolve(resolved);
    if (!WINDOWS_DRIVE_QUALIFIED.test(root)) return null;
    return normalizeWindowsDirectory(root);
  } catch {
    return null;
  }
}
function normalizeWindowsDirectory(target: string): string {
  const resolved = path.win32.resolve(target);
  const parsed = path.win32.parse(resolved);
  if (resolved.length <= parsed.root.length) return parsed.root;
  return resolved.replace(/[\\/]+$/, '');
}
function windowsPathsEqual(left: string, right: string): boolean {
  return normalizeWindowsDirectory(left).toLowerCase() === normalizeWindowsDirectory(right).toLowerCase();
}
/**
 * Resolves the Windows PowerShell executable from a validated drive-qualified
 * SystemRoot/WINDIR, walking every component without links or reparse points
 * and requiring the resolved path to equal the lexical path. Any missing,
 * relative or invalid root fails closed (`null`).
 *
 * Before the first PowerShell launch this resolver also requires:
 * - independent system-directory provenance: the startup root and System32
 *   directory must match both the NT kernel object namespace `\SystemRoot`
 *   canonical path and Win32 `GetSystemDirectoryW`;
 * - a native `FILE_ATTRIBUTE_REPARSE_POINT` check of every system path
 *   component through Win32 `GetFileAttributesW` (via `node:ffi`), failing
 *   closed when the native check is unavailable or reports an error.
 *
 * On a supported Node runtime without the `node:ffi` built-in (Node 22),
 * `require('node:ffi')` fails with `ERR_UNKNOWN_BUILTIN_MODULE`; only in that
 * exact case does the resolver fall back to the strict `GLOBALROOT`
 * canonical-root equality plus `lstat`/no-link and `realpath` equality checks
 * above. Every other native load or attribute failure stays fail-closed.
 *
 * Callers that spawn PowerShell must use `windowsSystemChildEnvironment` so
 * the backend environment is never inherited.
 */
export function resolveTrustedWindowsPowerShell(
  env: NodeJS.ProcessEnv = process.env,
  options: WindowsPowerShellTrustOptions = {},
): { readonly path: string; readonly systemRoot: string } | null {
  if (process.platform !== 'win32') return null;
  const rawRoot = typeof env.SystemRoot === 'string' && env.SystemRoot.length > 0
    ? env.SystemRoot
    : typeof env.WINDIR === 'string' ? env.WINDIR : '';
  if (!WINDOWS_DRIVE_QUALIFIED.test(rawRoot)) return null;
  if (rawRoot.split(/[\\/]/).includes('..')) return null;
  const root = path.win32.resolve(rawRoot);
  if (!WINDOWS_DRIVE_QUALIFIED.test(root)) return null;
  const readSystemRoot = options.systemRoot ?? readIndependentWindowsSystemRoot;
  const independentRoot = readSystemRoot();
  if (typeof independentRoot !== 'string' || !WINDOWS_DRIVE_QUALIFIED.test(independentRoot)) return null;
  if (!windowsPathsEqual(root, independentRoot)) return null;
  let nativeLoad: WindowsNativeSystemApiLoad | null = null;
  const loadNative = (): WindowsNativeSystemApiLoad => {
    if (nativeLoad === null) nativeLoad = loadWindowsNativeSystemApi(options.loadFfiModule);
    return nativeLoad;
  };
  let readAttributes: ((target: string) => number | null) | null = null;
  if (typeof options.fileAttributes === 'function') {
    readAttributes = options.fileAttributes;
  } else {
    const load = loadNative();
    if (load.status === 'failed') return null;
    if (load.status === 'available') readAttributes = load.api.fileAttributes;
  }
  let readSystemDirectory: (() => string | null) | null = null;
  if (typeof options.systemDirectory === 'function') {
    readSystemDirectory = options.systemDirectory;
  } else {
    const load = loadNative();
    if (load.status === 'failed') return null;
    if (load.status === 'available') readSystemDirectory = load.api.systemDirectory;
  }
  if (readSystemDirectory !== null) {
    const independentSystemDirectory = readSystemDirectory();
    if (typeof independentSystemDirectory !== 'string'
      || !WINDOWS_DRIVE_QUALIFIED.test(independentSystemDirectory)) return null;
    const expectedSystemDirectory = path.win32.join(independentRoot, 'System32');
    if (!windowsPathsEqual(independentSystemDirectory, expectedSystemDirectory)) return null;
  }
  const candidate = path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!WINDOWS_DRIVE_QUALIFIED.test(candidate)) return null;
  const parsed = path.win32.parse(candidate);
  const segments = candidate.slice(parsed.root.length).split(path.win32.sep).filter(Boolean);
  const components = [parsed.root];
  let componentPath = parsed.root;
  for (const segment of segments) {
    componentPath = path.win32.join(componentPath, segment);
    components.push(componentPath);
  }
  if (readAttributes !== null) {
    for (const component of components) {
      const attributes = readAttributes(component);
      if (attributes === null || !Number.isInteger(attributes)) return null;
      if ((attributes & WINDOWS_FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return null;
    }
  }
  try {
    let stats = fs.lstatSync(parsed.root);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return null;
    let current = parsed.root;
    for (const segment of segments) {
      current = path.win32.join(current, segment);
      stats = fs.lstatSync(current);
      if (stats.isSymbolicLink()) return null;
      if (current === candidate) {
        if (!stats.isFile()) return null;
      } else if (!stats.isDirectory()) {
        return null;
      }
    }
    const real = fs.realpathSync.native
      ? fs.realpathSync.native(candidate)
      : fs.realpathSync(candidate);
    if (real.toLowerCase() !== path.win32.resolve(candidate).toLowerCase()) return null;
  } catch {
    return null;
  }
  return { path: candidate, systemRoot: normalizeWindowsDirectory(root) };
}
export function resolveTrustedDiskProbePowerShell(
  env: NodeJS.ProcessEnv = process.env,
  options: WindowsPowerShellTrustOptions = {},
): string | null {
  return resolveTrustedWindowsPowerShell(env, options)?.path ?? null;
}
const WINDOWS_SYSTEM_MODULE_PATH = [
  '$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules',
  '$env:SystemRoot\\System32',
].join(';');
/**
 * Builds the minimal child environment for a trusted Windows system process
 * (disk probe / reparse probe). No backend environment keys are inherited.
 * `PSModulePath` is restricted to the system module directories so per-user
 * module directories can never be injected through the child environment.
 */
export function windowsSystemChildEnvironment(
  systemRoot: string,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const system32 = path.win32.join(systemRoot, 'System32');
  return {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    SystemDrive: systemRoot.slice(0, 2),
    ComSpec: path.win32.join(system32, 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PSModulePath: [
      path.win32.join(system32, 'WindowsPowerShell', 'v1.0', 'Modules'),
      system32,
    ].join(';'),
    PATH: [
      system32,
      systemRoot,
      path.win32.join(system32, 'Wbem'),
      path.win32.join(system32, 'WindowsPowerShell', 'v1.0'),
    ].join(';'),
    ...extra,
  };
}
interface ReparseProbeCall {
  readonly file: string;
  readonly args: string[];
  readonly options: { env: NodeJS.ProcessEnv; encoding: 'utf8'; timeout: number; windowsHide: true };
}
/** The one PowerShell call that answers for `paths`, or `null` when it cannot be made safely. */
function reparseProbeCall(
  paths: readonly string[],
  options: WindowsPowerShellTrustOptions,
): ReparseProbeCall | null {
  if (process.platform !== 'win32') return null;
  if (!Array.isArray(paths) || paths.length === 0) return null;
  for (const entry of paths) {
    if (typeof entry !== 'string' || entry.length === 0) return null;
    if (!WINDOWS_DRIVE_QUALIFIED.test(entry)) return null;
    if (entry.split(/[\\/]/).includes('..')) return null;
  }
  const trusted = resolveTrustedWindowsPowerShell(process.env, options);
  if (!trusted) return null;
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$env:PSModulePath = "${WINDOWS_SYSTEM_MODULE_PATH}"`,
    '$paths = Microsoft.PowerShell.Utility\\ConvertFrom-Json $env:OABC_REPARSE_PROBE_PATHS',
    'foreach ($p in $paths) {',
    '  if ([string]::IsNullOrWhiteSpace($p)) { Microsoft.PowerShell.Utility\\Write-Output "1"; continue }',
    '  try {',
    '    $a = [System.IO.File]::GetAttributes($p)',
    '    if (($a -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { Microsoft.PowerShell.Utility\\Write-Output "1" } else { Microsoft.PowerShell.Utility\\Write-Output "0" }',
    '  } catch { Microsoft.PowerShell.Utility\\Write-Output "1" }',
    '}',
  ].join('; ');
  return {
    file: trusted.path,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    options: {
      env: windowsSystemChildEnvironment(trusted.systemRoot, { OABC_REPARSE_PROBE_PATHS: JSON.stringify(paths) }),
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    },
  };
}
/** One `0` (clean) or `1` line per path; anything else means no verdict at all. */
function parseReparseProbeOutput(output: string, count: number): boolean[] | null {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length !== count) return null;
  const verdicts: boolean[] = [];
  for (const line of lines) {
    if (line === '0') verdicts.push(true);
    else if (line === '1') verdicts.push(false);
    else return null;
  }
  return verdicts;
}
/**
 * Probes Windows `FILE_ATTRIBUTE_REPARSE_POINT` for every supplied local path
 * with the trusted, sanitized PowerShell executable. Returns one boolean per
 * path (`true` means the path positively has no ReparsePoint attribute) or
 * `null` when the probe cannot be performed safely (missing/invalid trusted
 * PowerShell, invalid path list, spawn failure, timeout or malformed output).
 * Callers must treat `null` and `false` as fail-closed.
 */
export function probeWindowsReparsePoints(
  paths: readonly string[],
  options: WindowsPowerShellTrustOptions = {},
): boolean[] | null {
  const call = reparseProbeCall(paths, options);
  if (!call) return null;
  try {
    const output = execFileSync(call.file, call.args, { ...call.options, stdio: ['ignore', 'pipe', 'ignore'] });
    return parseReparseProbeOutput(String(output), paths.length);
  } catch {
    return null;
  }
}
/**
 * The same probe with the same fail-closed answers, without stopping the
 * server while PowerShell starts. Use it wherever the caller can wait.
 */
export function probeWindowsReparsePointsAsync(
  paths: readonly string[],
  options: WindowsPowerShellTrustOptions = {},
): Promise<boolean[] | null> {
  const call = reparseProbeCall(paths, options);
  if (!call) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = execFile(call.file, call.args, call.options, (error, stdout) => {
        resolve(error ? null : parseReparseProbeOutput(String(stdout), paths.length));
      });
      // Windows PowerShell can wait on an open stdin pipe.
      child.stdin?.end();
    } catch {
      resolve(null);
    }
  });
}
export function windowsPathsContainNoReparsePoints(paths: readonly string[]): boolean {
  if (process.platform !== 'win32') return true;
  const verdicts = probeWindowsReparsePoints(paths);
  return verdicts !== null && verdicts.every((clean) => clean);
}
function diskProbeEnvironment(systemRoot: string, letters: readonly string[]): NodeJS.ProcessEnv {
  return windowsSystemChildEnvironment(systemRoot, { ORCA_LETTERS: letters.join(',') });
}
const WINDOWS_UINT32_MAX = 0xffffffff;
const VIRTUAL_DISK_MARKERS = [
  'VHD', 'VHDX', 'VIRTUAL', 'VIRTUALBOX', 'VBOX', 'VMWARE', 'MSFT',
  'FILEBACKED', 'SPACES', 'STORAGESPACE', 'RAID', 'HYPERV', 'QEMU', 'XEN',
  'PARALLELS', 'VDI', 'VMDK',
] as const;
function hasVirtualDiskMarker(values: readonly string[]): boolean {
  for (const value of values) {
    const compact = value.toUpperCase().replace(/[^A-Z0-9]+/g, '');
    for (const marker of VIRTUAL_DISK_MARKERS) {
      if (compact.includes(marker)) return true;
    }
  }
  return false;
}
// Extended evidence shape (11 pipe-separated columns):
// `L=diskNumber|busType|uniqueId|wmiModel|wmiManufacturer|wmiSerial|wmiPnp|`
// `wmiInterface|storagePresent|storageModel|storageManufacturer`
// The legacy three-field shape is rejected: every accepted record must carry
// WMI model/manufacturer/serial/PNP/interface evidence, and Get-Disk rows must
// carry model evidence when present.
function parseDiskProbeOutput(stdout: string, letters: readonly string[]): Map<string, DiskProbeRecord> | null {
  const expected = new Set(letters);
  if (expected.size !== letters.length || expected.size === 0) return null;
  let text = String(stdout).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  if (text.length === 0) return null;
  const records = new Map<string, DiskProbeRecord>();
  for (const line of text.split('\n')) {
    if (line.length === 0 || DISK_PROBE_CONTROL_CHARS.test(line)) return null;
    const parts = line.split('|');
    if (parts.length !== 11) return null;
    const head = /^([A-Z])=(0|[1-9]\d*)$/.exec(parts[0]);
    if (!head) return null;
    const letter = head[1];
    if (!expected.has(letter) || records.has(letter)) return null;
    const diskNumber = Number(head[2]);
    if (!Number.isSafeInteger(diskNumber) || diskNumber < 0 || diskNumber > WINDOWS_UINT32_MAX) return null;
    const busType = parts[1].trim().replace(/\s+/g, ' ').toUpperCase();
    if (!PHYSICAL_DISK_BUS_TYPES.has(busType)) return null;
    const uniqueId = parts[2].trim();
    const wmiModel = parts[3].trim();
    const wmiManufacturer = parts[4].trim();
    const wmiSerial = parts[5].trim();
    const wmiPnp = parts[6].trim();
    const wmiInterface = parts[7].trim();
    const storagePresent = parts[8].trim();
    const storageModel = parts[9].trim();
    const storageManufacturer = parts[10].trim();
    if (!uniqueId || !wmiModel || !wmiManufacturer || !wmiSerial || !wmiPnp || !wmiInterface) return null;
    if (storagePresent !== '0' && storagePresent !== '1') return null;
    if (storagePresent === '1') {
      if (!storageModel) return null;
    } else if (storageModel || storageManufacturer) {
      return null;
    }
    if (hasVirtualDiskMarker([
      busType, uniqueId, wmiModel, wmiManufacturer, wmiSerial, wmiPnp, wmiInterface,
      storageModel, storageManufacturer,
    ])) return null;
    records.set(letter, { diskNumber, busType, uniqueId });
  }
  if (records.size !== expected.size) return null;
  for (const letter of expected) if (!records.has(letter)) return null;
  return records;
}
function lookupDiskRecords(letters: readonly string[]): Promise<Map<string, DiskProbeRecord> | null> {
  const trusted = resolveTrustedWindowsPowerShell();
  if (!trusted) return Promise.resolve(null);
  const powershell = trusted.path;
  const systemRoot = trusted.systemRoot;
  const script = [
    '$ErrorActionPreference = "Stop"',
    `$env:PSModulePath = "${WINDOWS_SYSTEM_MODULE_PATH}"`,
    'function Assert-SafeField {',
    '  param([object]$Value, [string]$Name)',
    '  if ($null -eq $Value) { return "" }',
    '  $text = [string]$Value',
    '  foreach ($ch in $text.ToCharArray()) {',
    '    $code = [uint16]$ch',
    '    if ($code -lt 32 -or ($code -ge 127 -and $code -le 159) -or $ch -eq "|") { throw "invalid $Name" }',
    '  }',
    '  return $text.Trim()',
    '}',
    'function Get-UInt32Number {',
    '  param([object]$Value, [string]$Name)',
    '  if ($null -eq $Value) { throw "missing $Name" }',
    '  $text = ([string]$Value).Trim()',
    '  if ($text -notmatch "^[0-9]+$") { throw "invalid $Name" }',
    '  $number = [uint64]$text',
    '  if ($number -gt 4294967295) { throw "invalid $Name" }',
    '  return $number',
    '}',
    '$letters = @($env:ORCA_LETTERS.Split(",") | Microsoft.PowerShell.Core\\Where-Object { $_ })',
    '$wanted = @{}',
    'foreach ($l in $letters) { $wanted[$l.ToUpperInvariant()] = $true }',
    '$indexByLetter = @{}',
    'foreach ($rel in @(CimCmdlets\\Get-CimInstance -ClassName Win32_LogicalDiskToPartition)) {',
    '  $dev = Assert-SafeField $rel.Dependent.DeviceID "dependent device id"',
    '  if ($dev -notmatch "^([A-Za-z]):$") { continue }',
    '  $letter = $Matches[1].ToUpperInvariant()',
    '  if (-not $wanted.ContainsKey($letter)) { continue }',
    '  $ante = Assert-SafeField $rel.Antecedent.DeviceID "antecedent device id"',
    '  if ($ante -notmatch "^Disk #([0-9]+), Partition #([0-9]+)$") { throw "invalid partition reference" }',
    '  $diskText = $Matches[1]',
    '  $partitionText = $Matches[2]',
    '  $diskNumber = Get-UInt32Number $diskText "disk number"',
    '  $partitionNumber = Get-UInt32Number $partitionText "partition index"',
    '  if ($indexByLetter.ContainsKey($letter)) {',
    '    if ($indexByLetter[$letter] -ne $diskNumber) { throw "ambiguous disk mapping" }',
    '  } else {',
    '    $indexByLetter[$letter] = $diskNumber',
    '  }',
    '}',
    '$wmiDisks = @{}',
    'foreach ($d in @(CimCmdlets\\Get-CimInstance -ClassName Win32_DiskDrive)) {',
    '  $n = Get-UInt32Number $d.Index "disk index"',
    '  if ($wmiDisks.ContainsKey($n)) { throw "duplicate disk index" }',
    '  $wmiDisks[$n] = $d',
    '}',
    '$disksByNumber = @{}',
    'foreach ($d in @(Storage\\Get-Disk -ErrorAction Stop)) {',
    '  $n = Get-UInt32Number $d.Number "storage disk number"',
    '  if ($disksByNumber.ContainsKey($n)) { throw "duplicate storage disk number" }',
    '  $disksByNumber[$n] = $d',
    '}',
    'foreach ($letter in $letters) {',
    '  $key = $letter.ToUpperInvariant()',
    '  if (-not $indexByLetter.ContainsKey($key)) { throw "missing disk mapping" }',
    '  $diskNumber = $indexByLetter[$key]',
    '  if (-not $wmiDisks.ContainsKey($diskNumber)) { throw "missing disk record" }',
    '  $wmi = $wmiDisks[$diskNumber]',
    '  $wmiModel = Assert-SafeField $wmi.Model "wmi model"',
    '  $wmiManufacturer = Assert-SafeField $wmi.Manufacturer "wmi manufacturer"',
    '  $wmiSerial = Assert-SafeField $wmi.SerialNumber "wmi serial"',
    '  $wmiPnp = Assert-SafeField $wmi.PNPDeviceID "wmi pnp"',
    '  $wmiInterface = Assert-SafeField $wmi.InterfaceType "wmi interface"',
    '  $storagePresent = 0',
    '  $busType = ""',
    '  $uniqueId = ""',
    '  $storageModel = ""',
    '  $storageManufacturer = ""',
    '  if ($disksByNumber.ContainsKey($diskNumber)) {',
    '    $storagePresent = 1',
    '    $storage = $disksByNumber[$diskNumber]',
    '    $busType = Assert-SafeField $storage.BusType "storage bus type"',
    '    $uniqueId = Assert-SafeField $storage.UniqueId "storage unique id"',
    '    $storageModel = Assert-SafeField $storage.Model "storage model"',
    '    $storageManufacturer = Assert-SafeField $storage.Manufacturer "storage manufacturer"',
    '    if (-not $busType) { throw "missing storage bus type" }',
    '    if (-not $uniqueId) { throw "missing storage unique id" }',
    '  } else {',
    '    $busType = $wmiInterface',
    '    if ($wmiPnp) { $uniqueId = $wmiPnp } elseif ($wmiSerial) { $uniqueId = $wmiSerial }',
    '  }',
    '  "$key=$diskNumber|$busType|$uniqueId|$wmiModel|$wmiManufacturer|$wmiSerial|$wmiPnp|$wmiInterface|$storagePresent|$storageModel|$storageManufacturer"',
    '}',
  ].join('\n');
  const args = ['-NoProfile', '-NonInteractive', '-Command', script];
  const options = {
    env: diskProbeEnvironment(systemRoot, letters),
    encoding: 'utf8' as const,
    timeout: SAME_DISK_DEADLINE_MS,
    windowsHide: true,
  };
  return new Promise((resolve) => {
    execFile(powershell, args, options, (error, stdout) => {
      if (error) return resolve(null);
      resolve(parseDiskProbeOutput(String(stdout), letters));
    });
  });
}
type DiskSeparationOutcome = 'different' | 'same' | 'unavailable';
function defaultDiskSeparation(folder: string, botHomes: readonly string[]): Promise<DiskSeparationOutcome> {
  const folderVolume = volumeRootOf(folder);
  if (!folderVolume) return Promise.resolve('unavailable');
  const volumes = botHomes.map((botHome) => volumeRootOf(botHome));
  if (volumes.some((volume) => volume === null)) return Promise.resolve('unavailable');
  const botVolumes = volumes as string[];
  if (botVolumes.some((volume) => volume.toLowerCase() === folderVolume.toLowerCase())) {
    return Promise.resolve('same');
  }
  if (process.platform !== 'win32') return Promise.resolve('unavailable');
  const letters: string[] = [];
  for (const volume of [folderVolume, ...botVolumes]) {
    if (!/^[A-Za-z]:\\?$/.test(volume)) return Promise.resolve('unavailable');
    const letter = volume.slice(0, 1).toUpperCase();
    if (!letters.includes(letter)) letters.push(letter);
  }
  return lookupDiskRecords(letters).then((records) => {
    if (!records) return 'unavailable';
    const folderRecord = records.get(letters[0]);
    if (!folderRecord) return 'unavailable';
    const botRecords = botVolumes.map((volume) => records.get(volume.slice(0, 1).toUpperCase()));
    if (botRecords.some((record) => !record)) return 'unavailable';
    const folderId = folderRecord.uniqueId.toLowerCase();
    const sameBacking = botRecords.some((record) => record !== undefined
      && (record.diskNumber === folderRecord.diskNumber || record.uniqueId.toLowerCase() === folderId));
    return sameBacking ? 'same' : 'different';
  }).catch(() => 'unavailable');
}
function injectedDiskSeparation(folder: string, botHomes: readonly string[],
  probe: BackupSameDiskProbe): Promise<DiskSeparationOutcome> {
  return Promise.all(botHomes.map(async (botHome): Promise<DiskSeparationOutcome> => {
    try {
      const sameDisk = await probe(folder, botHome);
      if (sameDisk === true) return 'same';
      if (sameDisk === false) return 'different';
      return 'unavailable';
    } catch {
      return 'unavailable';
    }
  })).then((outcomes) => {
    if (outcomes.includes('same')) return 'same';
    if (outcomes.includes('unavailable')) return 'unavailable';
    return 'different';
  });
}
function withDiskProbeDeadline(task: Promise<DiskSeparationOutcome>): Promise<DiskSeparationOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('unavailable'), SAME_DISK_DEADLINE_MS);
    const finish = (value: DiskSeparationOutcome): void => {
      clearTimeout(timer);
      resolve(value);
    };
    task.then(finish, () => finish('unavailable'));
  });
}
async function diskSeparation(folder: string, botHomes: readonly string[],
  probe?: BackupSameDiskProbe): Promise<DiskSeparationOutcome> {
  if (botHomes.length === 0) return 'different';
  const task = typeof probe === 'function'
    ? injectedDiskSeparation(folder, botHomes, probe)
    : defaultDiskSeparation(folder, botHomes);
  return withDiskProbeDeadline(task);
}
/** Parses `backup.folder` from the machine-local settings document. */
export function backupFolderFromSettings(raw: unknown): BackupFolderSettingResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'settings-unreadable' };
  if (!Object.prototype.hasOwnProperty.call(raw, 'backup')) return { ok: false, reason: 'folder-unset' };
  const backup = raw.backup;
  if (backup === null || backup === undefined) return { ok: false, reason: 'folder-unset' };
  if (!isPlainObject(backup)) return { ok: false, reason: 'folder-invalid' };
  const folder = backup.folder;
  if (folder === null || folder === undefined) return { ok: false, reason: 'folder-unset' };
  if (typeof folder !== 'string' || folder.length === 0) return { ok: false, reason: 'folder-invalid' };
  return { ok: true, folder };
}
/** Reads the machine-local `<DATA_DIR>/settings.json` `backup.folder` value. */
export function readBackupFolderSetting(dataDir: string): BackupFolderSettingResult {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return { ok: false, reason: 'settings-unreadable' };
  const settingsPath = path.join(dataDir, 'settings.json');
  try {
    return backupFolderFromSettings(JSON.parse(readContainedFileSync(dataDir, settingsPath)) as unknown);
  } catch {
    return { ok: false, reason: 'settings-unreadable' };
  }
}
/** Validates the chosen folder without creating, deleting or modifying anything. */
export async function validateBackupFolder(options: ValidateBackupFolderOptions): Promise<BackupFolderValidationResult> {
  if (!options || typeof options !== 'object') return invalidFolder(null, 'invalid-input');
  const roots = withInstallCheckout(options.protectedRoots);
  const spelling = inspectLocalPathSpelling(options.folder);
  if (!spelling.ok) return invalidFolder(null, spelling.reason);
  const absolutePath = spelling.value.absolutePath;
  const chain = inspectDirectoryChain(absolutePath);
  if (!chain.ok) return invalidFolder(absolutePath, chain.reason);
  if (!chain.exists) {
    const parent = chain.nearest;
    const parentIdentity = directoryIdentity(parent);
    if (!parentIdentity) return invalidFolder(absolutePath, 'missing-parent');
    if (isWithinGitCheckout(absolutePath)) return checkoutRefused(absolutePath);
    const parentValidation = await validateBackupRoot({ root: parent, protectedRoots: roots });
    if (!parentValidation.ok) return invalidFolder(absolutePath, parentValidation.reason);
    const recheck = missingLocationRecheck(absolutePath, parent, parentIdentity);
    if (recheck) return recheck;
    return { ok: false, code: 'folder-missing', folder: absolutePath, parent, parentIdentity, warnings: [] };
  }
  if (isWithinGitCheckout(absolutePath)) return checkoutRefused(absolutePath);
  const folderIdentity = directoryIdentity(absolutePath);
  if (!folderIdentity) return invalidFolder(absolutePath, 'invalid-input');
  const validation = await validateBackupRoot({ root: absolutePath, protectedRoots: roots });
  if (!validation.ok) return invalidFolder(absolutePath, validation.reason);
  const changed = presentLocationRecheck(absolutePath, folderIdentity);
  if (changed) return changed;
  const separation = await diskSeparation(validation.capability.root, roots.botHomes, options.sameDiskProbe);
  const lateChange = presentLocationRecheck(absolutePath, folderIdentity);
  if (lateChange) return lateChange;
  if (separation === 'same') return samePhysicalDisk(absolutePath);
  if (separation === 'unavailable') return diskProbeUnavailable(absolutePath);
  return { ok: true, code: 'ok', folder: absolutePath, root: validation.capability.root,
    capability: validation.capability, warnings: [] };
}
/** Confirms a prior `folder-missing` validation and creates components only when confirmed. */
export async function confirmBackupFolderCreation(validation: BackupFolderValidationResult,
  options: Omit<CreateConfirmedBackupFolderOptions, 'folder'>): Promise<BackupFolderValidationResult> {
  if (validation.code !== 'folder-missing') return validation;
  if (!options || options.confirmCreate !== true) return validation;
  const { folder, parent, parentIdentity } = validation;
  const parentValidation = await validateBackupRoot({ root: parent, protectedRoots: withInstallCheckout(options.protectedRoots) });
  if (!parentValidation.ok) return invalidFolder(folder, parentValidation.reason);
  const recheck = missingLocationRecheck(folder, parent, parentIdentity);
  if (recheck) return recheck;
  const created = createMissingComponents(folder, parent, parentIdentity);
  if (created) return created;
  return validateBackupFolder({ folder, protectedRoots: options.protectedRoots, sameDiskProbe: options.sameDiskProbe });
}
export async function createConfirmedBackupFolder(
  options: CreateConfirmedBackupFolderOptions,
): Promise<BackupFolderValidationResult> {
  const validation = await validateBackupFolder(options);
  return confirmBackupFolderCreation(validation, options);
}
/** Reads and validates the configured folder for a write/run; failures are `folder-required`. */
export async function resolveBackupFolderForUse(options: ResolveBackupFolderOptions): Promise<BackupFolderUseResult> {
  if (!options || typeof options !== 'object') return { ok: false, code: 'folder-required', reason: 'invalid-input' };
  const setting = readBackupFolderSetting(options.dataDir);
  if (!setting.ok) return { ok: false, code: 'folder-required', reason: setting.reason };
  const validation = await validateBackupFolder({
    folder: setting.folder,
    protectedRoots: options.protectedRoots,
    sameDiskProbe: options.sameDiskProbe,
  });
  if (!validation.ok) return { ok: false, code: 'folder-required', reason: validation.code };
  return validation;
}

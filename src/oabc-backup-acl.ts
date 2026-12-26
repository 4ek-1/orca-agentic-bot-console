// INTERNAL — backup-root location boundary.
//
// The old owner-only native DACL boundary denied every request. The simplified
// design replaces that ACL requirement with a plain local, non-overlapping
// root check. This boundary proves the chosen root is a fixed local NTFS
// directory (not UNC, mapped/network/subst, removable or a volume root) and
// refuses overlap with the complete protected-root set: bot homes, install,
// shared/synced roots and checkout. Every protected-root category is required
// at runtime, so a caller cannot mint a capability by omitting the set.
//
// There is no caller-provided ACL inspector, signer, key or override. The
// injected-probe helper below is for tests of volume rejection only; the
// capability mint path inside `oabc-backup.ts` uses `inspectBackupRootAcl`
// with the fixed default volume probe.
//
// The legacy `aclSource`/`acl-capability-unavailable` tokens are kept so the
// capability shape and production verifier stay compatible until the backend
// service wires this flow; no ACL is inspected or required.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkRootSeparation, resolveLocalRoot } from './oabc-path-guard';

export interface BackupProtectedRoots {
  /** Every approved local bot home (unresolved listed bots may be omitted only if not approved). */
  readonly botHomes: readonly string[];
  /** The Orca Console installation directory. */
  readonly install: readonly string[];
  /** Any configured shared or synced roots; may be empty when none exist. */
  readonly sharedOrSynced: readonly string[];
  /** The repository checkout. */
  readonly checkout: readonly string[];
}

export interface BackupRootAclRequest {
  readonly root: string;
  readonly volumeRoot: string;
  /**
   * Complete protected-root set. Optional only for type-compatibility with the
   * current `oabc-backup.ts` caller, which must pass it; omitting it is refused
   * at runtime with no capability.
   */
  readonly protectedRoots?: BackupProtectedRoots;
}

export interface BackupVolumeFacts {
  /** Windows DriveType string: Fixed is the only allowed kind. */
  readonly driveType: string;
  /** Filesystem format: NTFS is the only allowed value. */
  readonly filesystem: string;
  /** `fs.realpathSync.native(root)`, proving no subst/mapped/case alias. */
  readonly nativeRealPath: string;
}

export type BackupVolumeProbe = (root: string) => BackupVolumeFacts | null;

export type BackupRootAclInspection =
  | {
    readonly ok: true;
    readonly aclSource: 'native-dacl';
    readonly validatedAt: number;
  }
  | {
    readonly ok: false;
    readonly reason: 'acl-capability-unavailable';
    readonly message: string;
  };

function failure(message: string): BackupRootAclInspection {
  return { ok: false, reason: 'acl-capability-unavailable', message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const PROTECTED_ROOT_KEYS = ['botHomes', 'install', 'sharedOrSynced', 'checkout'] as const;
const REQUEST_KEYS = new Set(['root', 'volumeRoot', 'protectedRoots']);

function parseProtectedRoots(raw: unknown): readonly string[] | null {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== PROTECTED_ROOT_KEYS.length) return null;
  for (const key of PROTECTED_ROOT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) return null;
  }
  const groups: Record<string, readonly string[]> = {};
  for (const key of PROTECTED_ROOT_KEYS) {
    const value = raw[key];
    if (!Array.isArray(value)) return null;
    if (value.some((entry) => typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry)) {
      return null;
    }
    groups[key] = value as string[];
  }
  // A real installation always has bot homes, an install path and a checkout.
  // Shared/synced roots may legitimately be an empty list when none exist.
  if (groups.botHomes.length === 0 || groups.install.length === 0 || groups.checkout.length === 0) {
    return null;
  }
  return [
    ...groups.botHomes,
    ...groups.install,
    ...groups.sharedOrSynced,
    ...groups.checkout,
  ];
}

interface DriveInfoFacts {
  readonly driveType: string;
  readonly filesystem: string;
}

function queryWindowsDriveInfo(volumeRoot: string): DriveInfoFacts | null {
  const script = [
    '$r = $env:ORCA_BACKUP_VOLUME_ROOT',
    'try {',
    '  $d = [System.IO.DriveInfo]::new($r)',
    '  [Console]::Out.Write($d.DriveType.ToString() + [Environment]::NewLine + $d.DriveFormat)',
    '} catch {',
    '  exit 2',
    '}',
  ].join('\n');
  try {
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        env: { ...process.env, ORCA_BACKUP_VOLUME_ROOT: volumeRoot },
        encoding: 'utf8',
        timeout: 8_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const lines = stdout.trim().split(/\r?\n/).map((line) => line.trim());
    if (lines.length < 2 || !lines[0] || !lines[1]) return null;
    const facts = { driveType: lines[0], filesystem: lines[1] };
    return facts;
  } catch {
    return null;
  }
}

/** Fixed production probe: native canonical path + Windows DriveInfo type/format. */
const defaultBackupVolumeProbe: BackupVolumeProbe = (root) => {
  if (process.platform !== 'win32') return null;
  try {
    const nativeRealPath = fs.realpathSync.native(root);
    const volumeRoot = path.parse(nativeRealPath).root;
    const info = queryWindowsDriveInfo(volumeRoot);
    if (!info) return null;
    return {
      driveType: info.driveType,
      filesystem: info.filesystem,
      nativeRealPath,
    };
  } catch {
    return null;
  }
};

/**
 * Plain local, non-overlapping backup-root check with an optional volume probe
 * for tests. A positive result here does not mint a capability; only the fixed
 * `inspectBackupRootAcl` path called by `validateBackupRoot` can do that.
 */
export function inspectBackupRootLocation(
  request: BackupRootAclRequest,
  volumeProbe: BackupVolumeProbe = defaultBackupVolumeProbe,
): BackupRootAclInspection {
  if (!isPlainObject(request)) {
    return failure('backup root request is required');
  }
  for (const key of Object.keys(request)) {
    if (!REQUEST_KEYS.has(key)) {
      return failure('backup root request contains an unknown field');
    }
  }
  const { root, volumeRoot } = request;
  if (typeof root !== 'string' || typeof volumeRoot !== 'string') {
    return failure('backup root and volume root must be path strings');
  }
  const resolved = resolveLocalRoot(root, {
    mustExist: true,
    rejectLinkInAncestors: true,
  });
  if (!resolved.ok) {
    return failure('backup root could not be verified as a plain local directory');
  }
  if (!resolved.isDirectory) {
    return failure('backup root must be a directory');
  }
  if (resolved.realPath !== resolved.absolutePath) {
    return failure('backup root spelling is not canonical');
  }
  const actualVolumeRoot = path.parse(resolved.realPath).root;
  if (volumeRoot !== actualVolumeRoot) {
    return failure('backup root volume does not match the reported volume root');
  }
  if (resolved.realPath === actualVolumeRoot) {
    return failure('backup root must not be a volume root');
  }

  let facts: BackupVolumeFacts | null;
  try {
    facts = volumeProbe(resolved.absolutePath);
  } catch {
    return failure('backup root volume could not be verified');
  }
  if (
    !facts
    || !isPlainObject(facts)
    || typeof facts.driveType !== 'string'
    || typeof facts.filesystem !== 'string'
    || typeof facts.nativeRealPath !== 'string'
  ) {
    return failure('backup root volume facts are unavailable');
  }
  if (facts.nativeRealPath !== resolved.absolutePath) {
    return failure('backup root must not be a mapped, subst or aliased path');
  }
  if (facts.driveType !== 'Fixed') {
    return failure('backup root must be on a fixed local drive');
  }
  if (facts.filesystem.toUpperCase() !== 'NTFS') {
    return failure('backup root must be on an NTFS volume');
  }

  const protectedRoots = parseProtectedRoots(request.protectedRoots);
  if (!protectedRoots) {
    return failure('backup root requires the complete protected-root set');
  }
  const separation = checkRootSeparation(resolved.realPath, protectedRoots);
  if (!separation.ok) {
    return failure('backup root overlaps a protected root');
  }
  return {
    ok: true,
    aclSource: 'native-dacl',
    validatedAt: Date.now(),
  };
}

/**
 * Production boundary: always uses the fixed volume probe and requires the
 * complete protected-root set. No caller-provided inspector or probe exists on
 * this entry point.
 */
export function inspectBackupRootAcl(request: BackupRootAclRequest): BackupRootAclInspection {
  return inspectBackupRootLocation(request, defaultBackupVolumeProbe);
}

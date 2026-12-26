// OABC B2 (a3a) bot write engine: markers, swap decision table and keep.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  BACKUP_MAX_FILE_BYTES,
  readStableTextFile,
  sha256Hex,
  type BackupManifest,
  type BackupRootCapability,
} from './oabc-backup';
import {
  resolveTrustedWindowsPowerShell,
  windowsPathsContainNoReparsePoints,
  windowsSystemChildEnvironment,
} from './oabc-backup-folder';
import { checkContainedPath, resolveLocalRoot, runGuardedIo } from './oabc-path-guard';
import { ensureOabcWriteDir, inspectOabcWriteDir } from './oabc-write';

export const OABC_MARKER_DIR_NAME = 'interrupted';
export const OABC_KEPT_DIR_NAME = '.oabc-kept';
export const OABC_STAGE_PREFIX = '.oabc-swap-stage-';
export const OABC_WRITE_DONE_TEXT = 'เขียนไฟล์เสร็จแล้ว';
export const OABC_WRITE_UNTOUCHED_TEXT = 'แอปไม่ได้เปลี่ยนไฟล์';
export const OABC_WRITE_SHARING_TEXT = 'โปรแกรมอื่นกำลังใช้ไฟล์อยู่ แอปไม่ได้เปลี่ยนไฟล์ กรุณาลองใหม่';
export const OABC_WRITE_CONFLICT_TEXT = 'ยืนยันผลไม่ได้ ตรวจตำแหน่งไฟล์ด้านล่างก่อนเลือกกู้';
export const OABC_WRITE_INTERRUPTED_TEXT = 'เขียนไฟล์ค้าง เลือกกู้จากสำเนาที่ระบุ เลือกสำเนาอื่น หรือเก็บไฟล์ตามที่เป็นอยู่ได้';
export const OABC_WRITE_PATH_UNSUPPORTED_TEXT = 'พาธไฟล์นี้ยาวหรือมีอักขระที่ตัวช่วยเขียนไฟล์ไม่รองรับ แอปไม่ได้เปลี่ยนไฟล์';
export const OABC_WRITE_FOLDER_REQUIRED_TEXT = 'ยังไม่ได้เลือกโฟลเดอร์สำรองที่ใช้ได้ แอปไม่ได้เปลี่ยนไฟล์';
export const OABC_WRITE_HELPER_UNAVAILABLE_TEXT = 'ตัวช่วยเขียนไฟล์ (swap helper) ไม่พร้อมใช้งาน แอปไม่ได้เปลี่ยนไฟล์';
const OABC_BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
const OABC_MARKER_BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const OABC_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const OABC_KEPT_KEY_PATTERN = /^([fm])(0|[1-9][0-9]*)$/;
const OABC_KEPT_FILE_PATTERN = /^(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.part$/;
const OABC_SUPERSCRIPT_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const OABC_H_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\\/:*?"<>|~]/;
const NODE_O_NOFOLLOW = (fs.constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW;
const OABC_MARKER_MAX_BYTES = 1024;
const OABC_HELPER_MAX_OUTPUT = 64 * 1024;
const OABC_HELPER_TIMEOUT_MS = 30_000;
const OABC_HELPER_PROBE_TIMEOUT_MS = 3_000;
export const OABC_SWAP_HELPER_PIN_ENV = 'ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256';
export const OABC_SWAP_HELPER_PIN_FILE_ENV = 'ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE';
export const OABC_SWAP_HELPER_PIN_FILE_NAME = 'oabc-swap-helper-pin.json';
/**
 * Optional strict install-boundary check. When set to `1`, the helper, every
 * ancestor directory, the pin manifest and every manifest ancestor must not be
 * writable by the current user, ANY group in the current token, or broad
 * groups, and owners must be privileged OS SIDs (Windows ACL/owner probe via
 * the trusted system PowerShell); non-Windows requires root-owned paths with
 * no write bits and fails closed. Unset/empty disables the check; any other
 * value fails closed. The shipped Windows installer uses `currentUser`
 * install mode under `%LOCALAPPDATA%`, which is writable by the same user, so
 * this strict mode is opt-in and expected to reject that layout until a
 * protected per-machine install exists.
 */
export const OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL_ENV =
  'ORCA_CONSOLE_OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL';
const OABC_HELPER_SHA256_HEX = /^[0-9a-fA-F]{64}$/;
const OABC_HELPER_MAX_PIN_BYTES = 512 * 1024 * 1024;
const OABC_PIN_MANIFEST_MAX_BYTES = 256 * 1024;
const OABC_WINDOWS_DRIVE_QUALIFIED = /^[A-Za-z]:[\\/]/;

export interface OabcExpectedLeafFile {
  readonly kind: 'file';
  readonly bytes: number;
  readonly sha256: string;
  readonly identity?: string;
}
export type OabcExpectedLeaf = { readonly kind: 'absent' } | OabcExpectedLeafFile;
export type OabcObservedLeaf =
  | { readonly kind: 'absent' }
  | { readonly kind: 'file'; readonly identity: string; readonly bytes: number; readonly sha256: string }
  | { readonly kind: 'other'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string };
export interface OabcMarker { readonly v: 1; readonly before: string }
export interface OabcCheckpointRef { readonly backupId: string; readonly manifestSha256: string }
export interface OabcCheckpointInfo extends OabcCheckpointRef {
  readonly filesCount: number;
  readonly missingOptionalCount: number;
}
export interface OabcMarkerHooks {
  readonly beforeMarkerRename?: () => void | Promise<void>;
  readonly afterMarkerPublish?: () => void | Promise<void>;
  readonly beforeMarkerUnlink?: () => void | Promise<void>;
}
export interface OabcBotWriteHooks extends OabcMarkerHooks {
  readonly afterStageFlushed?: (info: { readonly path: string; readonly reverse: boolean }) => void | Promise<void>;
  readonly beforeHelperCall?: (info: { readonly path: string; readonly reverse: boolean }) => void | Promise<void>;
  readonly afterHelperCall?: (info: { readonly path: string; readonly reverse: boolean }) => void | Promise<void>;
}

export interface OabcSwapHelperSwapRequest {
  readonly op: 'swap';
  readonly target: string;
  readonly stage: string;
  readonly kept: string;
}
export interface OabcSwapHelperMoveRequest {
  readonly op: 'move';
  readonly source: string;
  readonly destination: string;
}
export type OabcSwapHelperRequest = OabcSwapHelperSwapRequest | OabcSwapHelperMoveRequest;
export type OabcSwapHelperReply =
  | { readonly kind: 'called'; readonly raw: number; readonly last_error?: number | null }
  | { readonly kind: 'rejected'; readonly reason: string };
export type OabcSwapHelperRunner = (
  homeRoot: string,
  request: OabcSwapHelperRequest,
) => Promise<OabcSwapHelperReply | null>;
export type OabcDecision = 'done' | 'untouched' | 'conflict';
export interface OabcClassifyResult {
  readonly decision: OabcDecision;
  readonly reason: string;
  readonly locations: readonly string[];
}
export interface OabcObservedTriple {
  readonly t: OabcObservedLeaf;
  readonly s: OabcObservedLeaf;
  readonly k: OabcObservedLeaf;
}

export type OabcMarkerReadState =
  | { readonly status: 'absent' }
  | {
    readonly status: 'present';
    readonly botId: string;
    readonly fileName: string;
    readonly marker: OabcMarker;
    readonly checkpoint: OabcCheckpointRef;
  }
  | { readonly status: 'invalid-bot-id'; readonly error: string }
  | {
    readonly status: 'invalid' | 'unreadable' | 'unsafe';
    readonly botId: string;
    readonly fileName: string;
    readonly error: string;
  };
export type OabcMarkerListEntry =
  | {
    readonly status: 'present';
    readonly botId: string;
    readonly fileName: string;
    readonly marker: OabcMarker;
    readonly checkpoint: OabcCheckpointRef;
  }
  | {
    readonly status: 'invalid' | 'unreadable' | 'unsafe';
    readonly botId: string | null;
    readonly fileName: string;
    readonly error: string;
  };
export type OabcMarkerListResult =
  | { readonly ok: true; readonly markers: readonly OabcMarkerListEntry[] }
  | { readonly ok: false; readonly error: string };
export type OabcMarkerWriteResult =
  | { readonly ok: true; readonly marker: OabcMarker }
  | { readonly ok: false; readonly reason: string; readonly message: string };
export type OabcMarkerClearResult =
  | { readonly ok: true; readonly cleared: boolean }
  | { readonly ok: false; readonly reason: string; readonly message: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function isValidOabcHComponent(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0) return false;
  if (name.endsWith('.') || name.endsWith(' ')) return false;
  if (OABC_H_FORBIDDEN.test(name)) return false;
  const base = name.split('.')[0] ?? '';
  let normalized = '';
  for (const character of base) {
    const index = OABC_SUPERSCRIPT_DIGITS.indexOf(character);
    normalized += index >= 0 ? String(index) : character.toUpperCase();
  }
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(normalized)) return false;
  return true;
}
export function isValidOabcHRelativePath(relative: string): boolean {
  if (typeof relative !== 'string' || relative.length === 0) return false;
  if (Buffer.byteLength(relative, 'utf8') > 1024) return false;
  const parts = relative.split('/');
  if (parts.length > 64) return false;
  return parts.every(isValidOabcHComponent);
}
function isValidOabcMarkerBotId(botId: string): boolean {
  return typeof botId === 'string' && OABC_MARKER_BOT_ID_PATTERN.test(botId)
    && isValidOabcHComponent(`${botId}.json`) && isValidOabcHComponent(botId);
}
function isOabcCheckpointRef(value: unknown): value is OabcCheckpointRef {
  return isPlainRecord(value) && typeof value.backupId === 'string' && OABC_BACKUP_ID_PATTERN.test(value.backupId)
    && typeof value.manifestSha256 === 'string' && OABC_SHA256_PATTERN.test(value.manifestSha256);
}
export function isValidOabcCheckpointInfo(value: unknown): value is OabcCheckpointInfo {
  if (!isOabcCheckpointRef(value)) return false;
  const info = value as unknown as Record<string, unknown>;
  return Number.isSafeInteger(info.filesCount) && (info.filesCount as number) >= 0
    && Number.isSafeInteger(info.missingOptionalCount) && (info.missingOptionalCount as number) >= 0;
}
function botAbsolute(root: string, relative: string): string {
  return relative.length === 0 ? root : path.join(root, ...relative.split('/'));
}
function stageRelativeFor(target: string, token: string): string {
  const slash = target.lastIndexOf('/');
  const prefix = slash < 0 ? '' : target.slice(0, slash + 1);
  return `${prefix}${OABC_STAGE_PREFIX}${token}.part`;
}
export function oabcKeptTimeString(time: number): string {
  const value = Number.isFinite(time) ? Math.min(Math.max(0, Math.trunc(time)), 9_999_999_999_999) : 0;
  return String(value).padStart(13, '0');
}
export function oabcKeptRelativePath(checkpoint: string, key: string, time: number, uuid: string): string {
  return `${OABC_KEPT_DIR_NAME}/${checkpoint}/${key}/${oabcKeptTimeString(time)}-${uuid}.part`;
}
export interface OabcKeptPathParts {
  readonly checkpoint: string;
  readonly keyKind: 'f' | 'm';
  readonly index: number;
  readonly key: string;
  readonly time: number;
  readonly timeString: string;
  readonly uuid: string;
  readonly fileName: string;
  readonly relativePath: string;
}
export function parseOabcKeptRelativePath(relative: string): OabcKeptPathParts | null {
  if (typeof relative !== 'string' || relative.length === 0 || relative.includes('\\')) return null;
  const parts = relative.split('/');
  if (parts.length !== 4 || parts[0] !== OABC_KEPT_DIR_NAME) return null;
  const checkpoint = parts[1];
  const key = parts[2];
  const fileName = parts[3];
  if (!OABC_BACKUP_ID_PATTERN.test(checkpoint)) return null;
  const keyMatch = OABC_KEPT_KEY_PATTERN.exec(key);
  if (!keyMatch) return null;
  const index = Number(keyMatch[2]);
  if (!Number.isSafeInteger(index) || index < 0) return null;
  const fileMatch = OABC_KEPT_FILE_PATTERN.exec(fileName);
  if (!fileMatch) return null;
  return {
    checkpoint,
    keyKind: keyMatch[1] as 'f' | 'm',
    index,
    key,
    time: Number(fileMatch[1]),
    timeString: fileMatch[1],
    uuid: fileMatch[2],
    fileName,
    relativePath: parts.join('/'),
  };
}
export interface OabcManifestKey { readonly keyKind: 'f' | 'm'; readonly index: number; readonly key: string }
export function oabcManifestKeyForPath(
  manifest: Pick<BackupManifest, 'files' | 'missingOptional'>,
  botRelativePath: string,
): OabcManifestKey | null {
  const fileIndex = manifest.files.findIndex((entry) => entry.path === botRelativePath);
  if (fileIndex >= 0) return { keyKind: 'f', index: fileIndex, key: `f${fileIndex}` };
  const missingIndex = manifest.missingOptional.indexOf(botRelativePath);
  if (missingIndex >= 0) return { keyKind: 'm', index: missingIndex, key: `m${missingIndex}` };
  return null;
}
export function planOabcKeptPath(
  manifest: Pick<BackupManifest, 'backupId' | 'files' | 'missingOptional'>,
  botRelativePath: string,
  time: number,
  uuid: string,
): (OabcManifestKey & { readonly relativePath: string }) | null {
  const key = oabcManifestKeyForPath(manifest, botRelativePath);
  if (!key) return null;
  return { ...key, relativePath: oabcKeptRelativePath(manifest.backupId, key.key, time, uuid) };
}
export type OabcKeptResolveResult =
  | { readonly ok: true; readonly originalPath: string; readonly parts: OabcKeptPathParts }
  | { readonly ok: false; readonly reason: 'invalid-format' | 'checkpoint-mismatch' | 'unknown-reference' };
export function resolveOabcKeptPath(
  manifest: Pick<BackupManifest, 'backupId' | 'files' | 'missingOptional'>,
  relativePath: string,
): OabcKeptResolveResult {
  const parts = parseOabcKeptRelativePath(relativePath);
  if (!parts) return { ok: false, reason: 'invalid-format' };
  if (parts.checkpoint !== manifest.backupId) return { ok: false, reason: 'checkpoint-mismatch' };
  if (parts.keyKind === 'f') {
    const entry = manifest.files[parts.index];
    if (!entry) return { ok: false, reason: 'unknown-reference' };
    return { ok: true, originalPath: entry.path, parts };
  }
  const originalPath = manifest.missingOptional[parts.index];
  if (originalPath === undefined) return { ok: false, reason: 'unknown-reference' };
  return { ok: true, originalPath, parts };
}
export interface OabcPathPreflightOptions {
  readonly homeRoot: string;
  readonly paths: readonly string[];
  readonly backupId: string;
  readonly filesCount: number;
  readonly missingOptionalCount: number;
}
export type OabcPathPreflightResult =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly code: 'path-unsupported'; readonly reason: string };
export function preflightOabcWritePaths(options: OabcPathPreflightOptions): OabcPathPreflightResult {
  const rootResult = resolveLocalRoot(options.homeRoot, { mustExist: true, rejectLinkInAncestors: true });
  if (!rootResult.ok) return { ok: false, code: 'path-unsupported', reason: 'home-invalid' };
  const root = rootResult.realPath;
  if (!OABC_BACKUP_ID_PATTERN.test(options.backupId)) return { ok: false, code: 'path-unsupported', reason: 'backup-id' };
  if (!Number.isSafeInteger(options.filesCount) || options.filesCount < 0) {
    return { ok: false, code: 'path-unsupported', reason: 'count-invalid' };
  }
  if (!Number.isSafeInteger(options.missingOptionalCount) || options.missingOptionalCount < 0) {
    return { ok: false, code: 'path-unsupported', reason: 'count-invalid' };
  }
  const count = Math.max(options.filesCount, options.missingOptionalCount);
  const maxIndex = Math.max(0, count - 1);
  const longestKey = `f${maxIndex}`;
  const keptTime = '0000000000000';
  const keptUuid = '00000000-0000-0000-0000-000000000000';
  const stageToken = keptUuid;
  const stageName = `${OABC_STAGE_PREFIX}${stageToken}.part`;
  for (const relative of options.paths) {
    if (typeof relative !== 'string' || !isValidOabcHRelativePath(relative)) {
      return { ok: false, code: 'path-unsupported', reason: 'target-h-rules' };
    }
    if (botAbsolute(root, relative).length > 259) {
      return { ok: false, code: 'path-unsupported', reason: 'target-too-long' };
    }
    const stageRelative = stageRelativeFor(relative, stageToken);
    if (!isValidOabcHRelativePath(stageRelative)) {
      return { ok: false, code: 'path-unsupported', reason: 'stage-h-rules' };
    }
    if (botAbsolute(root, stageRelative).length > 259) {
      return { ok: false, code: 'path-unsupported', reason: 'stage-too-long' };
    }
    for (const key of [longestKey, `m${maxIndex}`]) {
      const keptRelative = oabcKeptRelativePath(options.backupId, key, Number(keptTime), keptUuid);
      if (!isValidOabcHRelativePath(keptRelative)) {
        return { ok: false, code: 'path-unsupported', reason: 'kept-h-rules' };
      }
      if (botAbsolute(root, keptRelative).length > 259) {
        return { ok: false, code: 'path-unsupported', reason: 'kept-too-long' };
      }
    }
  }
  return { ok: true, root };
}

function parseMarkerText(text: string): { marker: OabcMarker; checkpoint: OabcCheckpointRef } | null {
  if (text.length === 0 || Buffer.byteLength(text, 'utf8') > OABC_MARKER_MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isPlainRecord(raw) || Object.keys(raw).length !== 2 || raw.v !== 1 || typeof raw.before !== 'string') return null;
  const marker: OabcMarker = { v: 1, before: raw.before };
  if (text !== JSON.stringify(marker)) return null;
  const parts = raw.before.split(':');
  if (parts.length !== 2) return null;
  const checkpoint: OabcCheckpointRef = { backupId: parts[0], manifestSha256: parts[1] };
  if (!isOabcCheckpointRef(checkpoint)) return null;
  return { marker, checkpoint };
}
type OabcInterruptedDirState =
  | { readonly status: 'absent' | 'missing' }
  | { readonly status: 'present'; readonly dir: string }
  | { readonly status: 'unsafe' };
function inspectInterruptedDir(dataDir: string): OabcInterruptedDirState {
  const folder = inspectOabcWriteDir(dataDir);
  if (!folder.ok) return { status: 'unsafe' };
  if (!folder.exists) return { status: 'missing' };
  const interrupted = path.join(folder.writeDir, OABC_MARKER_DIR_NAME);
  const checked = checkContainedPath(interrupted, { approvedRoots: [folder.writeDir] });
  if (!checked.ok) return checked.reason === 'not-found' ? { status: 'absent' } : { status: 'unsafe' };
  if (!checked.isDirectory) return { status: 'unsafe' };
  return { status: 'present', dir: interrupted };
}
export async function readOabcMarker(dataDir: string, botId: string): Promise<OabcMarkerReadState> {
  if (typeof botId !== 'string' || !isValidOabcMarkerBotId(botId)) {
    return { status: 'invalid-bot-id', error: 'bot id is not valid for a marker file' };
  }
  const fileName = `${botId}.json`;
  const interrupted = inspectInterruptedDir(dataDir);
  if (interrupted.status === 'unsafe') return { status: 'unsafe', botId, fileName, error: 'oabc-write folder is not usable' };
  if (interrupted.status !== 'present') return { status: 'absent' };
  const markerPath = path.join(interrupted.dir, fileName);
  const guarded = checkContainedPath(markerPath, { approvedRoots: [interrupted.dir], allowMissingLeaf: true });
  if (!guarded.ok) return { status: 'unsafe', botId, fileName, error: 'marker path is not safe' };
  if (!guarded.exists) return { status: 'absent' };
  if (guarded.isDirectory) return { status: 'invalid', botId, fileName, error: 'marker is not a file' };
  const read = await readStableTextFile(markerPath, interrupted.dir);
  if (!read.ok) return { status: 'unreadable', botId, fileName, error: 'marker could not be read safely' };
  if (read.buffer.length > OABC_MARKER_MAX_BYTES) return { status: 'invalid', botId, fileName, error: 'marker is too large' };
  const parsed = parseMarkerText(read.text);
  if (!parsed) return { status: 'invalid', botId, fileName, error: 'marker is not valid' };
  return { status: 'present', botId, fileName, marker: parsed.marker, checkpoint: parsed.checkpoint };
}
export function oabcMarkerBlocksWrite(state: OabcMarkerReadState): boolean {
  return state.status !== 'absent';
}
export async function listOabcMarkers(dataDir: string): Promise<OabcMarkerListResult> {
  const interrupted = inspectInterruptedDir(dataDir);
  if (interrupted.status === 'unsafe') return { ok: false, error: 'oabc-write folder is not usable' };
  if (interrupted.status !== 'present') return { ok: true, markers: [] };
  let names: string[];
  try {
    names = await fsp.readdir(interrupted.dir);
  } catch {
    return { ok: false, error: 'marker folder could not be read' };
  }
  const entries: OabcMarkerListEntry[] = [];
  const candidates = names.filter((name) => !name.startsWith('.') && name.endsWith('.json')).sort();
  for (const fileName of candidates) {
    const base = fileName.slice(0, -'.json'.length);
    if (!isValidOabcMarkerBotId(base)) {
      entries.push({ status: 'invalid', botId: null, fileName, error: 'marker filename is not a valid bot id' });
      continue;
    }
    const state = await readOabcMarker(dataDir, base);
    if (state.status === 'present') {
      entries.push({ status: 'present', botId: base, fileName, marker: state.marker, checkpoint: state.checkpoint });
    } else if (state.status === 'absent') {
      continue;
    } else if (state.status === 'invalid-bot-id') {
      entries.push({ status: 'invalid', botId: null, fileName, error: state.error });
    } else {
      entries.push({ status: state.status, botId: base, fileName, error: state.error });
    }
  }
  return { ok: true, markers: entries };
}
async function ensureRelativeDirectory(
  root: string,
  segments: readonly string[],
): Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string }> {
  let current = root;
  for (const segment of segments) {
    if (!isValidOabcHComponent(segment)) return { ok: false, reason: 'invalid-component' };
    const next = path.join(current, segment);
    const pre = checkContainedPath(next, { approvedRoots: [root], allowMissingLeaf: true });
    if (!pre.ok) return { ok: false, reason: pre.reason };
    if (!pre.exists) {
      try {
        await runGuardedIo(next, { approvedRoots: [root], allowMissingLeaf: true }, async (validated) => {
          if (!validated.exists) await fsp.mkdir(validated.absolutePath);
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return { ok: false, reason: 'mkdir-failed' };
      }
    }
    const post = checkContainedPath(next, { approvedRoots: [root] });
    if (!post.ok || !post.isDirectory) return { ok: false, reason: 'not-directory' };
    current = next;
  }
  return { ok: true, path: current };
}
export async function writeOabcMarker(
  dataDir: string,
  botId: string,
  checkpoint: OabcCheckpointRef,
  hooks?: OabcMarkerHooks,
): Promise<OabcMarkerWriteResult> {
  if (typeof botId !== 'string' || !isValidOabcMarkerBotId(botId)) {
    return { ok: false, reason: 'invalid-bot-id', message: 'bot id is not valid for a marker file' };
  }
  if (!isOabcCheckpointRef(checkpoint)) {
    return { ok: false, reason: 'invalid-checkpoint', message: 'marker checkpoint reference is invalid' };
  }
  const folder = await ensureOabcWriteDir(dataDir);
  if (!folder.ok) return { ok: false, reason: 'write-dir-unavailable', message: 'oabc-write folder is not usable' };
  const interrupted = await ensureRelativeDirectory(folder.root, ['oabc-write', OABC_MARKER_DIR_NAME]);
  if (!interrupted.ok) return { ok: false, reason: 'write-dir-unavailable', message: 'marker folder is not usable' };
  const fileName = `${botId}.json`;
  const markerPath = path.join(interrupted.path, fileName);
  const existing = checkContainedPath(markerPath, { approvedRoots: [interrupted.path], allowMissingLeaf: true });
  if (!existing.ok) return { ok: false, reason: 'write-dir-unavailable', message: 'marker path is not safe' };
  if (existing.exists) return { ok: false, reason: 'marker-exists', message: 'an interrupted marker already exists' };
  const marker: OabcMarker = { v: 1, before: `${checkpoint.backupId}:${checkpoint.manifestSha256}` };
  const body = JSON.stringify(marker);
  const tempPath = path.join(interrupted.path, `.marker-${randomUUID()}.tmp`);
  const temp = checkContainedPath(tempPath, { approvedRoots: [interrupted.path], allowMissingLeaf: true });
  if (!temp.ok || temp.exists) return { ok: false, reason: 'marker-write-failed', message: 'marker temp path is not usable' };
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let renamed = false;
  try {
    handle = await fsp.open(tempPath, 'wx');
    await handle.writeFile(body, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await hooks?.beforeMarkerRename?.();
    const finalCheck = checkContainedPath(markerPath, { approvedRoots: [interrupted.path], allowMissingLeaf: true });
    if (!finalCheck.ok || finalCheck.exists) {
      return { ok: false, reason: finalCheck.ok ? 'marker-exists' : 'marker-write-failed', message: 'marker could not be published' };
    }
    await fsp.rename(tempPath, markerPath);
    renamed = true;
  } catch {
    return { ok: false, reason: 'marker-write-failed', message: 'marker could not be written' };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // handle already unusable; marker result is returned below
      }
    }
    if (!renamed) {
      try {
        await fsp.unlink(tempPath);
      } catch {
        // temp marker cleanup is best effort
      }
    }
  }
  await hooks?.afterMarkerPublish?.();
  return { ok: true, marker };
}
export async function clearOabcMarker(
  dataDir: string,
  botId: string,
  hooks?: OabcMarkerHooks,
): Promise<OabcMarkerClearResult> {
  if (typeof botId !== 'string' || !isValidOabcMarkerBotId(botId)) {
    return { ok: false, reason: 'invalid-bot-id', message: 'bot id is not valid for a marker file' };
  }
  const interrupted = inspectInterruptedDir(dataDir);
  if (interrupted.status === 'unsafe') {
    return { ok: false, reason: 'write-dir-unavailable', message: 'marker folder is not usable' };
  }
  if (interrupted.status !== 'present') return { ok: true, cleared: false };
  const markerPath = path.join(interrupted.dir, `${botId}.json`);
  const guarded = checkContainedPath(markerPath, { approvedRoots: [interrupted.dir], allowMissingLeaf: true });
  if (!guarded.ok) return { ok: false, reason: 'marker-unsafe', message: 'marker path is not safe' };
  if (!guarded.exists) return { ok: true, cleared: false };
  if (guarded.isDirectory) return { ok: false, reason: 'marker-unsafe', message: 'marker is not a file' };
  try {
    await runGuardedIo(markerPath, { approvedRoots: [interrupted.dir] }, async (validated) => {
      await hooks?.beforeMarkerUnlink?.();
      await fsp.unlink(validated.absolutePath);
    });
  } catch {
    return { ok: false, reason: 'marker-removal-failed', message: 'interrupted marker could not be removed' };
  }
  return { ok: true, cleared: true };
}

export type OabcSwapHelperFailureReason =
  | 'helper-missing' | 'helper-unsafe' | 'helper-not-runnable' | 'helper-unverified' | 'helper-unresponsive';
export type OabcSwapHelperResolution =
  | { readonly ok: true; readonly path: string; readonly source: 'env' | 'auto'; readonly checked: readonly string[] }
  | { readonly ok: false; readonly reason: 'helper-missing' | 'helper-unsafe' | 'helper-not-runnable'; readonly checked: readonly string[] };
export interface OabcPreparedSwapHelper {
  readonly path: string;
  readonly source: 'env' | 'auto';
}
export type OabcSwapHelperPreflightResult =
  | {
    readonly ok: true;
    readonly path: string | null;
    readonly source: 'env' | 'auto' | 'injected';
    readonly checked: readonly string[];
    readonly prepared: OabcPreparedSwapHelper | null;
  }
  | {
    readonly ok: false;
    readonly code: 'SWAP_HELPER_UNAVAILABLE';
    readonly reason: OabcSwapHelperFailureReason;
    readonly checked: readonly string[];
  };

function oabcSwapHelperAppRoot(): string {
  return path.resolve(__dirname, '..');
}

function oabcSwapHelperCandidatePaths(): string[] {
  // Only the trusted app/repo root derived from the compiled module location.
  // process.cwd() is caller-controlled and must never select an executable.
  const root = oabcSwapHelperAppRoot();
  const names = process.platform === 'win32' ? ['orca-console.exe'] : ['orca-console', 'orca-console.exe'];
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const tier of ['release', 'debug'] as const) {
    for (const name of names) {
      const candidate = path.join(root, 'src-tauri', 'target', tier, name);
      const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(candidate);
    }
  }
  return candidates;
}

function oabcPathAncestors(candidate: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  let current = path.resolve(candidate);
  for (let depth = 0; depth < 256; depth += 1) {
    const key = process.platform === 'win32' ? current.toLowerCase() : current;
    if (seen.has(key)) break;
    seen.add(key);
    paths.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return paths;
}

function verifyOabcSwapHelperNoLinksWindowsSync(candidate: string): boolean {
  if (process.platform !== 'win32') return true;
  // Reuses the drive-qualified, ancestor-checked PowerShell resolver spawned
  // with a minimal sanitized environment so backend env values are never
  // inherited. The system root still comes from the local startup environment
  // (see the Windows user-space trust-boundary note on the pin verifier).
  return windowsPathsContainNoReparsePoints(oabcPathAncestors(candidate));
}

type OabcSwapHelperCandidateFailure = 'helper-missing' | 'helper-unsafe' | 'helper-not-runnable';

/**
 * Fast path policy check (no PowerShell reparse probe): absolute drive-qualified
 * path, regular non-symlink leaf, non-symlink directory ancestors, canonical
 * realpath, Windows .exe/.com extension and executable access.
 */
function validateOabcSwapHelperBasicPath(candidate: string):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: OabcSwapHelperCandidateFailure } {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return { ok: false, reason: 'helper-missing' };
  }
  if (!path.isAbsolute(candidate)) return { ok: false, reason: 'helper-unsafe' };
  if (process.platform === 'win32' && !OABC_WINDOWS_DRIVE_QUALIFIED.test(candidate)) {
    return { ok: false, reason: 'helper-unsafe' };
  }
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'helper-missing' : 'helper-not-runnable' };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return { ok: false, reason: 'helper-unsafe' };
  for (const ancestor of oabcPathAncestors(candidate).slice(1)) {
    let ancestorStats: fs.Stats;
    try {
      ancestorStats = fs.lstatSync(ancestor);
    } catch {
      return { ok: false, reason: 'helper-unsafe' };
    }
    if (ancestorStats.isSymbolicLink() || !ancestorStats.isDirectory()) return { ok: false, reason: 'helper-unsafe' };
  }
  try {
    const real = fs.realpathSync(candidate);
    const expected = path.resolve(candidate);
    const same = process.platform === 'win32' ? real.toLowerCase() === expected.toLowerCase() : real === expected;
    if (!same) return { ok: false, reason: 'helper-unsafe' };
  } catch {
    return { ok: false, reason: 'helper-missing' };
  }
  if (process.platform === 'win32' && !/\.(exe|com)$/i.test(candidate)) {
    return { ok: false, reason: 'helper-not-runnable' };
  }
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
  } catch {
    return { ok: false, reason: 'helper-not-runnable' };
  }
  return { ok: true, path: candidate };
}

function validateOabcSwapHelperCandidate(candidate: string):
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: 'helper-missing' | 'helper-unsafe' | 'helper-not-runnable' } {
  const basic = validateOabcSwapHelperBasicPath(candidate);
  if (!basic.ok) return basic;
  if (!verifyOabcSwapHelperNoLinksWindowsSync(basic.path)) return { ok: false, reason: 'helper-unsafe' };
  return { ok: true, path: basic.path };
}

/**
 * Resolves the Windows swap helper executable path (path policy only). An
 * explicit `ORCA_CONSOLE_OABC_SWAP_HELPER` always wins; when it is unset and
 * the local P3 opt-in is active, the compiled workspace executable is
 * auto-resolved from the standard Tauri release/debug target paths.
 * Production callers use the pinned selection below, which also consults the
 * pin before committing to an auto-resolved candidate.
 */
export function resolveOabcSwapHelperPath(env: NodeJS.ProcessEnv = process.env): OabcSwapHelperResolution {
  const configured = env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    const candidate = configured.trim();
    const validated = validateOabcSwapHelperCandidate(candidate);
    return validated.ok
      ? { ok: true, path: validated.path, source: 'env', checked: [candidate] }
      : { ok: false, reason: validated.reason, checked: [candidate] };
  }
  const candidates = oabcSwapHelperCandidatePaths();
  if (env.OABC_ENABLE_P3_LOCAL === '1') {
    for (const candidate of candidates) {
      const validated = validateOabcSwapHelperCandidate(candidate);
      if (validated.ok) {
        return { ok: true, path: validated.path, source: 'auto', checked: candidates };
      }
    }
  }
  return { ok: false, reason: 'helper-missing', checked: candidates };
}

interface OabcSwapHelperPinEntry {
  readonly name: string;
  readonly sha256: string;
}

function oabcSwapHelperPinManifestPath(env: NodeJS.ProcessEnv): string | null {
  const override = env[OABC_SWAP_HELPER_PIN_FILE_ENV];
  if (override !== undefined) {
    if (typeof override !== 'string') return null;
    const trimmed = override.trim();
    if (trimmed.length === 0 || !path.isAbsolute(trimmed)) return null;
    if (trimmed.split(/[\\/]/).includes('..')) return null;
    if (process.platform === 'win32' && !OABC_WINDOWS_DRIVE_QUALIFIED.test(trimmed)) return null;
    return path.resolve(trimmed);
  }
  return path.join(oabcSwapHelperAppRoot(), OABC_SWAP_HELPER_PIN_FILE_NAME);
}

function verifyOabcTrustedFileChainSync(target: string): boolean {
  if (!path.isAbsolute(target)) return false;
  if (target.split(/[\\/]/).includes('..')) return false;
  if (process.platform === 'win32' && !OABC_WINDOWS_DRIVE_QUALIFIED.test(target)) return false;
  try {
    const resolved = path.resolve(target);
    const parsed = path.parse(resolved);
    let current = parsed.root;
    let stats = fs.lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      stats = fs.lstatSync(current);
      if (stats.isSymbolicLink()) return false;
      const last = index === segments.length - 1;
      if (last) {
        if (!stats.isFile()) return false;
      } else if (!stats.isDirectory()) {
        return false;
      }
    }
    const real = fs.realpathSync(resolved);
    const same = process.platform === 'win32' ? real.toLowerCase() === resolved.toLowerCase() : real === resolved;
    if (!same) return false;
    if (process.platform === 'win32' && !verifyOabcSwapHelperNoLinksWindowsSync(resolved)) return false;
    return true;
  } catch {
    return false;
  }
}

function readOabcSwapHelperPinManifest(
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly pins: readonly OabcSwapHelperPinEntry[] } | { readonly ok: false } {
  const manifestPath = oabcSwapHelperPinManifestPath(env);
  if (!manifestPath) return { ok: false };
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(manifestPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { ok: true, pins: [] } : { ok: false };
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size > BigInt(OABC_PIN_MANIFEST_MAX_BYTES)) {
    return { ok: false };
  }
  if (!verifyOabcTrustedFileChainSync(manifestPath)) return { ok: false };
  let text: string;
  const flags = fs.constants.O_RDONLY | (NODE_O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(manifestPath, flags);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(OABC_PIN_MANIFEST_MAX_BYTES)
      || opened.dev !== before.dev || opened.ino !== before.ino
      || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) {
      return { ok: false };
    }
    const raw = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < raw.length) {
      const read = fs.readSync(fd, raw, offset, raw.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset !== raw.length) return { ok: false };
    const afterFd = fs.fstatSync(fd, { bigint: true });
    if (afterFd.dev !== opened.dev || afterFd.ino !== opened.ino
      || afterFd.size !== opened.size || afterFd.mtimeNs !== opened.mtimeNs) {
      return { ok: false };
    }
    const afterPath = fs.lstatSync(manifestPath, { bigint: true });
    if (afterPath.isSymbolicLink() || !afterPath.isFile()
      || afterPath.dev !== opened.dev || afterPath.ino !== opened.ino
      || afterPath.size !== opened.size || afterPath.mtimeNs !== opened.mtimeNs) {
      return { ok: false };
    }
    const real = fs.realpathSync(manifestPath);
    const expected = path.resolve(manifestPath);
    const same = process.platform === 'win32' ? real.toLowerCase() === expected.toLowerCase() : real === expected;
    if (!same) return { ok: false };
    text = raw.toString('utf8');
  } catch {
    return { ok: false };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* manifest fd already closed */ }
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false };
  }
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.helpers)) return { ok: false };
  const pins: OabcSwapHelperPinEntry[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.helpers) {
    if (!isPlainRecord(entry)) return { ok: false };
    const name = entry.name;
    const sha256 = entry.sha256;
    if (typeof name !== 'string' || name.length === 0 || name !== path.basename(name)) return { ok: false };
    if (typeof sha256 !== 'string' || !OABC_HELPER_SHA256_HEX.test(sha256)) return { ok: false };
    const key = process.platform === 'win32' ? name.toLowerCase() : name;
    // Duplicate basename entries are ambiguous trust anchors: fail closed,
    // matching scripts/oabc-swap-helper-pin.mjs duplicate checks.
    if (seen.has(key)) return { ok: false };
    seen.add(key);
    pins.push({ name, sha256: sha256.toLowerCase() });
  }
  return { ok: true, pins };
}

interface OabcOpenedSwapHelperFd {
  readonly path: string;
  readonly sha256: string;
  readonly fd: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

function closeOabcOpenedSwapHelper(opened: OabcOpenedSwapHelperFd): void {
  try {
    fs.closeSync(opened.fd);
  } catch {
    // descriptor already closed or unusable
  }
}

/**
 * Opens and hashes a candidate helper from one file descriptor: lstat -> open
 * (O_NOFOLLOW) -> fstat (regular file, identity matches lstat) -> read/hash
 * from that same fd -> fstat unchanged -> lstat and realpath identity still
 * match. On success the descriptor is left OPEN and returned so the launch
 * path can keep the verified handle across `spawn()` and re-check identity
 * immediately after process creation instead of closing before launch.
 * Returns null on any link, non-regular file, change, size overflow, or
 * redirect (closing the descriptor).
 */
function openAndHashOabcSwapHelperFromFd(candidate: string): OabcOpenedSwapHelperFd | null {
  if (!path.isAbsolute(candidate)) return null;
  if (process.platform === 'win32' && !OABC_WINDOWS_DRIVE_QUALIFIED.test(candidate)) return null;
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(candidate, { bigint: true });
  } catch {
    return null;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size > BigInt(OABC_HELPER_MAX_PIN_BYTES)) {
    return null;
  }
  const flags = fs.constants.O_RDONLY | (NODE_O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  let keepOpen = false;
  try {
    fd = fs.openSync(candidate, flags);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.isSymbolicLink() || opened.size > BigInt(OABC_HELPER_MAX_PIN_BYTES)) {
      return null;
    }
    if (opened.dev !== before.dev || opened.ino !== before.ino
      || opened.size !== before.size || opened.mtimeNs !== before.mtimeNs) {
      return null;
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0n;
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += BigInt(read);
      if (total > opened.size) return null;
      hash.update(chunk.subarray(0, read));
    }
    if (total !== opened.size) return null;
    const afterFd = fs.fstatSync(fd, { bigint: true });
    if (afterFd.dev !== opened.dev || afterFd.ino !== opened.ino
      || afterFd.size !== opened.size || afterFd.mtimeNs !== opened.mtimeNs) {
      return null;
    }
    const afterPath = fs.lstatSync(candidate, { bigint: true });
    if (afterPath.isSymbolicLink() || !afterPath.isFile()
      || afterPath.dev !== opened.dev || afterPath.ino !== opened.ino
      || afterPath.size !== opened.size || afterPath.mtimeNs !== opened.mtimeNs) {
      return null;
    }
    const real = fs.realpathSync(candidate);
    const expected = path.resolve(candidate);
    const same = process.platform === 'win32' ? real.toLowerCase() === expected.toLowerCase() : real === expected;
    if (!same) return null;
    keepOpen = true;
    return {
      path: candidate,
      sha256: hash.digest('hex'),
      fd,
      dev: opened.dev,
      ino: opened.ino,
      size: opened.size,
      mtimeNs: opened.mtimeNs,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined && !keepOpen) {
      try { fs.closeSync(fd); } catch { /* helper fd already closed */ }
    }
  }
}

/**
 * Re-checks, against still-open descriptor identity, that the pathname still
 * names the exact verified regular non-link file (leaf and ancestor path chain,
 * realpath, dev/ino/size/mtimeNs). Used immediately before launch (after slow
 * checks) and immediately after `spawn()` returns; it does not re-hash bytes
 * (the descriptor was hashed once and its metadata is retained).
 */
function openedOabcSwapHelperStillAtPath(opened: OabcOpenedSwapHelperFd): boolean {
  try {
    const current = fs.fstatSync(opened.fd, { bigint: true });
    if (!current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino
      || current.size !== opened.size || current.mtimeNs !== opened.mtimeNs) {
      return false;
    }
    const basic = validateOabcSwapHelperBasicPath(opened.path);
    if (!basic.ok) return false;
    const pathStats = fs.lstatSync(opened.path, { bigint: true });
    if (pathStats.isSymbolicLink() || !pathStats.isFile()
      || pathStats.dev !== opened.dev || pathStats.ino !== opened.ino
      || pathStats.size !== opened.size || pathStats.mtimeNs !== opened.mtimeNs) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

type OabcProtectedInstallEntry = {
  readonly path: string;
  readonly kind: 'file' | 'directory';
};

export interface OabcWindowsAclAceRecord {
  readonly sid: string;
  readonly allow: boolean;
  readonly inheritOnly: boolean;
  readonly rights: bigint;
}
export type OabcWindowsAclPathRecord =
  | { readonly ok: true; readonly ownerSid: string; readonly aces: readonly OabcWindowsAclAceRecord[] }
  | { readonly ok: false };
export interface OabcWindowsAclProbeResult {
  readonly userSid: string;
  readonly groupSids: readonly string[];
  readonly paths: readonly OabcWindowsAclPathRecord[];
}

const OABC_WINDOWS_SID_PATTERN = /^S-\d+(?:-\d+)+$/i;
const OABC_WINDOWS_PRIVILEGED_OWNER_SIDS = new Set([
  'S-1-5-18', // NT AUTHORITY\SYSTEM
  'S-1-5-32-544', // BUILTIN\Administrators
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', // NT SERVICE\TrustedInstaller
]);
const OABC_WINDOWS_BROAD_WRITE_SIDS = [
  'S-1-1-0', // Everyone
  'S-1-5-7', // Anonymous Logon
  'S-1-5-11', // Authenticated Users
  'S-1-5-32-545', // BUILTIN\Users
  'S-1-5-4', // INTERACTIVE
  'S-1-15-2-1', // ALL APPLICATION PACKAGES
  'S-1-15-2-2', // ALL RESTRICTED APPLICATION PACKAGES
] as const;
const OABC_WINDOWS_FILE_WRITE_MASK = 0x54000000n | 0x000D0000n | 0x00000156n;
// AppendData/AddSubdirectory (0x4) alone on an ancestor directory cannot
// replace an existing child entry (the child's own ACL is checked separately
// in the same chain); every other write/delete/ACL-change right still fails.
const OABC_WINDOWS_DIRECTORY_WRITE_MASK = OABC_WINDOWS_FILE_WRITE_MASK & ~0x4n;

/**
 * Collects every path that must be protected for the strict install boundary:
 * the helper and every ancestor up to the volume root, plus the pin manifest
 * and every ancestor when the manifest is the pin source (not when the
 * explicit SHA-256 env override is used).
 */
export function collectOabcProtectedInstallEntries(
  candidate: string,
  env: NodeJS.ProcessEnv,
): OabcProtectedInstallEntry[] {
  const entries: OabcProtectedInstallEntry[] = [];
  const seen = new Set<string>();
  const addChain = (target: string): void => {
    const chain = oabcPathAncestors(path.resolve(target));
    for (let index = 0; index < chain.length; index += 1) {
      const entryPath = chain[index] as string;
      const key = process.platform === 'win32' ? entryPath.toLowerCase() : entryPath;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ path: entryPath, kind: index === 0 ? 'file' : 'directory' });
    }
  };
  addChain(candidate);
  if (env[OABC_SWAP_HELPER_PIN_ENV] === undefined) {
    const manifestPath = oabcSwapHelperPinManifestPath(env);
    if (manifestPath) addChain(manifestPath);
  }
  return entries;
}

/**
 * Parses the line-oriented output of the trusted Windows PowerShell ACL probe
 * (IDENTITY / PATH / ACE records). Any malformed, missing, duplicate or
 * out-of-order record returns `null` (fail-closed).
 */
export function parseOabcWindowsAclProbeOutput(
  output: string,
  expectedPathCount: number,
): OabcWindowsAclProbeResult | null {
  if (typeof output !== 'string' || !Number.isSafeInteger(expectedPathCount) || expectedPathCount <= 0) {
    return null;
  }
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const identity = lines[0].split('|');
  if (identity.length !== 3 || identity[0] !== 'IDENTITY') return null;
  const userSid = identity[1];
  if (!OABC_WINDOWS_SID_PATTERN.test(userSid)) return null;
  const groupSids = identity[2].length === 0 ? [] : identity[2].split(',');
  if (!groupSids.every((sid) => OABC_WINDOWS_SID_PATTERN.test(sid))) return null;
  const paths: Array<{ ok: true; ownerSid: string; aces: OabcWindowsAclAceRecord[] } | { ok: false }> = [];
  let current: { ok: true; ownerSid: string; aces: OabcWindowsAclAceRecord[] } | null = null;
  let nextIndex = 0;
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const parts = lines[lineIndex].split('|');
    if (parts[0] === 'PATH') {
      if (parts.length !== 4 && parts.length !== 3) return null;
      if (parts[1] !== String(nextIndex) || nextIndex >= expectedPathCount) return null;
      if (parts[2] === 'OK') {
        if (parts.length !== 4 || !OABC_WINDOWS_SID_PATTERN.test(parts[3])) return null;
        const record = { ok: true as const, ownerSid: parts[3], aces: [] as OabcWindowsAclAceRecord[] };
        paths.push(record);
        current = record;
      } else if (parts[2] === 'ERR') {
        if (parts.length !== 3) return null;
        paths.push({ ok: false });
        current = null;
      } else {
        return null;
      }
      nextIndex += 1;
    } else if (parts[0] === 'ACE') {
      if (parts.length !== 6 || current === null || nextIndex === 0) return null;
      if (parts[1] !== String(nextIndex - 1)) return null;
      if (parts[2] !== '0' && parts[2] !== '1') return null;
      if (parts[3] !== '0' && parts[3] !== '1') return null;
      if (!/^-?\d+$/.test(parts[4]) || !OABC_WINDOWS_SID_PATTERN.test(parts[5])) return null;
      current.aces.push({
        sid: parts[5],
        allow: parts[2] === '1',
        inheritOnly: parts[3] === '1',
        rights: BigInt(parts[4]),
      });
    } else {
      return null;
    }
  }
  if (nextIndex !== expectedPathCount || paths.length !== expectedPathCount) return null;
  return { userSid, groupSids, paths };
}

/**
 * Evaluates the strict install boundary from one Windows ACL probe result:
 * every path's owner must be a privileged OS SID (SYSTEM, Administrators or
 * TrustedInstaller) and must not be the current user or an enabled group in
 * the current token, and no Allow ACE (excluding inherit-only ACEs that do not
 * apply to the object itself) may grant write/delete/ACL-change rights to the
 * current user, ANY group in the current token, or a broad group.
 */
export function evaluateOabcWindowsProtectedInstallProbe(
  probe: OabcWindowsAclProbeResult,
  kinds: readonly ('file' | 'directory')[],
): boolean {
  if (!probe || typeof probe !== 'object') return false;
  if (!Array.isArray(kinds) || kinds.length === 0) return false;
  if (typeof probe.userSid !== 'string' || !OABC_WINDOWS_SID_PATTERN.test(probe.userSid)) return false;
  if (!Array.isArray(probe.groupSids) || probe.groupSids.length === 0) return false;
  if (!probe.groupSids.every((sid) => typeof sid === 'string' && OABC_WINDOWS_SID_PATTERN.test(sid))) return false;
  if (!Array.isArray(probe.paths) || probe.paths.length !== kinds.length) return false;
  const tokenSids = new Set<string>([probe.userSid, ...probe.groupSids, ...OABC_WINDOWS_BROAD_WRITE_SIDS]);
  for (let index = 0; index < probe.paths.length; index += 1) {
    const entry = probe.paths[index];
    if (!entry || typeof entry !== 'object' || entry.ok !== true) return false;
    const ownerSid = entry.ownerSid;
    if (typeof ownerSid !== 'string' || !OABC_WINDOWS_SID_PATTERN.test(ownerSid)) return false;
    if (!OABC_WINDOWS_PRIVILEGED_OWNER_SIDS.has(ownerSid)) return false;
    if (ownerSid === probe.userSid) return false;
    if (probe.groupSids.includes(ownerSid)) return false;
    if (!Array.isArray(entry.aces)) return false;
    const kind = kinds[index];
    if (kind !== 'file' && kind !== 'directory') return false;
    const mask = kind === 'directory' ? OABC_WINDOWS_DIRECTORY_WRITE_MASK : OABC_WINDOWS_FILE_WRITE_MASK;
    for (const ace of entry.aces) {
      if (!ace || typeof ace !== 'object') return false;
      if (typeof ace.sid !== 'string' || !OABC_WINDOWS_SID_PATTERN.test(ace.sid)) return false;
      if (typeof ace.allow !== 'boolean' || typeof ace.inheritOnly !== 'boolean') return false;
      if (typeof ace.rights !== 'bigint') return false;
      if (!ace.allow || ace.inheritOnly) continue;
      if (tokenSids.has(ace.sid) && (ace.rights & mask) !== 0n) return false;
    }
  }
  return true;
}

/**
 * Builds the PowerShell body for the optional protected-install ACL/owner
 * probe. The script resets `$env:PSModulePath` to the system-only module
 * directories before any cmdlet runs and calls every cmdlet by its
 * module-qualified name so per-user module directories cannot supply a
 * replacement (same trust model as the disk/reparse probes in
 * `oabc-backup-folder.ts`).
 */
export function buildOabcWindowsAclProbeScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '$env:PSModulePath = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules;$env:SystemRoot\\System32"',
    '$paths = @()',
    'foreach ($entry in (Microsoft.PowerShell.Utility\\ConvertFrom-Json $env:OABC_ACL_PROBE_PATHS)) { $paths += [string]$entry }',
    '$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()',
    '$groups = @()',
    'foreach ($g in $id.Groups) { $groups += $g.Value }',
    'Microsoft.PowerShell.Utility\\Write-Output ("IDENTITY|" + $id.User.Value + "|" + ($groups -join ","))',
    'for ($i = 0; $i -lt $paths.Length; $i++) {',
    '  $p = $paths[$i]',
    '  if ([string]::IsNullOrWhiteSpace($p)) { Microsoft.PowerShell.Utility\\Write-Output ("PATH|" + $i + "|ERR"); continue }',
    '  try {',
    '    $acl = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $p',
    '    $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new([byte[]]$acl.GetSecurityDescriptorBinaryForm(), 0)',
    '    if ($null -eq $raw.DiscretionaryAcl) { throw "missing dacl" }',
    '    $owner = $raw.Owner.Value',
    '    $entries = @()',
    '    foreach ($ace in $raw.DiscretionaryAcl) {',
    '      $type = [int]$ace.AceType',
    '      $allow = "0"',
    '      $isDeny = ($type -eq 1 -or $type -eq 6 -or $type -eq 10 -or $type -eq 12)',
    '      if ($isDeny) { $allow = "0" } else { if ($type -eq 0 -or $type -eq 5 -or $type -eq 9 -or $type -eq 11) { $allow = "1" } else { throw "unsupported ace type" } }',
    '      $inheritOnly = "0"',
    '      $flags = [int]$ace.AceFlags',
    '      if (($flags -band 8) -ne 0) { $inheritOnly = "1" }',
    '      $sid = $ace.SecurityIdentifier.Value',
    '      $entries += ("ACE|" + $i + "|" + $allow + "|" + $inheritOnly + "|" + [string]([int64]$ace.AccessMask) + "|" + $sid)',
    '    }',
    '    Microsoft.PowerShell.Utility\\Write-Output ("PATH|" + $i + "|OK|" + $owner)',
    '    foreach ($entryLine in $entries) { Microsoft.PowerShell.Utility\\Write-Output $entryLine }',
    '  } catch { Microsoft.PowerShell.Utility\\Write-Output ("PATH|" + $i + "|ERR") }',
    '}',
  ].join('; ');
}

/**
 * Windows ACL/owner probe for the optional protected-install check. Spawns
 * the trusted system PowerShell with a minimal sanitized environment and
 * returns the parsed identity/token-groups/ACL records for every path, or
 * `null` when the probe cannot be performed safely (fail-closed).
 */
function probeWindowsWriteProtectedPaths(
  entries: readonly OabcProtectedInstallEntry[],
): OabcWindowsAclProbeResult | null {
  if (process.platform !== 'win32') return null;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const paths: string[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') return null;
    const entryPath = entry.path;
    if (typeof entryPath !== 'string' || entryPath.length === 0) return null;
    if (!OABC_WINDOWS_DRIVE_QUALIFIED.test(entryPath)) return null;
    if (entryPath.split(/[\\/]/).includes('..')) return null;
    paths.push(entryPath);
  }
  const trusted = resolveTrustedWindowsPowerShell();
  if (!trusted) return null;
  const script = buildOabcWindowsAclProbeScript();
  try {
    const output = execFileSync(trusted.path, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], {
      env: windowsSystemChildEnvironment(trusted.systemRoot, { OABC_ACL_PROBE_PATHS: JSON.stringify(paths) }),
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseOabcWindowsAclProbeOutput(String(output), entries.length);
  } catch {
    return null;
  }
}

/**
 * Non-Windows protected-install check: fail-closed POSIX permission check. A
 * path is accepted only when it is a regular file/directory with no link, is
 * owned by root (uid 0) and has no write bit for owner, group or other, and
 * the current uid is known and is not root; otherwise protection cannot be
 * verified and the check fails closed.
 */
function oabcPosixProtectedInstallIsProtected(entries: readonly OabcProtectedInstallEntry[]): boolean {
  if (typeof process.getuid !== 'function') return false;
  const currentUid = process.getuid();
  for (const entry of entries) {
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(entry.path);
    } catch {
      return false;
    }
    if (stats.isSymbolicLink()) return false;
    if (entry.kind === 'file' ? !stats.isFile() : !stats.isDirectory()) return false;
    if (!Number.isSafeInteger(stats.uid) || stats.uid !== 0 || stats.uid === currentUid) return false;
    if ((stats.mode & 0o222) !== 0) return false;
  }
  return true;
}

/**
 * Optional strict install-boundary policy. Disabled unless
 * `ORCA_CONSOLE_OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL` is exactly `1`; an
 * invalid non-empty value fails closed. Checks the helper and EVERY ancestor
 * up to the volume root, plus the pin manifest and every ancestor when the
 * manifest is the pin source: all Windows token groups and broad groups must
 * have no Allow write/delete/ACL-change ACE, owners must be privileged OS SIDs
 * (SYSTEM/Administrators/TrustedInstaller) and not the current user or an
 * enabled token group; on non-Windows, root-owned paths with no write bits are
 * required and protection that cannot be verified fails closed.
 */
function oabcSwapHelperInstallIsProtectedSync(
  candidate: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const policy = env[OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL_ENV];
  if (policy === undefined || policy === '') return true;
  if (policy !== '1') return false;
  const entries = collectOabcProtectedInstallEntries(candidate, env);
  if (entries.length === 0) return false;
  if (process.platform === 'win32') {
    const probe = probeWindowsWriteProtectedPaths(entries);
    if (probe === null) return false;
    return evaluateOabcWindowsProtectedInstallProbe(probe, entries.map((entry) => entry.kind));
  }
  return oabcPosixProtectedInstallIsProtected(entries);
}

function expectedOabcSwapHelperSha256(
  candidate: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const envPin = env[OABC_SWAP_HELPER_PIN_ENV];
  if (envPin !== undefined) {
    if (typeof envPin !== 'string') return null;
    const trimmed = envPin.trim();
    if (!OABC_HELPER_SHA256_HEX.test(trimmed)) return null;
    return trimmed.toLowerCase();
  }
  const manifest = readOabcSwapHelperPinManifest(env);
  if (!manifest.ok) return null;
  const name = path.basename(candidate);
  const matching = manifest.pins.filter((entry) => (
    process.platform === 'win32' ? entry.name.toLowerCase() === name.toLowerCase() : entry.name === name
  ));
  if (matching.length !== 1) return null;
  return matching[0].sha256;
}

/**
 * Enforces the swap-helper provenance policy: the helper bytes must match a
 * pinned SHA-256 from the release/build manifest (`oabc-swap-helper-pin.json`
 * at the app root, or `ORCA_CONSOLE_OABC_SWAP_HELPER_PIN_FILE`) or the explicit
 * build/test override `ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256`. Missing,
 * malformed, duplicate or mismatched pins fail closed, and the hash is read
 * from one opened file descriptor.
 *
 * Trust boundary (Windows user space / current-user install): the manifest,
 * the helper, and the pin environment override are local files/startup
 * environment values. The shipped NSIS installer uses `installMode:
 * currentUser` (`%LOCALAPPDATA%`), so a same-user process can modify the
 * manifest, replace the helper, or change the startup environment inside the
 * same user write boundary. True tamper resistance requires a protected
 * per-machine install directory and protected startup environment (for
 * example an HKLM/service/installer-owned manifest). The optional
 * `ORCA_CONSOLE_OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL=1` strict check
 * can reject writable install/manifest locations fail-closed, but it is off
 * by default because the currentUser layout is not protected.
 *
 * Launch boundary (Windows `CreateProcessW`): Node.js exposes no
 * spawn-by-handle API, so the helper is ultimately launched by pathname with
 * `CreateProcessW`. Verification is repeated as late as possible: the file is
 * hashed from one descriptor that is kept open across `spawn()`, Windows
 * reparse/ACL checks and pin comparison run before the final fast path/identity
 * check (the final pre-spawn check), and descriptor+path identity is
 * re-checked immediately after `spawn()` returns (killing the child on
 * mismatch; this post-spawn check can only detect a mismatch present when it
 * runs, not a swap that happens after `CreateProcessW` has selected the
 * image). A narrow pathname replacement window between the final pre-spawn
 * check and `CreateProcessW` selecting/loading the image during `spawn()`
 * remains possible for a same-user writer and cannot be fully closed in
 * Node.js without a native handle-based launch or OS image-identity proof.
 */
export function verifyOabcSwapHelperPin(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly sha256: string } | { readonly ok: false } {
  const expected = expectedOabcSwapHelperSha256(candidate, env);
  if (expected === null) return { ok: false };
  const opened = openAndHashOabcSwapHelperFromFd(candidate);
  if (opened === null) return { ok: false };
  try {
    if (opened.sha256 !== expected) return { ok: false };
    return { ok: true, sha256: opened.sha256 };
  } finally {
    closeOabcOpenedSwapHelper(opened);
  }
}

/**
 * Full launch verification that returns the still-open verified descriptor.
 * Ordering keeps slow steps before the final fast path check and reparse check
 * close to launch:
 *   1. fast path policy (non-link regular leaf/ancestors, canonical realpath,
 *      extension, executable access)
 *   2. open + hash from fd (descriptor kept open)
 *   3. Windows reparse-point chain probe
 *   4. pin resolution and SHA-256 comparison
 *   5. optional protected-install ACL check
 *   6. final descriptor/path identity re-check (sub-millisecond)
 * Callers must close the descriptor after the launch attempt and re-check
 * `openedOabcSwapHelperStillAtPath` immediately after `spawn()`.
 */
function openVerifiedOabcSwapHelperForLaunch(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly opened: OabcOpenedSwapHelperFd }
  | { readonly ok: false; readonly reason: OabcSwapHelperFailureReason } {
  const basic = validateOabcSwapHelperBasicPath(candidate);
  if (!basic.ok) return { ok: false, reason: basic.reason };
  const opened = openAndHashOabcSwapHelperFromFd(basic.path);
  if (opened === null) return { ok: false, reason: 'helper-unverified' };
  let handedOff = false;
  try {
    if (!verifyOabcSwapHelperNoLinksWindowsSync(opened.path)) return { ok: false, reason: 'helper-unsafe' };
    const expected = expectedOabcSwapHelperSha256(opened.path, env);
    if (expected === null || opened.sha256 !== expected) return { ok: false, reason: 'helper-unverified' };
    if (!oabcSwapHelperInstallIsProtectedSync(opened.path, env)) return { ok: false, reason: 'helper-unsafe' };
    if (!openedOabcSwapHelperStillAtPath(opened)) return { ok: false, reason: 'helper-unsafe' };
    handedOff = true;
    return { ok: true, opened };
  } finally {
    if (!handedOff) closeOabcOpenedSwapHelper(opened);
  }
}

/**
 * Full launch verification: path/ancestor/symlink/Windows-reparse policy plus
 * SHA-256 bound to one opened fd. Used for candidate selection, for prepared
 * transactions, and the spawn path uses the descriptor-holding variant above.
 */
function verifyOabcSwapHelperForLaunch(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly path: string; readonly sha256: string }
  | { readonly ok: false; readonly reason: OabcSwapHelperFailureReason } {
  const verified = openVerifiedOabcSwapHelperForLaunch(candidate, env);
  if (!verified.ok) return verified;
  try {
    return { ok: true, path: verified.opened.path, sha256: verified.opened.sha256 };
  } finally {
    closeOabcOpenedSwapHelper(verified.opened);
  }
}

/**
 * Auto-resolution candidate selection in order (`release`, then `debug`):
 * skip candidates that fail path trust OR pin verification and keep looking
 * for a later candidate that passes both. Fails closed with
 * `helper-unverified` when at least one path-valid candidate failed its pin
 * and no candidate matched.
 */
export function selectVerifiedOabcSwapHelperCandidate(
  candidates: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly path: string; readonly source: 'auto'; readonly checked: readonly string[] }
  | {
    readonly ok: false;
    readonly reason: 'helper-missing' | 'helper-unsafe' | 'helper-unverified';
    readonly checked: readonly string[];
  } {
  const checked = [...candidates];
  let sawUnverified = false;
  let sawUnsafe = false;
  for (const candidate of candidates) {
    const verified = verifyOabcSwapHelperForLaunch(candidate, env);
    if (verified.ok) {
      return { ok: true, path: verified.path, source: 'auto', checked };
    }
    if (verified.reason === 'helper-unverified') sawUnverified = true;
    else if (verified.reason === 'helper-unsafe') sawUnsafe = true;
  }
  return {
    ok: false,
    reason: sawUnsafe ? 'helper-unsafe' : sawUnverified ? 'helper-unverified' : 'helper-missing',
    checked,
  };
}

function resolveVerifiedOabcSwapHelperPath(
  env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly path: string; readonly source: 'env' | 'auto'; readonly checked: readonly string[] }
  | { readonly ok: false; readonly reason: OabcSwapHelperFailureReason; readonly checked: readonly string[] } {
  const configured = env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    const candidate = configured.trim();
    const verified = verifyOabcSwapHelperForLaunch(candidate, env);
    return verified.ok
      ? { ok: true, path: verified.path, source: 'env', checked: [candidate] }
      : { ok: false, reason: verified.reason, checked: [candidate] };
  }
  const candidates = oabcSwapHelperCandidatePaths();
  if (env.OABC_ENABLE_P3_LOCAL === '1') {
    return selectVerifiedOabcSwapHelperCandidate(candidates, env);
  }
  return { ok: false, reason: 'helper-missing', checked: candidates };
}

function parseOabcSwapHelperReplyOutput(output: string): OabcSwapHelperReply | null {
  const text = output.trim();
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (parsed.kind === 'rejected' && typeof parsed.reason === 'string') {
    return { kind: 'rejected', reason: parsed.reason };
  }
  if (parsed.kind === 'called' && typeof parsed.raw === 'number' && Number.isInteger(parsed.raw)
    && (parsed.last_error === undefined || parsed.last_error === null || Number.isInteger(parsed.last_error))) {
    return { kind: 'called', raw: parsed.raw, last_error: parsed.last_error as number | null | undefined };
  }
  return null;
}

function spawnOabcSwapHelper(
  helper: string,
  homeRoot: string,
  request: OabcSwapHelperRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OabcSwapHelperReply | null> {
  const verified = openVerifiedOabcSwapHelperForLaunch(helper, env);
  if (!verified.ok) return Promise.resolve(null);
  const opened = verified.opened;
  let descriptorClosed = false;
  const closeDescriptor = (): void => {
    if (descriptorClosed) return;
    descriptorClosed = true;
    closeOabcOpenedSwapHelper(opened);
  };
  return new Promise((resolve) => {
    try {
      let settled = false;
      let output = '';
      let child: ReturnType<typeof spawn> | null = null;
      let stdoutListener: ((chunk: string) => void) | null = null;
      const cleanup = (killChild: boolean): void => {
        clearTimeout(timer);
        if (child?.stdout && stdoutListener) {
          child.stdout.off('data', stdoutListener);
        }
        stdoutListener = null;
        if (killChild) {
          try { child?.kill(); } catch { /* child already gone */ }
          try { child?.stdin?.destroy(); } catch { /* stdin already closed */ }
          try { child?.stdout?.destroy(); } catch { /* stdout already closed */ }
        }
      };
      const finish = (reply: OabcSwapHelperReply | null, killChild = false): void => {
        if (settled) return;
        settled = true;
        cleanup(killChild);
        resolve(reply);
      };
      const timer = setTimeout(() => {
        finish(null, true);
      }, OABC_HELPER_TIMEOUT_MS);
      try {
        // Windows CreateProcessW launches by pathname (Node exposes no
        // spawn-by-handle API); the verified descriptor stays open across spawn
        // and is re-checked immediately after the process is created.
        child = spawn(opened.path, ['--oabc-file-swap', homeRoot], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      } catch {
        finish(null);
        return;
      }
      const stillVerified = openedOabcSwapHelperStillAtPath(opened);
      if (!stillVerified) {
        try { child.kill(); } catch { /* child already gone */ }
        try { child.stdin?.destroy(); } catch { /* stdin already closed */ }
        try { child.stdout?.destroy(); } catch { /* stdout already closed */ }
        finish(null);
        return;
      }
      child.stdout?.setEncoding('utf8');
      stdoutListener = (chunk: string) => {
        if (settled) return;
        if (output.length + chunk.length > OABC_HELPER_MAX_OUTPUT) {
          output = '';
          finish(null, true);
          return;
        }
        output += chunk;
      };
      child.stdout?.on('data', stdoutListener);
      child.on('error', () => finish(null));
      child.stdin?.on('error', () => undefined);
      child.on('close', () => {
        if (settled) return;
        finish(parseOabcSwapHelperReplyOutput(output));
      });
      try {
        child.stdin?.end(JSON.stringify(request));
      } catch {
        finish(null);
      }
    } finally {
      // Always release the verified descriptor after the synchronous spawn and
      // post-spawn identity check, including setup/spawn exceptions.
      closeDescriptor();
    }
  });
}

function preparedOabcSwapHelperRunner(prepared: OabcPreparedSwapHelper): OabcSwapHelperRunner {
  return (homeRoot, request) => spawnOabcSwapHelper(prepared.path, homeRoot, request);
}

/**
 * Bounded, non-mutating protocol probe: send malformed JSON so a compliant
 * helper rejects before touching the filesystem, and require one structured
 * swap-protocol JSON reply within the probe timeout.
 */
function probeOabcSwapHelperProtocol(
  helper: string,
  homeRoot: string,
  timeoutMs = OABC_HELPER_PROBE_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const verified = openVerifiedOabcSwapHelperForLaunch(helper, env);
  if (!verified.ok) return Promise.resolve(false);
  const opened = verified.opened;
  let descriptorClosed = false;
  const closeDescriptor = (): void => {
    if (descriptorClosed) return;
    descriptorClosed = true;
    closeOabcOpenedSwapHelper(opened);
  };
  return new Promise((resolve) => {
    try {
      let settled = false;
      let output = '';
      let child: ReturnType<typeof spawn> | null = null;
      let stdoutListener: ((chunk: string) => void) | null = null;
      const cleanup = (killChild: boolean): void => {
        clearTimeout(timer);
        if (child?.stdout && stdoutListener) {
          child.stdout.off('data', stdoutListener);
        }
        stdoutListener = null;
        if (killChild) {
          try { child?.kill(); } catch { /* child already gone */ }
          try { child?.stdin?.destroy(); } catch { /* stdin already closed */ }
          try { child?.stdout?.destroy(); } catch { /* stdout already closed */ }
        }
      };
      const finish = (ok: boolean, killChild = false): void => {
        if (settled) return;
        settled = true;
        cleanup(killChild);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        finish(false, true);
      }, timeoutMs);
      try {
        // Keep the verified descriptor open across the pathname launch and
        // re-check descriptor/path identity immediately after spawn.
        child = spawn(opened.path, ['--oabc-file-swap', homeRoot], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
      } catch {
        finish(false);
        return;
      }
      const stillVerified = openedOabcSwapHelperStillAtPath(opened);
      if (!stillVerified) {
        try { child.kill(); } catch { /* child already gone */ }
        try { child.stdin?.destroy(); } catch { /* stdin already closed */ }
        try { child.stdout?.destroy(); } catch { /* stdout already closed */ }
        finish(false);
        return;
      }
      child.stdout?.setEncoding('utf8');
      stdoutListener = (chunk: string) => {
        if (settled) return;
        if (output.length + chunk.length > OABC_HELPER_MAX_OUTPUT) {
          output = '';
          finish(false, true);
          return;
        }
        output += chunk;
      };
      child.stdout?.on('data', stdoutListener);
      child.on('error', () => finish(false));
      child.stdin?.on('error', () => undefined);
      child.on('close', () => {
        if (settled) return;
        finish(parseOabcSwapHelperReplyOutput(output) !== null);
      });
      try {
        child.stdin?.end('{"op":"__oabc_probe__"\n');
      } catch {
        finish(false);
      }
    } finally {
      // Always release the verified descriptor after the synchronous spawn and
      // post-spawn identity check, including setup/spawn exceptions.
      closeDescriptor();
    }
  });
}

/**
 * Fail-closed preflight for write confirm and interrupted recovery. Injected
 * test runners do not require the on-disk helper; the production helper must
 * be configured (or auto-resolved from the trusted app root), be a safe regular
 * executable without links/reparse points, and answer the swap protocol probe.
 */
export async function preflightOabcSwapHelper(options: {
  readonly runner?: OabcSwapHelperRunner;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeRoot?: string;
  readonly probeTimeoutMs?: number;
  /** Test-only probe override; production always spawns the resolved helper. */
  readonly protocolProbe?: (helper: string, homeRoot: string, timeoutMs: number) => Promise<boolean>;
} = {}): Promise<OabcSwapHelperPreflightResult> {
  if (options.runner && options.runner !== productionOabcSwapHelper) {
    return { ok: true, path: null, source: 'injected', checked: [], prepared: null };
  }
  const env = options.env ?? process.env;
  const resolved = resolveVerifiedOabcSwapHelperPath(env);
  if (!resolved.ok) {
    return { ok: false, code: 'SWAP_HELPER_UNAVAILABLE', reason: resolved.reason, checked: resolved.checked };
  }
  const homeRoot = options.homeRoot ?? oabcSwapHelperAppRoot();
  const probeTimeoutMs = options.probeTimeoutMs ?? OABC_HELPER_PROBE_TIMEOUT_MS;
  const probe = options.protocolProbe
    ? (helper: string, root: string, timeoutMs: number): Promise<boolean> => options.protocolProbe!(helper, root, timeoutMs)
    : (helper: string, root: string, timeoutMs: number): Promise<boolean> =>
      probeOabcSwapHelperProtocol(helper, root, timeoutMs, env);
  let responsive = false;
  try {
    responsive = await probe(resolved.path, homeRoot, probeTimeoutMs);
  } catch {
    responsive = false;
  }
  if (!responsive) {
    return {
      ok: false, code: 'SWAP_HELPER_UNAVAILABLE', reason: 'helper-unresponsive', checked: resolved.checked,
    };
  }
  return {
    ok: true,
    path: resolved.path,
    source: resolved.source,
    checked: resolved.checked,
    prepared: { path: resolved.path, source: resolved.source },
  };
}

// Internal production runner identity. The exported `runOabcSwapHelper` may be
// replaced by tests to inject a fake swap runner; internal preflight/default
// checks compare against this unexported reference so an injected runner is
// never mistaken for the production helper.
const productionOabcSwapHelper: OabcSwapHelperRunner = (homeRoot, request) => {
  const resolved = resolveVerifiedOabcSwapHelperPath();
  if (!resolved.ok) return Promise.resolve(null);
  return spawnOabcSwapHelper(resolved.path, homeRoot, request);
};
export const runOabcSwapHelper: OabcSwapHelperRunner = productionOabcSwapHelper;

function sameFileFingerprint(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs;
}
function sameObservedFile(left: OabcObservedLeaf, right: OabcObservedLeaf): boolean {
  return left.kind === 'file' && right.kind === 'file' && left.identity === right.identity
    && left.bytes === right.bytes && left.sha256 === right.sha256;
}
function observedMatchesExpectation(state: OabcObservedLeaf, expected: OabcExpectedLeaf): boolean {
  if (expected.kind === 'absent') return state.kind === 'absent';
  return state.kind === 'file' && state.bytes === expected.bytes && state.sha256 === expected.sha256
    && (expected.identity === undefined || state.identity === expected.identity);
}
function sameObservedLeaf(left: OabcObservedLeaf | undefined, right: OabcObservedLeaf | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  return left.kind === 'absent' || sameObservedFile(left, right);
}
interface OabcStableLeafFile {
  readonly kind: 'file';
  readonly identity: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly buffer: Buffer;
}
type OabcStableLeafIo =
  | OabcStableLeafFile
  | { readonly kind: 'absent' }
  | { readonly kind: 'other'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string };
async function readStableLeafIo(absolute: string): Promise<OabcStableLeafIo> {
  let before: fs.BigIntStats;
  try {
    before = await fsp.lstat(absolute, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unknown', reason: 'lstat-failed' };
  }
  if (before.isSymbolicLink()) return { kind: 'other', reason: 'link' };
  if (!before.isFile()) return { kind: 'other', reason: 'not-file' };
  if (before.nlink > 1n) return { kind: 'other', reason: 'hardlink' };
  if (before.size > BigInt(BACKUP_MAX_FILE_BYTES)) return { kind: 'other', reason: 'over-limit' };
  const flags = NODE_O_NOFOLLOW !== undefined ? (fs.constants.O_RDONLY | NODE_O_NOFOLLOW) : fs.constants.O_RDONLY;
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let buffer: Buffer;
  try {
    handle = await fsp.open(absolute, flags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink > 1n || !sameFileFingerprint(before, opened)) {
      return { kind: 'other', reason: 'changed-before-read' };
    }
    buffer = await handle.readFile();
    const afterRead = await handle.stat({ bigint: true });
    if (!sameFileFingerprint(opened, afterRead) || BigInt(buffer.length) !== opened.size) {
      return { kind: 'unknown', reason: 'changed-during-read' };
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ELOOP'
      ? { kind: 'other', reason: 'link' } : { kind: 'unknown', reason: 'read-failed' };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // read result already decided; close is best effort
      }
    }
  }
  if (buffer.length > BACKUP_MAX_FILE_BYTES) return { kind: 'other', reason: 'over-limit' };
  let after: fs.BigIntStats;
  try {
    after = await fsp.lstat(absolute, { bigint: true });
  } catch {
    return { kind: 'unknown', reason: 'changed-before-return' };
  }
  if (!sameFileFingerprint(before, after) || after.isSymbolicLink() || !after.isFile() || after.nlink > 1n) {
    return { kind: 'unknown', reason: 'changed-before-return' };
  }
  return { kind: 'file', identity: `${before.dev}:${before.ino}`, bytes: buffer.length, sha256: sha256Hex(buffer), buffer };
}
export async function readState(root: string, relative: string): Promise<OabcObservedLeaf> {
  if (typeof relative !== 'string' || relative.length === 0) return { kind: 'unknown', reason: 'invalid-path' };
  const absolute = botAbsolute(root, relative);
  const guarded = checkContainedPath(absolute, { approvedRoots: [root], allowMissingLeaf: true });
  if (!guarded.ok) return guarded.reason === 'not-found' ? { kind: 'absent' } : { kind: 'other', reason: guarded.reason };
  if (!guarded.exists || guarded.isDirectory) return guarded.exists ? { kind: 'other', reason: 'directory' } : { kind: 'absent' };
  const read = await readStableLeafIo(absolute);
  return read.kind === 'file' ? { kind: 'file', identity: read.identity, bytes: read.bytes, sha256: read.sha256 } : read;
}

export interface OabcClassifyEvent {
  readonly op: 'replace' | 'create' | 'move-out';
  readonly reply: OabcSwapHelperReply | null;
  readonly beforeT: OabcObservedLeaf;
  readonly beforeS: OabcObservedLeaf;
  readonly beforeK: OabcObservedLeaf;
  readonly afterT: OabcObservedLeaf;
  readonly afterS: OabcObservedLeaf;
  readonly afterK: OabcObservedLeaf;
  readonly names: readonly string[];
}
export function classify(event: OabcClassifyEvent): OabcClassifyResult {
  const { op, reply, beforeT, beforeS, beforeK, afterT, afterS, afterK } = event;
  const locations = [...new Set(event.names.filter((name) => name.length > 0))];
  const fail = (reason: string): OabcClassifyResult => ({ decision: 'conflict', reason, locations });
  const clean = (reason: string): OabcClassifyResult => ({ decision: 'untouched', reason, locations: [] });
  const absent = (leaf: OabcObservedLeaf): boolean => leaf.kind === 'absent';
  const done = op === 'replace'
    ? absent(afterS) && absent(beforeK) && sameObservedFile(afterT, beforeS) && sameObservedFile(afterK, beforeT)
    : op === 'create' ? absent(afterS) && absent(afterK) && absent(beforeT) && sameObservedFile(afterT, beforeS)
      : absent(afterT) && absent(afterS) && absent(beforeK) && sameObservedFile(afterK, beforeT);
  if (!reply) return fail('missing-reply');
  if (reply.kind === 'called' && reply.raw !== 0) {
    return done ? { decision: 'done', reason: 'proved', locations: [] } : fail('unproved-success');
  }
  const called = reply.kind === 'called';
  const code = called ? reply.last_error ?? null : null;
  if (called && op === 'replace' && code === 1177) return fail('error-1177');
  const intact = sameObservedFile(afterS, beforeS) && absent(afterK);
  const original = sameObservedFile(afterT, beforeT);
  const unchanged = called ? 'unchanged-layout' : 'rejected-before-mutation';
  if (op === 'replace') return intact && original ? clean(unchanged) : fail(called ? 'replace-error-unproved' : 'replace-rejected');
  if (op === 'create') {
    const foreign = afterT.kind === 'file' && beforeS.kind === 'file' && afterT.identity !== beforeS.identity;
    const occupied = called ? code === 80 || code === 183 : reply.kind === 'rejected' && reply.reason === 'occupied';
    if (intact && absent(afterT)) return clean(unchanged);
    if (intact && foreign && occupied) return clean(called ? 'occupied-no-replace' : 'occupied-pre-call');
    return fail(called ? 'create-error-unproved' : 'create-rejected');
  }
  const originalMoveOut = original && absent(afterS) && absent(afterK);
  return originalMoveOut ? clean(unchanged) : fail(called ? 'move-error-unproved' : 'move-rejected');
}

export interface OabcApplyOneOptions {
  readonly root: string;
  readonly kind: 'replace' | 'create' | 'move-out';
  readonly target: string;
  readonly stage?: string;
  readonly kept?: string;
  readonly payload?: OabcExpectedLeaf;
  readonly oldBaseline?: OabcExpectedLeaf;
  readonly runner: OabcSwapHelperRunner;
  readonly hooks?: OabcBotWriteHooks;
  readonly reverse?: boolean;
}
export interface OabcApplyOneResult extends OabcClassifyResult {
  readonly after?: OabcObservedTriple;
}
export async function applyOne(options: OabcApplyOneOptions): Promise<OabcApplyOneResult> {
  const { root, kind, target, stage, kept } = options;
  const names = [target, stage, kept].filter((v): v is string => Boolean(v));
  const beforeT = await readState(root, target);
  const beforeS: OabcObservedLeaf = stage ? await readState(root, stage) : { kind: 'absent' };
  const beforeK: OabcObservedLeaf = kept ? await readState(root, kept) : { kind: 'absent' };
  const leavesOk = (!options.payload || observedMatchesExpectation(beforeS, options.payload))
    && (!options.oldBaseline || observedMatchesExpectation(beforeT, options.oldBaseline));
  const keptOk = kind === 'replace' ? Boolean(stage && kept) && beforeK.kind === 'absent'
    : kind === 'create' ? Boolean(stage) && (kept ? beforeK.kind === 'absent' : true)
      : Boolean(kept) && beforeK.kind === 'absent';
  if (!leavesOk || !keptOk) return { decision: 'conflict', reason: 'precondition', locations: names };
  const request: OabcSwapHelperRequest = kind === 'replace' ? { op: 'swap', target, stage: stage!, kept: kept! }
    : kind === 'create' ? { op: 'move', source: stage!, destination: target } : { op: 'move', source: target, destination: kept! };
  await options.hooks?.beforeHelperCall?.({ path: target, reverse: options.reverse === true });
  let reply: OabcSwapHelperReply | null;
  try {
    reply = await options.runner(root, request);
  } catch {
    reply = null;
  }
  await options.hooks?.afterHelperCall?.({ path: target, reverse: options.reverse === true });
  const afterT = await readState(root, target);
  const afterS: OabcObservedLeaf = stage ? await readState(root, stage) : { kind: 'absent' };
  const afterK: OabcObservedLeaf = kept ? await readState(root, kept) : { kind: 'absent' };
  const result = classify({ op: kind, reply, beforeT, beforeS, beforeK, afterT, afterS, afterK, names });
  return { ...result, after: { t: afterT, s: afterS, k: afterK } };
}

export interface OabcEndExpectation {
  readonly path: string;
  readonly expect: 'absent' | 'present' | 'same';
  readonly bytes?: number;
  readonly sha256?: string;
  readonly identity?: string;
  readonly observed?: OabcObservedLeaf;
}
export interface OabcVerifyEndResult { readonly ok: boolean; readonly locations: readonly string[] }
export async function verifyEnd(root: string, expectations: readonly OabcEndExpectation[]): Promise<OabcVerifyEndResult> {
  const failed: string[] = [];
  for (const expectation of expectations) {
    const state = await readState(root, expectation.path);
    const ok = expectation.expect === 'absent' ? state.kind === 'absent'
      : expectation.expect === 'same' ? sameObservedLeaf(state, expectation.observed)
        : state.kind === 'file' && state.bytes === expectation.bytes && state.sha256 === expectation.sha256
          && (expectation.identity === undefined || state.identity === expectation.identity);
    if (!ok) failed.push(expectation.path);
  }
  return { ok: failed.length === 0, locations: failed };
}
export interface OabcPreparedReverse {
  readonly apply: OabcApplyOneOptions;
  readonly prepare?: () => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
}
export interface OabcReverseObservation {
  readonly item: OabcPreparedReverse;
  readonly after?: OabcObservedTriple;
}
export interface OabcReverseResult {
  readonly ok: boolean;
  readonly locations: readonly string[];
  readonly reason: string;
  readonly observed?: readonly OabcReverseObservation[];
}
export async function reverseCompleted(items: readonly OabcPreparedReverse[]): Promise<OabcReverseResult> {
  const observed: OabcReverseObservation[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.prepare) {
      const prepared = await item.prepare();
      if (!prepared.ok) return { ok: false, locations: [item.apply.target], reason: prepared.reason };
    }
    const result = await applyOne(item.apply);
    if (result.decision !== 'done') {
      const locations = [...new Set(result.locations.length > 0 ? result.locations : [item.apply.target])];
      return { ok: false, locations, reason: `reverse-${result.decision}` };
    }
    observed.push({ item, after: result.after });
  }
  return { ok: true, locations: [], reason: 'reversed', observed };
}

export type OabcWriteOutcomeCode = 'done' | 'untouched' | 'conflict' | 'folder-required' | 'path-unsupported' | 'busy' | 'helper-unavailable';
export interface OabcWriteOutcome {
  readonly code: OabcWriteOutcomeCode;
  readonly locations: readonly string[];
  readonly marker: OabcMarker | null;
  readonly text: string;
  readonly reason?: string;
  readonly warnings?: readonly string[];
}
export function writeOutcome(
  code: OabcWriteOutcomeCode,
  locations: readonly string[],
  marker: OabcMarker | null,
  text: string,
  reason?: string,
  warnings?: readonly string[],
): OabcWriteOutcome {
  return {
    code,
    locations,
    marker,
    text,
    ...(reason === undefined ? {} : { reason }),
    ...(warnings === undefined ? {} : { warnings }),
  };
}
function expectationForLeaf(pathName: string, state: OabcExpectedLeaf | OabcObservedLeaf): OabcEndExpectation | null {
  if (state.kind === 'absent') return { path: pathName, expect: 'absent' };
  if (state.kind !== 'file') return null;
  return { path: pathName, expect: 'present', bytes: state.bytes, sha256: state.sha256, identity: state.identity };
}
function layoutExpectations(entries: ReadonlyArray<readonly [string | undefined, OabcObservedLeaf]>): OabcEndExpectation[] | null {
  const output: OabcEndExpectation[] = [];
  for (const [name, state] of entries) {
    if (name === undefined) continue;
    const expectation = expectationForLeaf(name, state);
    if (!expectation) return null;
    output.push(expectation);
  }
  return output;
}
function layoutExpectationsForApply(apply: Pick<OabcApplyOneOptions, 'target' | 'stage' | 'kept'>,
  after: OabcObservedTriple | undefined): OabcEndExpectation[] | null {
  if (!after) return null;
  return layoutExpectations([[apply.target, after.t], [apply.stage, after.s], [apply.kept, after.k]]);
}
function untouchedLayoutExpectations(pathName: string, observed: OabcObservedLeaf, stage?: string, kept?: string):
  OabcEndExpectation[] | null {
  return layoutExpectations([[pathName, observed], [stage, { kind: 'absent' }], [kept, { kind: 'absent' }]]);
}
async function unlinkOwnedStage(root: string, stageRel: string): Promise<void> {
  try {
    await runGuardedIo(botAbsolute(root, stageRel), { approvedRoots: [root] }, async (validated) => {
      await fsp.unlink(validated.absolutePath);
    });
  } catch {
    // best effort cleanup of a stage this operation created
  }
}
async function writeOabcStage(
  root: string,
  stageRel: string,
  bytes: Buffer,
  hooks: OabcBotWriteHooks | undefined,
  reverse: boolean,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const absolute = botAbsolute(root, stageRel);
  const guarded = checkContainedPath(absolute, { approvedRoots: [root], allowMissingLeaf: true });
  if (!guarded.ok || guarded.exists) return { ok: false, reason: 'stage-path-unavailable' };
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let created = false;
  try {
    handle = await fsp.open(absolute, 'wx');
    created = true;
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // handle already closed or unusable
      }
    }
    if (created) await unlinkOwnedStage(root, stageRel);
    return { ok: false, reason: 'stage-write-failed' };
  }
  await hooks?.afterStageFlushed?.({ path: stageRel, reverse });
  const state = await readState(root, stageRel);
  if (state.kind !== 'file' || state.bytes !== bytes.length || state.sha256 !== sha256Hex(bytes)) {
    return { ok: false, reason: 'stage-verify-failed' };
  }
  return { ok: true };
}
async function cleanupOabcStage(root: string, stageRel: string, bytes: Buffer): Promise<void> {
  const state = await readState(root, stageRel);
  if (state.kind === 'file' && state.bytes === bytes.length && state.sha256 === sha256Hex(bytes)) {
    await unlinkOwnedStage(root, stageRel);
  }
}
async function ensureOabcKeptDirectory(
  root: string,
  checkpoint: string,
  key: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (!OABC_BACKUP_ID_PATTERN.test(checkpoint)) return { ok: false, reason: 'checkpoint-invalid' };
  if (!OABC_KEPT_KEY_PATTERN.test(key)) return { ok: false, reason: 'key-invalid' };
  const ensured = await ensureRelativeDirectory(root, [OABC_KEPT_DIR_NAME, checkpoint, key]);
  return ensured.ok ? { ok: true } : { ok: false, reason: ensured.reason };
}
async function readLeafBytesForKept(
  root: string,
  relative: string,
): Promise<{ ok: true; buffer: Buffer; state: OabcObservedLeaf } | { ok: false; reason: string }> {
  const absolute = botAbsolute(root, relative);
  const guarded = checkContainedPath(absolute, { approvedRoots: [root] });
  if (!guarded.ok || !guarded.exists || guarded.isDirectory) return { ok: false, reason: 'leaf-unavailable' };
  const read = await readStableLeafIo(absolute);
  if (read.kind !== 'file') return { ok: false, reason: read.kind === 'absent' ? 'leaf-unavailable' : read.reason };
  return {
    ok: true,
    buffer: read.buffer,
    state: { kind: 'file', identity: read.identity, bytes: read.bytes, sha256: read.sha256 },
  };
}

export interface OabcTransactionChange {
  readonly path: string;
  readonly action: 'write' | 'remove';
  readonly bytes: Buffer;
  readonly expectedCurrent: OabcExpectedLeaf;
  readonly checkpoint: OabcCheckpointInfo;
  readonly key: string;
}
export type OabcVerifyChangeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };
export type OabcVerifyChange = (change: OabcTransactionChange, index: number) => Promise<OabcVerifyChangeResult>;
export interface OabcTransactionOptions {
  readonly dataDir: string;
  readonly homeRoot: string;
  readonly botId: string;
  readonly markerMode: 'create' | 'preserve';
  readonly markerCheckpoint?: OabcCheckpointRef;
  readonly changes: readonly OabcTransactionChange[];
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly runner: OabcSwapHelperRunner;
  /** Prepared helper verified/probed by the caller before checkpoint publication. */
  readonly preparedHelper?: OabcPreparedSwapHelper | null;
  readonly hooks?: OabcBotWriteHooks;
  readonly verifyChange?: OabcVerifyChange;
}
export async function executeOabcWriteTransaction(options: OabcTransactionOptions): Promise<OabcWriteOutcome> {
  const now = options.now ?? Date.now;
  const uuid = options.uuid ?? randomUUID;
  const markerState = await readOabcMarker(options.dataDir, options.botId);
  if (markerState.status === 'invalid-bot-id') {
    return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'invalid-bot-id');
  }
  if (markerState.status === 'unsafe') {
    return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'marker-unsafe');
  }
  let marker: OabcMarker | null = markerState.status === 'present' ? markerState.marker : null;
  if (options.changes.length === 0) {
    return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, 'empty-change-set');
  }
  const groups = new Map<string, { info: OabcCheckpointInfo; paths: string[] }>();
  for (const change of options.changes) {
    if (!isValidOabcCheckpointInfo(change.checkpoint) || !OABC_KEPT_KEY_PATTERN.test(change.key)) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'invalid-change');
    }
    if (change.expectedCurrent.kind === 'file' && !change.expectedCurrent.identity) {
      return writeOutcome('conflict', [], marker, OABC_WRITE_CONFLICT_TEXT, 'precondition-identity');
    }
    const group = groups.get(change.checkpoint.backupId);
    if (group) {
      group.paths.push(change.path);
      group.info = {
        backupId: change.checkpoint.backupId,
        manifestSha256: change.checkpoint.manifestSha256,
        filesCount: Math.max(group.info.filesCount, change.checkpoint.filesCount),
        missingOptionalCount: Math.max(group.info.missingOptionalCount, change.checkpoint.missingOptionalCount),
      };
    } else {
      groups.set(change.checkpoint.backupId, {
        info: {
          backupId: change.checkpoint.backupId,
          manifestSha256: change.checkpoint.manifestSha256,
          filesCount: change.checkpoint.filesCount,
          missingOptionalCount: change.checkpoint.missingOptionalCount,
        },
        paths: [change.path],
      });
    }
  }
  let root = options.homeRoot;
  for (const group of groups.values()) {
    const preflight = preflightOabcWritePaths({
      homeRoot: options.homeRoot,
      paths: group.paths,
      backupId: group.info.backupId,
      filesCount: group.info.filesCount,
      missingOptionalCount: group.info.missingOptionalCount,
    });
    if (!preflight.ok) {
      return writeOutcome('path-unsupported', [], marker, OABC_WRITE_PATH_UNSUPPORTED_TEXT, preflight.reason);
    }
    root = preflight.root;
  }
  const productionRunner = !options.runner || options.runner === productionOabcSwapHelper;
  let effectiveRunner: OabcSwapHelperRunner = options.runner ?? productionOabcSwapHelper;
  if (productionRunner && options.preparedHelper) {
    effectiveRunner = preparedOabcSwapHelperRunner(options.preparedHelper);
  }
  const ensureHelperPrepared = async (): Promise<string | null> => {
    if (!productionRunner) return null;
    if (options.preparedHelper) {
      const verified = verifyOabcSwapHelperForLaunch(options.preparedHelper.path, process.env);
      if (!verified.ok) return verified.reason;
      effectiveRunner = preparedOabcSwapHelperRunner(options.preparedHelper);
      return null;
    }
    const helperPreflight = await preflightOabcSwapHelper({ runner: productionOabcSwapHelper, homeRoot: root });
    if (!helperPreflight.ok) return helperPreflight.reason;
    if (helperPreflight.prepared) {
      effectiveRunner = preparedOabcSwapHelperRunner(helperPreflight.prepared);
    }
    return null;
  };
  if (options.markerMode === 'create') {
    const helperFailure = await ensureHelperPrepared();
    if (helperFailure !== null) {
      return writeOutcome('helper-unavailable', [], marker, OABC_WRITE_HELPER_UNAVAILABLE_TEXT, helperFailure);
    }
    if (markerState.status !== 'absent') {
      return writeOutcome('conflict', [], marker, OABC_WRITE_INTERRUPTED_TEXT, 'marker-present');
    }
    if (!options.markerCheckpoint || !isOabcCheckpointRef(options.markerCheckpoint)) {
      return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'marker-checkpoint-missing');
    }
    const written = await writeOabcMarker(options.dataDir, options.botId, options.markerCheckpoint, options.hooks);
    if (!written.ok) {
      if (written.reason === 'marker-exists') {
        const again = await readOabcMarker(options.dataDir, options.botId);
        return writeOutcome('conflict', [], again.status === 'present' ? again.marker : null,
          OABC_WRITE_INTERRUPTED_TEXT, written.reason);
      }
      return writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, `marker-${written.reason}`);
    }
    marker = written.marker;
  } else if (markerState.status === 'absent') {
    return writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, 'marker-absent');
  }
  if (options.markerMode !== 'create') {
    const helperFailure = await ensureHelperPrepared();
    if (helperFailure !== null) {
      return writeOutcome('helper-unavailable', [], marker, OABC_WRITE_HELPER_UNAVAILABLE_TEXT, helperFailure);
    }
  }
  const reverseItems: OabcPreparedReverse[] = [];
  const finalExpectations: OabcEndExpectation[] = [];
  const forwardLayouts = new Map<number, OabcEndExpectation[]>();
  const candidateNames = new Set(options.changes.map((change) => change.path));
  const finishUntouched = async (
    untouchedIndex: number,
    untouchedLayout: OabcEndExpectation[] | null,
    reason: string,
  ): Promise<OabcWriteOutcome> => {
    if (!untouchedLayout) {
      return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'untouched-layout-unproved');
    }
    const reversed = await reverseCompleted(reverseItems);
    if (!reversed.ok) {
      return writeOutcome('conflict', reversed.locations, marker, OABC_WRITE_CONFLICT_TEXT, reversed.reason,
        [`reverse-failed:${reversed.reason}`]);
    }
    const originalExpectations: OabcEndExpectation[] = [];
    for (let entryIndex = 0; entryIndex < options.changes.length; entryIndex += 1) {
      const change = options.changes[entryIndex];
      if (entryIndex === untouchedIndex) {
        originalExpectations.push(...untouchedLayout);
      } else if (entryIndex < untouchedIndex) {
        const forwardLayout = forwardLayouts.get(entryIndex);
        if (!forwardLayout) {
          return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'forward-layout-missing');
        }
        originalExpectations.push(...forwardLayout.filter((entry) => entry.path !== change.path));
        const observation = (reversed.observed ?? []).find((entry) => reverseItems.indexOf(entry.item) === entryIndex);
        if (!observation?.after) {
          return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'reverse-layout-missing');
        }
        const reverseLayout = layoutExpectationsForApply(observation.item.apply, observation.after);
        if (!reverseLayout) {
          return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'reverse-layout-unproved');
        }
        originalExpectations.push(...reverseLayout);
      } else {
        originalExpectations.push(expectationForLeaf(change.path, change.expectedCurrent)!);
      }
    }
    for (const expectation of originalExpectations) candidateNames.add(expectation.path);
    const originalCheck = await verifyEnd(root, originalExpectations);
    if (!originalCheck.ok) {
      return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'original-layout-unproved');
    }
    if (options.markerMode === 'create') {
      const cleared = await clearOabcMarker(options.dataDir, options.botId, options.hooks);
      if (!cleared.ok) {
        return writeOutcome('conflict', [], marker, OABC_WRITE_INTERRUPTED_TEXT, 'marker-removal-failed');
      }
      return writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, reason);
    }
    return writeOutcome('untouched', [], marker, OABC_WRITE_UNTOUCHED_TEXT, reason);
  };
  for (let index = 0; index < options.changes.length; index += 1) {
    const change = options.changes[index];
    const preState = await readState(root, change.path);
    if (change.action === 'remove' && change.expectedCurrent.kind === 'absent' && preState.kind === 'absent') {
      finalExpectations.push({ path: change.path, expect: 'absent' });
      continue;
    }
    if (!observedMatchesExpectation(preState, change.expectedCurrent)) {
      return writeOutcome('conflict', [change.path], marker, OABC_WRITE_CONFLICT_TEXT, 'precondition');
    }
    if (options.verifyChange) {
      const verified = await options.verifyChange(change, index);
      if (!verified.ok) {
        return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, verified.reason);
      }
    }
    const kind: 'replace' | 'create' | 'move-out' = change.action === 'remove'
      ? 'move-out' : change.expectedCurrent.kind === 'absent' ? 'create' : 'replace';
    const stageRel = kind === 'move-out' ? undefined : stageRelativeFor(change.path, uuid());
    const keptRel = oabcKeptRelativePath(change.checkpoint.backupId, change.key, now(), uuid());
    candidateNames.add(keptRel);
    if (stageRel) candidateNames.add(stageRel);
    const payload: OabcExpectedLeaf | undefined = kind === 'move-out'
      ? undefined : { kind: 'file', bytes: change.bytes.length, sha256: sha256Hex(change.bytes) };
    if (kind !== 'create') {
      const keptDir = await ensureOabcKeptDirectory(root, change.checkpoint.backupId, change.key);
      if (!keptDir.ok) {
        const layout = untouchedLayoutExpectations(change.path, preState, stageRel, keptRel);
        return finishUntouched(index, layout, `kept-dir-${keptDir.reason}`);
      }
    }
    if (stageRel) {
      const staged = await writeOabcStage(root, stageRel, change.bytes, options.hooks, false);
      if (!staged.ok) {
        await cleanupOabcStage(root, stageRel, change.bytes);
        const layout = untouchedLayoutExpectations(change.path, preState, stageRel, keptRel);
        return finishUntouched(index, layout, staged.reason);
      }
    }
    const applyOptions: OabcApplyOneOptions = {
      root,
      kind,
      target: change.path,
      ...(stageRel ? { stage: stageRel } : {}),
      kept: keptRel,
      ...(payload ? { payload } : {}),
      oldBaseline: kind === 'create' ? { kind: 'absent' } : change.expectedCurrent,
      runner: effectiveRunner,
      ...(options.hooks ? { hooks: options.hooks } : {}),
      reverse: false,
    };
    const result = await applyOne(applyOptions);
    if (result.decision === 'conflict') {
      return writeOutcome('conflict', result.locations, marker, OABC_WRITE_CONFLICT_TEXT, result.reason);
    }
    if (result.decision === 'untouched') {
      if (stageRel) await cleanupOabcStage(root, stageRel, change.bytes);
      const layout = untouchedLayoutExpectations(change.path, result.after?.t ?? preState, stageRel, keptRel);
      return finishUntouched(index, layout, result.reason);
    }
    const forwardLayout = layoutExpectationsForApply(applyOptions, result.after);
    if (!forwardLayout) {
      return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'forward-layout-unproved');
    }
    forwardLayouts.set(index, forwardLayout);
    finalExpectations.push(...forwardLayout);
    let oldBytes: Buffer | undefined;
    if (kind === 'replace' || kind === 'move-out') {
      const readKept = await readLeafBytesForKept(root, keptRel);
      if (!readKept.ok) return writeOutcome('conflict', [keptRel], marker, OABC_WRITE_CONFLICT_TEXT, 'kept-read-failed');
      if (change.expectedCurrent.kind !== 'file' || readKept.state.kind !== 'file'
        || readKept.state.bytes !== change.expectedCurrent.bytes
        || readKept.state.sha256 !== change.expectedCurrent.sha256
        || readKept.state.identity !== change.expectedCurrent.identity) {
        return writeOutcome('conflict', [keptRel], marker, OABC_WRITE_CONFLICT_TEXT, 'kept-baseline-mismatch');
      }
      oldBytes = readKept.buffer;
    }
    const newHash = sha256Hex(change.bytes);
    const finalT = result.after?.t;
    const newExpected: OabcExpectedLeafFile = {
      kind: 'file', bytes: change.bytes.length, sha256: newHash,
      ...(finalT?.kind === 'file' ? { identity: finalT.identity } : {}),
    };
    if (kind === 'replace') {
      const oldLeaf: OabcExpectedLeafFile = { kind: 'file', bytes: oldBytes!.length, sha256: sha256Hex(oldBytes!) };
      const reverseStage = stageRelativeFor(change.path, uuid());
      const reverseKept = oabcKeptRelativePath(change.checkpoint.backupId, change.key, now(), uuid());
      candidateNames.add(reverseStage);
      candidateNames.add(reverseKept);
      reverseItems.push({
        apply: {
          root, kind: 'replace', target: change.path, stage: reverseStage, kept: reverseKept,
          payload: oldLeaf, oldBaseline: newExpected, runner: effectiveRunner,
          ...(options.hooks ? { hooks: options.hooks } : {}), reverse: true,
        },
        prepare: async () => {
          const dir = await ensureOabcKeptDirectory(root, change.checkpoint.backupId, change.key);
          if (!dir.ok) return dir;
          const staged = await writeOabcStage(root, reverseStage, oldBytes!, options.hooks, true);
          return staged.ok ? { ok: true } : { ok: false, reason: staged.reason };
        },
      });
    } else if (kind === 'create') {
      const reverseKept = oabcKeptRelativePath(change.checkpoint.backupId, change.key, now(), uuid());
      candidateNames.add(reverseKept);
      reverseItems.push({
        apply: {
          root, kind: 'move-out', target: change.path, kept: reverseKept,
          oldBaseline: newExpected, runner: effectiveRunner,
          ...(options.hooks ? { hooks: options.hooks } : {}), reverse: true,
        },
        prepare: async () => ensureOabcKeptDirectory(root, change.checkpoint.backupId, change.key),
      });
    } else {
      const oldLeaf: OabcExpectedLeafFile = { kind: 'file', bytes: oldBytes!.length, sha256: sha256Hex(oldBytes!) };
      const reverseStage = stageRelativeFor(change.path, uuid());
      candidateNames.add(reverseStage);
      reverseItems.push({
        apply: {
          root, kind: 'create', target: change.path, stage: reverseStage, payload: oldLeaf,
          oldBaseline: { kind: 'absent' }, runner: effectiveRunner,
          ...(options.hooks ? { hooks: options.hooks } : {}), reverse: true,
        },
        prepare: async () => {
          const staged = await writeOabcStage(root, reverseStage, oldBytes!, options.hooks, true);
          return staged.ok ? { ok: true } : { ok: false, reason: staged.reason };
        },
      });
    }
  }
  const finalCheck = await verifyEnd(root, finalExpectations);
  if (!finalCheck.ok) {
    return writeOutcome('conflict', [...candidateNames], marker, OABC_WRITE_CONFLICT_TEXT, 'final-verification-failed');
  }
  const cleared = await clearOabcMarker(options.dataDir, options.botId, options.hooks);
  if (!cleared.ok) {
    return writeOutcome('conflict', [], marker, OABC_WRITE_INTERRUPTED_TEXT, 'marker-removal-failed');
  }
  return writeOutcome('done', [], null, OABC_WRITE_DONE_TEXT);
}


export interface OabcKeepOptions {
  readonly dataDir: string;
  readonly botId: string;
  readonly hooks?: OabcMarkerHooks;
}
export type OabcKeepResult =
  | { readonly ok: true; readonly code: 'done'; readonly marker: null; readonly text: string }
  | {
    readonly ok: false;
    readonly code: 'marker-removal-failed' | 'marker-unsafe' | 'invalid-bot-id';
    readonly marker: OabcMarker | null;
    readonly text: string;
    readonly error: string;
  };
export async function keepOabcInterruptedWrite(options: OabcKeepOptions): Promise<OabcKeepResult> {
  const state = await readOabcMarker(options.dataDir, options.botId);
  if (state.status === 'invalid-bot-id') {
    return { ok: false, code: 'invalid-bot-id', marker: null, text: OABC_WRITE_UNTOUCHED_TEXT, error: 'invalid-bot-id' };
  }
  if (state.status === 'unsafe') {
    return { ok: false, code: 'marker-unsafe', marker: null, text: OABC_WRITE_CONFLICT_TEXT, error: 'oabc-write-unavailable' };
  }
  if (state.status === 'absent') {
    return { ok: true, code: 'done', marker: null, text: OABC_WRITE_UNTOUCHED_TEXT };
  }
  const marker = state.status === 'present' ? state.marker : null;
  const cleared = await clearOabcMarker(options.dataDir, options.botId, options.hooks);
  if (!cleared.ok) {
    return {
      ok: false,
      code: 'marker-removal-failed',
      marker,
      text: OABC_WRITE_INTERRUPTED_TEXT,
      error: cleared.message,
    };
  }
  return { ok: true, code: 'done', marker: null, text: OABC_WRITE_UNTOUCHED_TEXT };
}


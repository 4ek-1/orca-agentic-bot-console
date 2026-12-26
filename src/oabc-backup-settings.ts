// OABC B2 machine-local backup settings validation and shared/synced roots source.
import os from 'node:os';
import path from 'node:path';
import { lstatSync } from 'node:fs';
import { inspectLocalPathSpelling } from './oabc-path-guard';
import { confirmBackupFolderCreation, validateBackupFolder } from './oabc-backup-folder';
import type {
  BackupFolderValidationResult, BackupFolderWarning, BackupProtectedRoots, BackupSameDiskProbe,
} from './oabc-backup-folder';
import type { BackupCadence, BackupSettings } from './types';

// The shared `BackupSettings` type lives in `src/types.ts`; this module owns
// the machine-local backup settings schema, so the notification switch is
// declared here as an optional field for type compatibility while runtime
// validation/migration always normalizes it to a boolean (default false).
declare module './types' {
  interface BackupSettings {
    /** Windows failure/incomplete notification switch; machine-local, default false. */
    notifyWindowsOnFailure?: boolean;
  }
}

export const BACKUP_DEFAULT_TIME = '03:00';
export const BACKUP_DEFAULT_RETENTION_DAYS = 14;
export const BACKUP_MIN_RETENTION_DAYS = 1;
export const BACKUP_MAX_RETENTION_DAYS = 365;
export const ONEDRIVE_ENV_VARS = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const BACKUP_FIELDS = new Set([
  'enabled', 'time', 'cadence', 'retentionDays', 'folder', 'extraSharedRoots', 'notifyWindowsOnFailure',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function defaultBackupSettings(): BackupSettings {
  return {
    enabled: false,
    time: BACKUP_DEFAULT_TIME,
    cadence: 'daily',
    retentionDays: BACKUP_DEFAULT_RETENTION_DAYS,
    folder: null,
    extraSharedRoots: [],
    notifyWindowsOnFailure: false,
  };
}

export interface BackupSettingsPatch {
  enabled?: boolean;
  time?: string;
  cadence?: BackupCadence;
  retentionDays?: number;
  folder?: string | null;
  extraSharedRoots?: string[];
  notifyWindowsOnFailure?: boolean;
}

export type BackupSettingsValidation =
  | { readonly ok: true; readonly settings: BackupSettings }
  | { readonly ok: false; readonly reason: string };

export type BackupSettingsPatchValidation =
  | { readonly ok: true; readonly patch: BackupSettingsPatch }
  | { readonly ok: false; readonly reason: string };

function validateExtraSharedRoots(value: unknown): { ok: true; value: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(value)) return { ok: false, reason: 'invalid-extra-shared-roots' };
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) return { ok: false, reason: 'invalid-extra-shared-root' };
    const spelling = inspectLocalPathSpelling(entry);
    if (!spelling.ok) return { ok: false, reason: 'unsafe-extra-shared-root' };
    const absolute = spelling.value.absolutePath;
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) return { ok: false, reason: 'duplicate-extra-shared-root' };
    seen.add(key);
    roots.push(absolute);
  }
  return { ok: true, value: roots };
}

/** Strict partial validation for one settings update (unknown keys are rejected). */
export function validateBackupSettingsPatch(raw: unknown): BackupSettingsPatchValidation {
  if (!isPlainRecord(raw)) return { ok: false, reason: 'not-an-object' };
  for (const key of Object.keys(raw)) {
    if (!BACKUP_FIELDS.has(key)) return { ok: false, reason: 'unknown-field' };
  }
  const patch: BackupSettingsPatch = {};
  if (hasOwn(raw, 'enabled')) {
    if (typeof raw.enabled !== 'boolean') return { ok: false, reason: 'invalid-enabled' };
    patch.enabled = raw.enabled;
  }
  if (hasOwn(raw, 'time')) {
    if (typeof raw.time !== 'string' || !TIME_PATTERN.test(raw.time)) return { ok: false, reason: 'invalid-time' };
    patch.time = raw.time;
  }
  if (hasOwn(raw, 'cadence')) {
    if (raw.cadence !== 'daily' && raw.cadence !== 'weekly') return { ok: false, reason: 'invalid-cadence' };
    patch.cadence = raw.cadence;
  }
  if (hasOwn(raw, 'retentionDays')) {
    const value = raw.retentionDays;
    if (typeof value !== 'number' || !Number.isSafeInteger(value)
      || value < BACKUP_MIN_RETENTION_DAYS || value > BACKUP_MAX_RETENTION_DAYS) {
      return { ok: false, reason: 'invalid-retention-days' };
    }
    patch.retentionDays = value;
  }
  if (hasOwn(raw, 'folder')) {
    if (raw.folder === null) {
      patch.folder = null;
    } else if (typeof raw.folder === 'string' && raw.folder.length > 0) {
      const spelling = inspectLocalPathSpelling(raw.folder);
      if (!spelling.ok) return { ok: false, reason: 'unsafe-folder' };
      patch.folder = spelling.value.absolutePath;
    } else {
      return { ok: false, reason: 'invalid-folder' };
    }
  }
  if (hasOwn(raw, 'extraSharedRoots')) {
    const extra = validateExtraSharedRoots(raw.extraSharedRoots);
    if (!extra.ok) return extra;
    patch.extraSharedRoots = extra.value;
  }
  if (hasOwn(raw, 'notifyWindowsOnFailure')) {
    if (typeof raw.notifyWindowsOnFailure !== 'boolean') {
      return { ok: false, reason: 'invalid-notify-windows-on-failure' };
    }
    patch.notifyWindowsOnFailure = raw.notifyWindowsOnFailure;
  }
  return { ok: true, patch };
}

export class BackupSettingsStaleError extends Error {
  constructor() {
    super('backup settings receipt is stale');
    this.name = 'BackupSettingsStaleError';
  }
}

interface AcceptedBackupEnablement {
  readonly fingerprint: string;
  readonly baseFingerprint: string;
}

/**
 * In-process receipt for the exact normalized settings that the a1 folder
 * validator accepted, together with the stored base it was built from. The
 * only way to mint a receipt is to run the real a1 validator here; Store
 * checks object identity, exact values and that the base is still current.
 */
const acceptedBackupEnablements = new WeakMap<object, AcceptedBackupEnablement>();

function backupSettingsFingerprint(settings: BackupSettings): string {
  return JSON.stringify([
    settings.enabled, settings.time, settings.cadence, settings.retentionDays,
    settings.folder, settings.extraSharedRoots, settings.notifyWindowsOnFailure === true,
  ]);
}

function backupSettingsBaseFingerprint(base: unknown): string | null {
  if (base === undefined || base === null) return null;
  try {
    return backupSettingsFingerprint(migrateBackupSettings(base));
  } catch {
    return null;
  }
}

export interface BackupFolderAcceptanceOptions {
  readonly protectedRoots: BackupProtectedRoots;
  readonly confirmCreate?: boolean;
  readonly sameDiskProbe?: BackupSameDiskProbe;
  readonly base: BackupSettings;
}

export type BackupFolderAcceptanceResult =
  | { readonly ok: true; readonly settings: BackupSettings; readonly warnings: readonly BackupFolderWarning[] }
  | { readonly ok: false; readonly validation: Extract<BackupFolderValidationResult, { ok: false }> };

/**
 * Runs the a1 folder validator for the candidate settings and, only when it
 * accepts (optionally after confirmed creation), returns the normalized
 * settings carrying an in-process acceptance receipt bound to those values
 * and to the stored base the candidate was built from.
 */
export async function validateAndAcceptBackupFolder(
  candidate: BackupSettings,
  options: BackupFolderAcceptanceOptions,
): Promise<BackupFolderAcceptanceResult> {
  const baseFingerprint = backupSettingsBaseFingerprint(options.base);
  if (baseFingerprint === null) {
    return { ok: false, validation: { ok: false, code: 'folder-invalid', folder: null,
      reason: 'invalid-base', warnings: [] } };
  }
  const validated = validateBackupSettings(candidate);
  if (!validated.ok) {
    return { ok: false, validation: { ok: false, code: 'folder-invalid', folder: null,
      reason: validated.reason, warnings: [] } };
  }
  const normalized = validated.settings;
  if (normalized.folder === null) {
    return { ok: false, validation: { ok: false, code: 'folder-invalid', folder: null,
      reason: 'folder-unset', warnings: [] } };
  }
  let validation = await validateBackupFolder({
    folder: normalized.folder, protectedRoots: options.protectedRoots, sameDiskProbe: options.sameDiskProbe,
  });
  if (!validation.ok && validation.code === 'folder-missing' && options.confirmCreate === true) {
    validation = await confirmBackupFolderCreation(validation, {
      protectedRoots: options.protectedRoots, confirmCreate: true, sameDiskProbe: options.sameDiskProbe,
    });
  }
  if (!validation.ok) return { ok: false, validation };
  const final = validateBackupSettings({ ...normalized, folder: validation.folder });
  if (!final.ok) {
    return { ok: false, validation: { ok: false, code: 'folder-invalid', folder: validation.folder,
      reason: final.reason, warnings: [] } };
  }
  const settings = final.settings;
  acceptedBackupEnablements.set(settings, {
    fingerprint: backupSettingsFingerprint(settings),
    baseFingerprint,
  });
  return { ok: true, settings, warnings: [...validation.warnings] };
}

export function isBackupEnablementAccepted(settings: unknown): boolean {
  if (typeof settings !== 'object' || settings === null) return false;
  const expected = acceptedBackupEnablements.get(settings);
  if (expected === undefined) return false;
  const validated = validateBackupSettings(settings);
  return validated.ok && backupSettingsFingerprint(validated.settings) === expected.fingerprint;
}

export function backupReceiptMatchesBase(settings: unknown, base: unknown): boolean {
  if (!isBackupEnablementAccepted(settings)) return false;
  const entry = acceptedBackupEnablements.get(settings as object);
  if (entry === undefined) return false;
  const baseFingerprint = backupSettingsBaseFingerprint(base);
  return baseFingerprint !== null && entry.baseFingerprint === baseFingerprint;
}

export function backupSettingsEqual(left: BackupSettings, right: BackupSettings): boolean {
  if (left.enabled !== right.enabled || left.time !== right.time || left.cadence !== right.cadence) return false;
  if (left.retentionDays !== right.retentionDays || left.folder !== right.folder) return false;
  if ((left.notifyWindowsOnFailure === true) !== (right.notifyWindowsOnFailure === true)) return false;
  if (left.extraSharedRoots.length !== right.extraSharedRoots.length) return false;
  return left.extraSharedRoots.every((root, index) => root === right.extraSharedRoots[index]);
}

/** Strict full validation for persistence in the machine-local settings store. */
export function validateBackupSettings(raw: unknown): BackupSettingsValidation {
  if (!isPlainRecord(raw)) return { ok: false, reason: 'not-an-object' };
  const parsed = validateBackupSettingsPatch(raw);
  if (!parsed.ok) return parsed;
  for (const key of ['enabled', 'time', 'cadence', 'retentionDays', 'folder'] as const) {
    if (!hasOwn(raw, key)) return { ok: false, reason: 'missing-field' };
  }
  const patch = parsed.patch;
  let folder: string | null = patch.folder === undefined ? null : patch.folder;
  if (typeof folder === 'string') {
    const spelling = inspectLocalPathSpelling(folder);
    if (!spelling.ok) return { ok: false, reason: 'unsafe-folder' };
    folder = spelling.value.absolutePath;
  }
  if (patch.enabled === true && folder === null) return { ok: false, reason: 'folder-required' };
  return {
    ok: true,
    settings: {
      enabled: patch.enabled as boolean,
      time: patch.time as string,
      cadence: patch.cadence as BackupCadence,
      retentionDays: patch.retentionDays as number,
      folder,
      extraSharedRoots: patch.extraSharedRoots ?? [],
      notifyWindowsOnFailure: patch.notifyWindowsOnFailure ?? false,
    },
  };
}

/** Stored backup settings that are supplied but malformed are never silently defaulted or filtered. */
export class BackupSettingsMigrationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`stored backup settings are invalid: ${reason}`);
    this.name = 'BackupSettingsMigrationError';
    this.reason = reason;
  }
}

/**
 * Stored-document migration: absent fields use defaults (including an absent
 * backup section or absent optional extraSharedRoots list). Supplied but
 * malformed values and unknown fields are rejected with a clear error so
 * callers fail closed and keep the stored bytes instead of dropping entries.
 */
export function migrateBackupSettings(raw: unknown): BackupSettings {
  if (raw === undefined) return defaultBackupSettings();
  if (!isPlainRecord(raw)) throw new BackupSettingsMigrationError('not-an-object');
  const parsed = validateBackupSettingsPatch(raw);
  if (!parsed.ok) throw new BackupSettingsMigrationError(parsed.reason);
  const base = defaultBackupSettings();
  const patch = parsed.patch;
  const validated = validateBackupSettings({
    enabled: patch.enabled ?? base.enabled,
    time: patch.time ?? base.time,
    cadence: patch.cadence ?? base.cadence,
    retentionDays: patch.retentionDays ?? base.retentionDays,
    folder: patch.folder === undefined ? base.folder : patch.folder,
    extraSharedRoots: patch.extraSharedRoots ?? base.extraSharedRoots,
    notifyWindowsOnFailure: patch.notifyWindowsOnFailure ?? base.notifyWindowsOnFailure === true,
  });
  if (!validated.ok) throw new BackupSettingsMigrationError(validated.reason);
  return validated.settings;
}

export interface SharedOrSyncedRootsInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly extraSharedRoots?: readonly string[];
}

function normalizeLocalRoot(value: unknown): string | null {
  const spelling = inspectLocalPathSpelling(value);
  return spelling.ok ? spelling.value.absolutePath : null;
}

/** Reads the three OneDrive environment variables that are actually set; null = fail closed. */
export function oneDriveRootsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const roots: string[] = [];
  for (const key of ONEDRIVE_ENV_VARS) {
    const raw = env ? env[key] : undefined;
    if (raw === undefined || raw === '') continue;
    const normalized = normalizeLocalRoot(raw);
    if (normalized === null) return null;
    roots.push(normalized);
  }
  return roots;
}

/**
 * Complete shared/synced protected roots: OneDrive env folders plus the owner's
 * extra folder list. No Dropbox or Google Drive detection. Returns null when
 * any entry cannot be validated so callers stay fail closed.
 */
export function sharedOrSyncedRoots(input: SharedOrSyncedRootsInput = {}): string[] | null {
  const oneDrive = oneDriveRootsFromEnv(input.env ?? process.env);
  if (oneDrive === null) return null;
  const extraInput = input.extraSharedRoots;
  if (extraInput !== undefined && !Array.isArray(extraInput)) return null;
  const extras: string[] = [];
  for (const entry of extraInput ?? []) {
    const normalized = normalizeLocalRoot(entry);
    if (normalized === null) return null;
    extras.push(normalized);
  }
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const root of [...oneDrive, ...extras]) {
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

export interface BackupFolderView {
  state: 'unset' | 'ok' | 'folder-missing' | 'folder-invalid' | 'checkout-refused' | 'unavailable';
  folder: string | null;
  warnings: string[];
  reason?: string;
}

export async function backupFolderView(
  folder: string | null,
  roots: BackupProtectedRoots | null,
  sameDiskProbe?: BackupSameDiskProbe,
): Promise<BackupFolderView> {
  if (folder === null) return { state: 'unset', folder: null, warnings: [] };
  if (!roots) return { state: 'unavailable', folder, warnings: [] };
  const validation = await validateBackupFolder({ folder, protectedRoots: roots, sameDiskProbe });
  if (validation.ok) return { state: 'ok', folder: validation.folder, warnings: [...validation.warnings] };
  if (validation.code === 'folder-missing') {
    return { state: 'folder-missing', folder: validation.folder, warnings: [] };
  }
  if (validation.code === 'checkout-refused') {
    return { state: 'checkout-refused', folder: validation.folder, warnings: [] };
  }
  return { state: 'folder-invalid', folder: validation.folder, warnings: [], reason: validation.reason };
}

export interface BackupSettingsRejection {
  readonly status: number;
  readonly code: string;
  readonly error: string;
  readonly reason?: string;
  readonly warnings?: readonly string[];
}

export type BackupFolderFailure = Exclude<BackupFolderValidationResult, { ok: true }>;

export function rejectBackupFolderFailure(validation: BackupFolderFailure): BackupSettingsRejection {
  if (validation.code === 'checkout-refused') {
    return {
      status: 409,
      code: 'checkout-refused',
      error: 'backup folder is inside a Git checkout',
      warnings: [],
    };
  }
  if (validation.code === 'folder-missing') {
    return {
      status: 409,
      code: 'folder-missing',
      error: 'the backup folder does not exist',
      warnings: [],
    };
  }
  return {
    status: 409,
    code: 'folder-invalid',
    error: 'backup folder is invalid',
    reason: validation.reason,
    warnings: [],
  };
}

export interface SettingsUpdateRequest {
  readonly patch: unknown;
  readonly confirmCreate?: unknown;
  readonly preflightBase?: unknown;
  readonly verified?: unknown;
}

export type SettingsUpdateDecision =
  | { readonly kind: 'accept'; readonly settings: BackupSettings }
  | ({ readonly kind: 'reject' } & BackupSettingsRejection)
  | { readonly kind: 'require-a1'; readonly candidate: BackupSettings; readonly confirmCreate: boolean };

interface ParsedSettingsUpdateRequest {
  readonly patch: unknown;
  readonly confirmCreate?: unknown;
  readonly hasConfirmCreate: boolean;
  readonly preflightBase?: unknown;
  readonly hasPreflightBase: boolean;
  readonly verified?: unknown;
  readonly hasVerified: boolean;
}

const REQUEST_ENVELOPE_KEYS = new Set(['patch', 'confirmCreate', 'preflightBase', 'verified']);

function rejectDecision(
  status: number, code: string, error: string, reason?: string,
): Extract<SettingsUpdateDecision, { kind: 'reject' }> {
  if (reason === undefined) return { kind: 'reject', status, code, error };
  return { kind: 'reject', status, code, error, reason };
}

function parseSettingsUpdateRequest(
  raw: unknown,
): { ok: true; request: ParsedSettingsUpdateRequest } | { ok: false; decision: SettingsUpdateDecision } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      decision: rejectDecision(400, 'INVALID_INPUT', 'request body must be an object', 'not-an-object'),
    };
  }
  if (hasOwn(raw, 'patch')) {
    for (const key of Object.keys(raw)) {
      if (!REQUEST_ENVELOPE_KEYS.has(key)) {
        return {
          ok: false,
          decision: rejectDecision(400, 'INVALID_INPUT', 'invalid backup settings: unknown-field', 'unknown-field'),
        };
      }
    }
    const hasConfirmCreate = hasOwn(raw, 'confirmCreate');
    if (hasConfirmCreate && typeof raw.confirmCreate !== 'boolean') {
      return {
        ok: false,
        decision: rejectDecision(
          400, 'INVALID_INPUT', 'confirmCreate must be a boolean', 'invalid-confirm-create',
        ),
      };
    }
    const hasPreflightBase = hasOwn(raw, 'preflightBase');
    const hasVerified = hasOwn(raw, 'verified') && raw.verified !== undefined;
    return {
      ok: true,
      request: {
        patch: raw.patch,
        confirmCreate: raw.confirmCreate,
        hasConfirmCreate,
        preflightBase: raw.preflightBase,
        hasPreflightBase,
        verified: raw.verified,
        hasVerified,
      },
    };
  }
  return {
    ok: true,
    request: {
      patch: raw,
      hasConfirmCreate: false,
      hasPreflightBase: false,
      hasVerified: false,
    },
  };
}

function verifyAcceptedReceipt(
  stored: BackupSettings, candidate: BackupSettings, verified: unknown,
): BackupSettings | null {
  if (typeof verified !== 'object' || verified === null) return null;
  if (!isBackupEnablementAccepted(verified)) return null;
  if (!backupReceiptMatchesBase(verified, stored)) return null;
  const validated = validateBackupSettings(verified);
  if (!validated.ok) return null;
  if (!backupSettingsEqual(validated.settings, candidate)) return null;
  return verified as BackupSettings;
}

function sameFolder(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sameRoots(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((root, index) => root === right[index]);
}

/**
 * Single pure decision table for backup settings updates. Filled-in fields are
 * the explicit request patch; omitted fields come from the stored state. The
 * only acceptance receipt is the in-process object minted by a1, passed back
 * through `verified` after Store resolves `require-a1`.
 */
export function decideSettingsUpdate(storedRaw: unknown, requestRaw: unknown): SettingsUpdateDecision {
  let stored: BackupSettings;
  try {
    stored = migrateBackupSettings(storedRaw);
  } catch (error) {
    const reason = error instanceof BackupSettingsMigrationError ? error.reason : 'invalid-stored-settings';
    return rejectDecision(409, 'backup-settings-invalid', 'stored backup settings are invalid', reason);
  }
  const parsedRequest = parseSettingsUpdateRequest(requestRaw);
  if (!parsedRequest.ok) return parsedRequest.decision;
  const request = parsedRequest.request;
  const validatedPatch = validateBackupSettingsPatch(request.patch);
  if (!validatedPatch.ok) {
    return rejectDecision(400, 'INVALID_INPUT', `invalid backup settings: ${validatedPatch.reason}`, validatedPatch.reason);
  }
  const patch = validatedPatch.patch;
  if (request.hasPreflightBase) {
    let preflightBase: BackupSettings | null = null;
    try {
      preflightBase = migrateBackupSettings(request.preflightBase);
    } catch {
      preflightBase = null;
    }
    if (!preflightBase) return rejectDecision(409, 'stale', 'settings changed; try again', 'stale');
  }
  const explicitFolderNull = hasOwn(patch, 'folder') && patch.folder === null;
  const merged: BackupSettings = {
    enabled: patch.enabled ?? stored.enabled,
    time: patch.time ?? stored.time,
    cadence: patch.cadence ?? stored.cadence,
    retentionDays: patch.retentionDays ?? stored.retentionDays,
    folder: hasOwn(patch, 'folder') ? patch.folder! : stored.folder,
    extraSharedRoots: patch.extraSharedRoots ?? stored.extraSharedRoots,
    notifyWindowsOnFailure: patch.notifyWindowsOnFailure ?? stored.notifyWindowsOnFailure === true,
  };
  if (explicitFolderNull) merged.enabled = false;
  const validatedCandidate = validateBackupSettings(merged);
  if (!validatedCandidate.ok) {
    if (validatedCandidate.reason === 'folder-required') {
      return rejectDecision(409, 'folder-required', 'choose a valid backup folder before enabling backups', 'folder-required');
    }
    return rejectDecision(400, 'INVALID_INPUT', `invalid backup settings: ${validatedCandidate.reason}`, validatedCandidate.reason);
  }
  const candidate = validatedCandidate.settings;
  let acceptanceRequired = false;
  if (!explicitFolderNull) {
    if (patch.enabled === true) {
      acceptanceRequired = true;
    } else if (hasOwn(patch, 'folder') && typeof patch.folder === 'string') {
      if (!sameFolder(patch.folder, stored.folder)) acceptanceRequired = true;
      else if (patch.enabled !== false) acceptanceRequired = true;
    }
    if (!acceptanceRequired && hasOwn(patch, 'extraSharedRoots')
      && !sameRoots(candidate.extraSharedRoots, stored.extraSharedRoots)
      && candidate.enabled === true && candidate.folder !== null) {
      acceptanceRequired = true;
    }
  }
  if (request.hasVerified) {
    const receipt = verifyAcceptedReceipt(stored, candidate, request.verified);
    if (!receipt) return rejectDecision(409, 'stale', 'settings changed; try again', 'stale');
    return { kind: 'accept', settings: receipt };
  }
  if (acceptanceRequired) {
    return { kind: 'require-a1', candidate, confirmCreate: request.confirmCreate === true };
  }
  return { kind: 'accept', settings: candidate };
}

function oabcDirectoryExists(candidate: string): boolean {
  try {
    const stats = lstatSync(candidate);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function oabcRegularFileExists(candidate: string): boolean {
  try {
    const stats = lstatSync(candidate);
    return stats.isFile() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function oabcLiveCheckoutRoots(installRoot: string): string[] | null {
  let current = installRoot;
  for (;;) {
    try {
      lstatSync(path.join(current, '.git'));
      return [current];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(current);
    if (parent === current) return [installRoot];
    current = parent;
  }
}

export interface OabcBackupInstallLayout {
  readonly installRoot: string;
  readonly checkout: string[];
}

/**
 * Resolves the trusted app installation root from this backend module's own
 * location. Packaged Tauri builds place the backend at
 * <installRoot>/server/dist, so installation root is two levels up; a normal
 * checkout keeps <checkout>/dist. Unknown desktop packaging signals or an
 * incomplete packaged layout fail closed (null).
 */
export function resolveOabcBackupInstallLayout(
  moduleDir: string = __dirname, env: NodeJS.ProcessEnv = process.env,
): OabcBackupInstallLayout | null {
  if (typeof moduleDir !== 'string' || !path.isAbsolute(moduleDir)) return null;
  const desktop = env.ORCA_CONSOLE_MODE === 'desktop';
  const desktopDev = env.ORCA_CONSOLE_DESKTOP_DEV;
  const moduleBase = path.basename(moduleDir).toLowerCase();
  const parentBase = path.basename(path.resolve(moduleDir, '..')).toLowerCase();
  const packagedShape = moduleBase === 'dist' && parentBase === 'server';
  if (desktop && desktopDev !== '0' && desktopDev !== '1') return null;
  if (packagedShape && (!desktop || desktopDev !== '0')) return null;
  if (desktop && desktopDev === '0') {
    const backendRoot = path.resolve(moduleDir, '..');
    const installRoot = path.resolve(backendRoot, '..');
    if (moduleBase !== 'dist') return null;
    if (path.basename(backendRoot).toLowerCase() !== 'server') return null;
    if (path.dirname(backendRoot) !== installRoot) return null;
    if (!oabcDirectoryExists(installRoot) || !oabcDirectoryExists(backendRoot)) return null;
    if (!oabcRegularFileExists(path.join(backendRoot, 'dist', 'server.js'))) return null;
    if (!oabcRegularFileExists(path.join(backendRoot, 'package.json'))) return null;
    if (!oabcRegularFileExists(path.join(backendRoot, 'public', 'index.html'))) return null;
    return { installRoot, checkout: [installRoot] };
  }
  const installRoot = path.resolve(moduleDir, '..');
  if (!oabcDirectoryExists(installRoot)) return null;
  const checkout = oabcLiveCheckoutRoots(installRoot);
  if (!checkout) return null;
  return { installRoot, checkout };
}

export interface LiveBackupProtectedRootsInput {
  readonly extraSharedRoots: readonly string[];
  readonly moduleDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: string;
}

export function resolveLiveBackupProtectedRoots(
  input: LiveBackupProtectedRootsInput,
): BackupProtectedRoots | null {
  const env = input.env ?? process.env;
  const layout = resolveOabcBackupInstallLayout(input.moduleDir ?? __dirname, env);
  if (!layout) return null;
  if (!Array.isArray(input.extraSharedRoots)) return null;
  let sharedOrSynced: string[] | null;
  try {
    sharedOrSynced = sharedOrSyncedRoots({ env, extraSharedRoots: input.extraSharedRoots });
  } catch {
    return null;
  }
  if (!sharedOrSynced) return null;
  const homedir = input.homedir ?? os.homedir();
  return {
    botHomes: [path.join(homedir, '.orca', 'bots')],
    install: [layout.installRoot],
    sharedOrSynced,
    checkout: layout.checkout,
  };
}

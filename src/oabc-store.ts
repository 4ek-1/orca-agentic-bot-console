// OABC P1 local store contracts and pure helpers.
//
// This module holds the frozen shapes and validation for the two new local
// stores (`project-bindings.json` and `quota-policy.json`) plus the profile
// compatibility projection. It never touches the filesystem: `Store` owns IO,
// locking and atomic writes. Readers in `Store` stay pure/read-only; every
// quota-policy mutation goes through the single owner-PC writer.
//
// Nothing here is wired into routes, the broker or the live quota-check path.

import {
  DEFAULT_QUOTA_POLICY,
  MAX_QUOTA_CACHE_AGE_MINUTES,
  normalizeQuotaPolicy,
  type QuotaPolicyV1,
  type QuotaReserveForMode,
  type ReserveProviderSources,
} from './quota-policy';
import type { ActiveProfile, Profile } from './types';

export const PROJECT_BINDINGS_FILE = 'project-bindings.json';
export const PROJECT_BINDINGS_SCHEMA_VERSION = 1;
export const QUOTA_POLICY_FILE = 'quota-policy.json';
export const QUOTA_POLICY_SCHEMA_VERSION = 1;
export const QUOTA_POLICY_LOCK_FILE = 'quota-policy.lock';
/** Prefix for preserved copies of a corrupt quota-policy file before replacement. */
export const QUOTA_POLICY_QUARANTINE_PREFIX = 'quota-policy.corrupt-';
export const PROJECT_BINDINGS_LOCK_FILE = 'project-bindings.lock';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
/** IDs are opaque labels, never filesystem/URL spellings. */
const UNSAFE_ID_PATTERN = /[\\/<>"|?*]|^[A-Za-z]:/;

/** Opaque IDs are trimmed, bounded, path-free and control-character free (no NUL). */
export function isValidBindingId(value: unknown): value is string {
  return isNonBlankString(value)
    && value.length <= 256
    && !CONTROL_CHAR_PATTERN.test(value)
    && !UNSAFE_ID_PATTERN.test(value);
}

/** Recursively freezes a freshly read snapshot so callers cannot mutate store state. */
export function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    return Object.freeze(value) as T;
  }
  return value;
}

// ---------------------------------------------------------------------------
// project-bindings.json schema 1
// ---------------------------------------------------------------------------

export interface ProjectBinding {
  /** Opaque, machine-aware Orca machine ID. Never a filesystem path. */
  machineId: string;
  /** Opaque Orca project ID (may be a synthetic folder-workspace ID). */
  projectId: string;
  /** Explicit project override, or `null` to inherit the active profile. */
  profileId: string | null;
  /** Optional owner-private root. Stored only; never written to by this layer. */
  privateRoot?: string;
}

export interface ProjectBindingsFile {
  schemaVersion: 1;
  revision: number;
  bindings: ProjectBinding[];
}

export interface ProjectBindingsSnapshot {
  readonly exists: boolean;
  readonly revision: number;
  readonly corrupt: boolean;
  readonly bindings: readonly ProjectBinding[];
  readonly error?: string;
}

export type ProjectBindingsMutationResult =
  | { ok: true; removed?: boolean; snapshot: ProjectBindingsSnapshot }
  | {
      ok: false;
      code:
        | 'INVALID_BINDING'
        | 'INVALID_INPUT'
        | 'BINDINGS_CORRUPT'
        | 'REVISION_CONFLICT'
        | 'REVISION_OVERFLOW'
        | 'PROJECT_BINDINGS_LOCK_UNAVAILABLE'
        | 'WRITE_FAILED';
      message: string;
      currentRevision?: number;
    };

/** Returns a frozen, canonical binding or `null` when any field is invalid. */
export function normalizeProjectBinding(raw: unknown): ProjectBinding | null {
  if (!isRecord(raw)) return null;
  const allowed = new Set(['machineId', 'projectId', 'profileId', 'privateRoot']);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  if (!isValidBindingId(raw.machineId) || !isValidBindingId(raw.projectId)) return null;
  if (!(raw.profileId === null || isValidBindingId(raw.profileId))) return null;
  const binding: ProjectBinding = {
    machineId: raw.machineId,
    projectId: raw.projectId,
    profileId: raw.profileId,
  };
  if (raw.privateRoot !== undefined) {
    if (!isNonBlankString(raw.privateRoot) || raw.privateRoot.length > 1024) return null;
    if (/[\u0000-\u001f]/.test(raw.privateRoot)) return null;
    binding.privateRoot = raw.privateRoot;
  }
  return deepFreeze(binding);
}

/** Unambiguous tuple key: a NUL-delimited string could collide for crafted IDs. */
export function projectBindingKey(binding: Pick<ProjectBinding, 'machineId' | 'projectId'>): string {
  return JSON.stringify([binding.machineId, binding.projectId]);
}

export type ProjectBindingsParseResult =
  | { ok: true; file: ProjectBindingsFile }
  | { ok: false; reason: string };

const PROJECT_BINDINGS_ROOT_FIELDS = new Set(['schemaVersion', 'revision', 'bindings']);

export function parseProjectBindingsFile(raw: unknown): ProjectBindingsParseResult {
  if (!isRecord(raw)) return { ok: false, reason: 'not-an-object' };
  for (const key of Object.keys(raw)) {
    if (!PROJECT_BINDINGS_ROOT_FIELDS.has(key)) return { ok: false, reason: `unknown-field:${key}` };
  }
  if (raw.schemaVersion !== PROJECT_BINDINGS_SCHEMA_VERSION) return { ok: false, reason: 'bad-schema-version' };
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    return { ok: false, reason: 'bad-revision' };
  }
  if (!Array.isArray(raw.bindings)) return { ok: false, reason: 'bindings-not-array' };
  const bindings: ProjectBinding[] = [];
  const seen = new Set<string>();
  for (const entry of raw.bindings) {
    const binding = normalizeProjectBinding(entry);
    if (!binding) return { ok: false, reason: 'invalid-binding' };
    const key = projectBindingKey(binding);
    if (seen.has(key)) return { ok: false, reason: 'duplicate-binding' };
    seen.add(key);
    bindings.push(binding);
  }
  return {
    ok: true,
    file: { schemaVersion: PROJECT_BINDINGS_SCHEMA_VERSION, revision: raw.revision, bindings },
  };
}

// ---------------------------------------------------------------------------
// quota-policy.json schema 1 store
// ---------------------------------------------------------------------------

export interface QuotaPolicyFile {
  schemaVersion: 1;
  revision: number;
  updatedAt: string;
  policy: QuotaPolicyV1;
}

export interface QuotaPolicySnapshot {
  readonly exists: boolean;
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly corrupt: boolean;
  /** Documented defaults when the file does not exist; `null` when corrupt. */
  readonly policy: QuotaPolicyV1 | null;
  readonly error?: string;
}

export interface QuotaReserveProviderEntry {
  readonly provider: string;
  /** Where the provider came from: mainCoordinator / departmentHead / customBot. */
  readonly sources: readonly string[];
  /** Local bot IDs that resolved to this provider (custom mode). */
  readonly bots: readonly string[];
}

/** Derived, read-only display inputs for the Console/launcher. */
export interface QuotaReserveProviderDisplay {
  readonly mode: QuotaReserveForMode;
  readonly reserveProviders: readonly string[];
  readonly providers: readonly QuotaReserveProviderEntry[];
  readonly unresolvedBots: readonly string[];
  /** True when reserve-dependent dispatch must be blocked until sources are fixed. */
  readonly dispatchBlocked: boolean;
}

export type QuotaPolicyWriteOperation = 'edit' | 'import' | 'revert' | 'default' | 'migration';

export interface QuotaPolicyWriteInput {
  /** Written by the PC-only route; the store rejects anything else at runtime. */
  ownerPc: true;
  operation: QuotaPolicyWriteOperation;
  expectedRevision: number;
  /** Required for edit/import/migration; ignored for revert/default. */
  policy?: unknown;
  /** Caller-supplied Orca relations; never stored in the policy file. */
  sources?: ReserveProviderSources;
  /** Local bot ID → provider key for `reserveFor.mode = custom`. */
  botProviders?: Record<string, string | null | undefined>;
  /** Only `revert`/`default` may replace a corrupt file, with expectedRevision 0. */
  overwriteCorrupt?: boolean;
  nowMs?: number;
}

export type QuotaPolicyWriteResult =
  | {
      ok: true;
      revision: number;
      updatedAt: string;
      policy: QuotaPolicyV1;
      derived: QuotaReserveProviderDisplay;
      operation: QuotaPolicyWriteOperation;
    }
  | {
      ok: false;
      code:
        | 'NOT_OWNER_PC'
        | 'INVALID_INPUT'
        | 'INVALID_POLICY'
        | 'REVISION_CONFLICT'
        | 'REVISION_OVERFLOW'
        | 'CORRUPT_STORE'
        | 'QUOTA_POLICY_LOCK_UNAVAILABLE'
        | 'WRITE_FAILED';
      message: string;
      currentRevision?: number;
      reason?: string;
    };

const POLICY_ROOT_FIELDS = new Set([
  'schemaVersion',
  'defaults',
  'overrides',
  'reserveFor',
  'unknown',
  'maxCacheAgeMinutes',
  'zeroPercentWithoutResetIsUnknown',
  'highFiveHour',
]);

const POLICY_RESERVE_FIELDS = new Set(['fiveHour', 'weekly']);
const POLICY_STOP_FIELDS = new Set(['fiveHour', 'weekly', 'monthly']);
const POLICY_OVERRIDE_FIELDS = new Set(['reserve', 'stop', 'highFiveHour']);
const POLICY_RESERVE_FOR_FIELDS = new Set(['mode', 'bots']);
const POLICY_UNKNOWN_FIELDS = new Set(['allowActive', 'allowMismatch', 'allowCoordinatorForWorkers']);

function firstUnknownField(
  record: Record<string, unknown>,
  allowed: Set<string>,
  path: string,
): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return `${path}.${key}`;
  }
  return null;
}

function requireField(record: Record<string, unknown>, key: string, path: string): string | null {
  return Object.prototype.hasOwnProperty.call(record, key) ? null : `${path}.${key}`;
}

function isPercentValue(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

/**
 * Field-level validation that mirrors the normalizer's numeric/type rules, so
 * the API can tell the owner *which* field is invalid instead of a generic
 * "policy is invalid". Returns the first offending dotted path.
 */
function firstInvalidPolicyField(raw: Record<string, unknown>): string | null {
  const defaults = raw.defaults as Record<string, unknown>;
  const reserve = defaults.reserve as Record<string, unknown>;
  const stop = defaults.stop as Record<string, unknown>;
  for (const key of ['fiveHour', 'weekly']) {
    if (!isPercentValue(reserve[key])) return `policy.defaults.reserve.${key}`;
  }
  for (const key of ['fiveHour', 'weekly', 'monthly']) {
    if (!isPercentValue(stop[key])) return `policy.defaults.stop.${key}`;
  }
  // Cross-field ordering: the server must reject a reserve gate that is at or
  // above the matching stop gate (reserve must be lower than stop).
  if ((reserve.fiveHour as number) >= (stop.fiveHour as number)) return 'policy.defaults.reserve.fiveHour';
  if ((reserve.weekly as number) >= (stop.weekly as number)) return 'policy.defaults.reserve.weekly';
  if (!isPercentValue(raw.highFiveHour)) return 'policy.highFiveHour';
  const maxCacheAge = raw.maxCacheAgeMinutes;
  if (
    typeof maxCacheAge !== 'number'
    || !Number.isFinite(maxCacheAge)
    || maxCacheAge <= 0
    || maxCacheAge > MAX_QUOTA_CACHE_AGE_MINUTES
  ) {
    return 'policy.maxCacheAgeMinutes';
  }
  if (raw.schemaVersion !== QUOTA_POLICY_SCHEMA_VERSION) return 'policy.schemaVersion';

  const unknown = raw.unknown as Record<string, unknown>;
  for (const key of ['allowActive', 'allowMismatch', 'allowCoordinatorForWorkers']) {
    if (typeof unknown[key] !== 'boolean') return `policy.unknown.${key}`;
  }
  const reserveFor = raw.reserveFor as Record<string, unknown>;
  if (reserveFor.mode !== 'main' && reserveFor.mode !== 'allCoordinators' && reserveFor.mode !== 'custom') {
    return 'policy.reserveFor.mode';
  }
  const bots = reserveFor.bots;
  if (!Array.isArray(bots)) return 'policy.reserveFor.bots';
  const seen = new Set<string>();
  for (let index = 0; index < bots.length; index += 1) {
    const entry = bots[index];
    if (typeof entry !== 'string' || !entry || entry !== entry.trim() || seen.has(entry)) {
      return `policy.reserveFor.bots[${index}]`;
    }
    seen.add(entry);
  }
  if (reserveFor.mode === 'custom' && bots.length === 0) return 'policy.reserveFor.bots';

  for (const [provider, value] of Object.entries(raw.overrides as Record<string, unknown>)) {
    if (!isRecord(value)) return `policy.overrides.${provider}`;
    if (value.highFiveHour !== undefined && !isPercentValue(value.highFiveHour)) {
      return `policy.overrides.${provider}.highFiveHour`;
    }
    for (const windowName of ['reserve', 'stop'] as const) {
      const nested = value[windowName];
      if (nested === undefined) continue;
      if (!isRecord(nested)) return `policy.overrides.${provider}.${windowName}`;
      const keys = windowName === 'reserve' ? ['fiveHour', 'weekly'] : ['fiveHour', 'weekly', 'monthly'];
      for (const key of keys) {
        if (nested[key] !== undefined && !isPercentValue(nested[key])) {
          return `policy.overrides.${provider}.${windowName}.${key}`;
        }
      }
    }
  }
  return null;
}

/**
 * Writer-side allowlist. The evaluator's normalizer accepts omitted optional
 * fields and ignores unknown keys; the writer must not, because a derived
 * provider set or a typo would silently become a different safety selection.
 * Returns the normalized policy or a deterministic rejection reason.
 */
export function validateQuotaPolicyForWrite(
  raw: unknown,
): { ok: true; policy: QuotaPolicyV1 } | { ok: false; code: 'INVALID_INPUT' | 'INVALID_POLICY'; reason: string } {
  if (!isRecord(raw)) return { ok: false, code: 'INVALID_INPUT', reason: 'policy-not-an-object' };

  const unknownRoot = firstUnknownField(raw, POLICY_ROOT_FIELDS, 'policy');
  if (unknownRoot) return { ok: false, code: 'INVALID_INPUT', reason: `unknown-field:${unknownRoot}` };

  const required: Array<[Record<string, unknown>, string, string]> = [
    [raw, 'schemaVersion', 'policy'],
    [raw, 'defaults', 'policy'],
    [raw, 'overrides', 'policy'],
    [raw, 'reserveFor', 'policy'],
    [raw, 'unknown', 'policy'],
    [raw, 'maxCacheAgeMinutes', 'policy'],
    [raw, 'zeroPercentWithoutResetIsUnknown', 'policy'],
    [raw, 'highFiveHour', 'policy'],
  ];
  for (const [record, key, path] of required) {
    const missing = requireField(record, key, path);
    if (missing) return { ok: false, code: 'INVALID_POLICY', reason: `missing-field:${missing}` };
  }

  for (const [key, allowed, path] of [
    ['defaults', new Set(['reserve', 'stop']), 'policy.defaults'],
    ['reserveFor', POLICY_RESERVE_FOR_FIELDS, 'policy.reserveFor'],
    ['unknown', POLICY_UNKNOWN_FIELDS, 'policy.unknown'],
  ] as Array<[string, Set<string>, string]>) {
    const value = raw[key];
    if (!isRecord(value)) return { ok: false, code: 'INVALID_POLICY', reason: `not-an-object:${path}` };
    const unknown = firstUnknownField(value, allowed, path);
    if (unknown) return { ok: false, code: 'INVALID_INPUT', reason: `unknown-field:${unknown}` };
  }

  const defaults = raw.defaults as Record<string, unknown>;
  const reserve = defaults.reserve;
  const stop = defaults.stop;
  if (!isRecord(reserve)) return { ok: false, code: 'INVALID_POLICY', reason: 'not-an-object:policy.defaults.reserve' };
  if (!isRecord(stop)) return { ok: false, code: 'INVALID_POLICY', reason: 'not-an-object:policy.defaults.stop' };
  const unknownReserve = firstUnknownField(reserve, POLICY_RESERVE_FIELDS, 'policy.defaults.reserve');
  if (unknownReserve) return { ok: false, code: 'INVALID_INPUT', reason: `unknown-field:${unknownReserve}` };
  const unknownStop = firstUnknownField(stop, POLICY_STOP_FIELDS, 'policy.defaults.stop');
  if (unknownStop) return { ok: false, code: 'INVALID_INPUT', reason: `unknown-field:${unknownStop}` };
  for (const [record, keys, path] of [
    [reserve, ['fiveHour', 'weekly'], 'policy.defaults.reserve'],
    [stop, ['fiveHour', 'weekly', 'monthly'], 'policy.defaults.stop'],
    [raw.reserveFor as Record<string, unknown>, ['mode', 'bots'], 'policy.reserveFor'],
    [raw.unknown as Record<string, unknown>, ['allowActive', 'allowMismatch', 'allowCoordinatorForWorkers'], 'policy.unknown'],
  ] as Array<[Record<string, unknown>, string[], string]>) {
    for (const key of keys) {
      const missing = requireField(record, key, path);
      if (missing) return { ok: false, code: 'INVALID_POLICY', reason: `missing-field:${missing}` };
    }
  }

  if (!isRecord(raw.overrides)) return { ok: false, code: 'INVALID_POLICY', reason: 'not-an-object:policy.overrides' };
  for (const [provider, value] of Object.entries(raw.overrides)) {
    const path = `policy.overrides.${provider}`;
    if (!isNonBlankString(provider)) {
      return { ok: false, code: 'INVALID_INPUT', reason: `invalid-provider-key:${path}` };
    }
    if (!isRecord(value)) return { ok: false, code: 'INVALID_POLICY', reason: `not-an-object:${path}` };
    const unknown = firstUnknownField(value, POLICY_OVERRIDE_FIELDS, path);
    if (unknown) return { ok: false, code: 'INVALID_INPUT', reason: `unknown-field:${unknown}` };
    for (const window of ['reserve', 'stop'] as const) {
      const nested = value[window];
      if (nested === undefined) continue;
      if (!isRecord(nested)) return { ok: false, code: 'INVALID_POLICY', reason: `not-an-object:${path}.${window}` };
      const allowed = window === 'reserve' ? POLICY_RESERVE_FIELDS : POLICY_STOP_FIELDS;
      const nestedUnknown = firstUnknownField(nested, allowed, `${path}.${window}`);
      if (nestedUnknown) return { ok: false, code: 'INVALID_INPUT', reason: `unknown-field:${nestedUnknown}` };
    }
  }

  const bots = (raw.reserveFor as Record<string, unknown>).bots;
  if (!Array.isArray(bots)) return { ok: false, code: 'INVALID_POLICY', reason: 'bots-not-array' };

  // Field-level check before the normalizer so the API can name the field.
  const invalidField = firstInvalidPolicyField(raw);
  if (invalidField) return { ok: false, code: 'INVALID_POLICY', reason: `invalid-field:${invalidField}` };

  // The normalizer enforces ranges, switch types, duplicates and custom mode.
  const policy = normalizeQuotaPolicy(raw);
  if (!policy) return { ok: false, code: 'INVALID_POLICY', reason: 'normalizer-rejected' };
  return { ok: true, policy };
}

export type QuotaPolicyParseResult =
  | { ok: true; file: QuotaPolicyFile }
  | { ok: false; reason: string };

const QUOTA_POLICY_ENVELOPE_FIELDS = new Set([...POLICY_ROOT_FIELDS, 'revision', 'updatedAt']);

/**
 * Strict reader for the stored file. Validates the complete persisted envelope
 * and then reuses the writer allowlist for the policy body: persisted data must
 * never be repaired by the evaluator's permissive normalizer.
 */
export function parseQuotaPolicyFile(raw: unknown): QuotaPolicyParseResult {
  if (!isRecord(raw)) return { ok: false, reason: 'not-an-object' };
  for (const key of Object.keys(raw)) {
    if (!QUOTA_POLICY_ENVELOPE_FIELDS.has(key)) return { ok: false, reason: `unknown-field:${key}` };
  }
  if (raw.schemaVersion !== QUOTA_POLICY_SCHEMA_VERSION) return { ok: false, reason: 'bad-schema-version' };
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    return { ok: false, reason: 'bad-revision' };
  }
  if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) {
    return { ok: false, reason: 'bad-updated-at' };
  }
  const { revision, updatedAt, ...policyBody } = raw;
  const validated = validateQuotaPolicyForWrite(policyBody);
  if (!validated.ok) return { ok: false, reason: `invalid-policy:${validated.reason}` };
  return {
    ok: true,
    file: {
      schemaVersion: QUOTA_POLICY_SCHEMA_VERSION,
      revision,
      updatedAt,
      policy: validated.policy,
    },
  };
}

/** Documented defaults as a fresh, frozen snapshot (missing file). */
export function defaultQuotaPolicySnapshot(): QuotaPolicySnapshot {
  return deepFreeze({
    exists: false,
    revision: 0,
    updatedAt: null,
    corrupt: false,
    policy: cloneDefaultQuotaPolicy(),
  });
}

export function cloneDefaultQuotaPolicy(): QuotaPolicyV1 {
  return {
    schemaVersion: 1,
    defaults: {
      reserve: { ...DEFAULT_QUOTA_POLICY.defaults.reserve },
      stop: { ...DEFAULT_QUOTA_POLICY.defaults.stop },
    },
    overrides: {},
    reserveFor: {
      mode: DEFAULT_QUOTA_POLICY.reserveFor.mode,
      bots: [...DEFAULT_QUOTA_POLICY.reserveFor.bots],
    },
    unknown: { ...DEFAULT_QUOTA_POLICY.unknown },
    maxCacheAgeMinutes: DEFAULT_QUOTA_POLICY.maxCacheAgeMinutes,
    zeroPercentWithoutResetIsUnknown: DEFAULT_QUOTA_POLICY.zeroPercentWithoutResetIsUnknown,
    highFiveHour: DEFAULT_QUOTA_POLICY.highFiveHour,
  };
}

function addProvider(
  map: Map<string, { provider: string; sources: string[]; bots: string[] }>,
  provider: string | null | undefined,
  source: string,
  bot?: string,
): boolean {
  const key = typeof provider === 'string' ? provider.trim() : '';
  if (!key) return false;
  const entry = map.get(key) ?? { provider: key, sources: [], bots: [] };
  if (!entry.sources.includes(source)) entry.sources.push(source);
  if (bot && !entry.bots.includes(bot)) entry.bots.push(bot);
  map.set(key, entry);
  return true;
}

/**
 * Pure `reserveFor` display derivation. Mirrors `resolveReserveProviders` but
 * keeps provenance and unresolved custom bot IDs for the UI. Never reads Orca.
 */
export function deriveReserveProviderDisplay(
  policy: QuotaPolicyV1,
  sources: ReserveProviderSources = {},
  botProviders: Record<string, string | null | undefined> = {},
): QuotaReserveProviderDisplay {
  const map = new Map<string, { provider: string; sources: string[]; bots: string[] }>();
  const unresolvedBots: string[] = [];
  const main = typeof sources.mainCoordinatorProvider === 'string'
    ? sources.mainCoordinatorProvider.trim()
    : '';
  const departmentHeads = Array.isArray(sources.departmentHeadProviders)
    ? sources.departmentHeadProviders
    : [];

  if (policy.reserveFor.mode === 'main') {
    addProvider(map, main, 'mainCoordinator');
  } else if (policy.reserveFor.mode === 'custom') {
    for (const bot of policy.reserveFor.bots) {
      const resolved = addProvider(map, botProviders[bot], 'customBot', bot);
      if (!resolved && !unresolvedBots.includes(bot)) unresolvedBots.push(bot);
    }
  } else {
    addProvider(map, main, 'mainCoordinator');
    for (const provider of departmentHeads) addProvider(map, provider, 'departmentHead');
  }

  const providers = [...map.values()].map((entry) => deepFreeze({
    provider: entry.provider,
    sources: [...entry.sources],
    bots: [...entry.bots],
  }));
  const reserveProviders = providers.map((entry) => entry.provider);
  const dispatchBlocked = policy.reserveFor.mode === 'custom'
    ? unresolvedBots.length > 0 || reserveProviders.length === 0
    : reserveProviders.length === 0;
  return deepFreeze({
    mode: policy.reserveFor.mode,
    reserveProviders,
    providers,
    unresolvedBots,
    dispatchBlocked,
  });
}

// ---------------------------------------------------------------------------
// Profile compatibility projection
// ---------------------------------------------------------------------------

export type EffectiveProfileBlockedReason =
  | 'invalid-context'
  | 'bindings-corrupt'
  | 'binding-profile-missing'
  /** No usable `active-profile.json` / active record for an inheriting context. */
  | 'active-profile-missing'
  /** The active record exists but its canonical `profiles/<id>.json` cannot be loaded. */
  | 'active-profile-unresolvable';

/**
 * Dispatch-facing resolution. `blocked` must never be treated as inheritance:
 * `profile` is `null` and `source` is `none` so a caller cannot fall through to
 * the active profile by accident.
 */
export interface EffectiveProfileResolution {
  readonly status: 'resolved' | 'blocked';
  readonly reason: EffectiveProfileBlockedReason | null;
  readonly profile: Profile | null;
  readonly source: 'project-override' | 'active' | 'none';
  readonly binding: ProjectBinding | null;
  readonly activeProfileId: string | null;
  /** A binding named a profile that cannot be found. */
  readonly bindingProfileMissing: boolean;
}

export interface ProfilesProjectionSnapshot {
  readonly profiles: readonly Profile[];
  readonly active: ActiveProfile | null;
}

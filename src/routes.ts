// W3 · REST API route handlers (v2).
//
// Every handler assumes the security middleware in `server-v2.ts` already
// enforced the access rules declared in the route table below:
//   - `public`: reachable from the public Funnel without a session
//   - `auth`: requires a password session or a paired-device pass
//   - `health`: direct loopback OR authenticated
//   - `loopbackOnly`: direct loopback only (403 otherwise, even if authenticated)
//
// The pairing/eight-device flows, remote-access switching and the login
// rate-limit wiring all live here; `server-v2.ts` owns sockets, cookies,
// static files and guard enforcement.

import { readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  DEFAULT_BIND_HOST,
  DEVICE_COOKIE_MAX_AGE_SEC,
  PASSWORD_MAX_LEN,
  PASSWORD_MIN_LEN,
  SESSION_REMEMBER_MS,
  SESSION_WEB_MS,
  SOURCE_PATH_FIELDS,
  type ActiveProfile,
  type BlockedRule,
  type Choice,
  type OptionsPayload,
  type OwnerCredentialProof,
  type Profile,
  type RemoteAccessMode,
  type Settings,
} from './types';
import { canonicalProfileId, defaultProfile, ProfileRevisionConflictError, ProfileRollbackError, ProfileSaveNotStartedError, PROFILE_CREATE_REVISION, Store, verifyPasswordAsync } from './store';
import { getAllowedReadRoots, evaluateWarnings, validateAllowedReadPath, assertSelectableProfileChoices } from './policy';
import { isContainedPath } from './path-containment';
import { foldIdentifierText, foldTextWithIndexMap } from './unicode-case-fold';
import type { AuthRateLimiter } from './rate-limit';
import { listBots, listBotsStrict, listLocalBots, type CliRunner, type DiscoveredBot } from './adapters/orca-cli';
import {
  departmentKey,
  emptyDepartmentsConfig,
  loadDepartmentsConfig,
  normalizeDepartmentsConfig,
  saveDepartmentsConfig,
  syncDepartments,
  type DepartmentsConfig,
  type DepartmentsSyncResult,
  type SundayDepartmentsFile,
} from './adapters/departments';
import {
  getQuotaSnapshot,
  sanitizeQuotaSnapshotForResponse,
  sanitizeQuotaThresholdsForResponse,
  type QuotaSnapshot,
} from './adapters/quota';
import {
  QUOTA_POLICY_ENVELOPE_KEYS,
  invalidQuotaPolicyFallback,
  resolveReserveProviders,
  type QuotaPolicyV1,
  type QuotaRole,
} from './quota-policy';
import {
  deriveReserveProviderDisplay,
  type QuotaReserveProviderDisplay,
} from './oabc-store';
import {
  applyRemoteAccessMode,
  CLOUDFLARE_QUICK_TUNNEL_HOST,
  getRemoteAccessStatus,
  type ApplyRemoteAccessResult,
  type RemoteAccessStatus,
} from './adapters/remote-access';
import { reorderByQuota } from './adapters/autopick';
import type { OabcLiveReadService } from './oabc-live-read';
import { oabcBotWork, phoneSummary } from './oabc-bot-work';
import { buildOwnerNames, oabcOwnerLists } from './oabc-owner-view';
import {
  approvedDisplayLabel,
  botDisplayName,
  departmentWarningLabel,
  deviceStreamIdentity,
  LOOPBACK_BYPASS_STREAM_IDENTITY,
  opaqueDisplayId,
  providerDisplayLabel,
  PUBLIC_PROVIDER_LABELS,
  safeAgentLabel,
  safeOwnerDisplayNameCandidate,
  sessionStreamIdentity,
} from './oabc-live-read';
import {
  handleOabcRecoverConfirm, handleOabcRecoverPreview, handleOabcWriteConfirm,
  handleOabcWriteInterrupted, handleOabcWriteKeep, handleOabcWritePreview, handleOabcWriteSecretApproval,
  isOabcOwnerReauthOperation, localBotsCliRunner, mintOabcOwnerReauthGrant, runOabcRoute,
  type OabcWriteRuntime,
} from './oabc-write-routes';
import { getOabcFeatureFlags } from './oabc-feature-flags';
import { resolveLocalBotTargets } from './oabc-rules-target';
import { checkContainedPath } from './oabc-path-guard';
import {
  BACKUP_CATEGORIES, isValidBackupBotId, verifySnapshotDirectory,
  type BackupCategory, type BackupRootCapability,
} from './oabc-backup';
import { validateBackupFolder, type BackupProtectedRoots, type BackupSameDiskProbe } from './oabc-backup-folder';
import {
  BackupSettingsMigrationError, backupFolderView, rejectBackupFolderFailure, resolveLiveBackupProtectedRoots,
  resolveOabcBackupInstallLayout, type BackupSettingsRejection, type OabcBackupInstallLayout,
  type SettingsUpdateRequest,
} from './oabc-backup-settings';
import {
  getBackupStatus, readBackupWindowsNotificationsSetting, setBackupWindowsNotificationsReader,
} from './oabc-backup-notify';
import {
  buildOabcBackupFailureResult, getOabcBackupScheduleStatus, resolveOabcBackupDueKeyForFailure,
  runOabcBackupJob, type OabcBackupRunResult,
} from './oabc-backup-schedule';
export { resolveOabcBackupInstallLayout, type OabcBackupInstallLayout };

export const AUTH_BODY_LIMIT = 16 * 1024;
export const DATA_BODY_LIMIT = 1024 * 1024;
const DEPARTMENTS_CONFIG_FILE = 'departments-config.json';
// Every mode that changes connector trust or exposure (public Funnel,
// Cloudflare tunnel, and the Tailscale Serve URL/trust) needs a fresh
// per-action owner proof. Only `off` is exempt.
const OWNER_REAUTH_REMOTE_MODES: ReadonlySet<RemoteAccessMode> = new Set([
  'tailscale-funnel',
  'tailscale-serve',
  'cloudflare-tunnel',
]);
const RESTORE_DISABLED_ERROR = 'การกู้คืนจากไฟล์สำรองถูกปิดไว้ในรุ่นนี้ (restore capability OFF)';
const PC_ONLY_SETTINGS_ERROR = 'แก้ไขช่องทางระยะไกล พอร์ตเซิร์ฟเวอร์ หรือการตั้งค่าโปรแกรมได้เฉพาะบนเครื่องคอมหลักเท่านั้น';

// S1 will widen the adapter signatures with `listenPort`; keep the call site
// ready so the real listener port is passed as soon as that branch merges.
type RemoteAccessStatusWithPort = (
  settings: Settings,
  cliRunner?: CliRunner,
  listenPort?: number,
) => Promise<RemoteAccessStatus>;
type ApplyRemoteAccessWithPort = (
  mode: RemoteAccessMode,
  settings: Settings,
  cliRunner?: CliRunner,
  listenPort?: number,
) => Promise<ApplyRemoteAccessResult>;
const getRemoteAccessStatusWithPort = getRemoteAccessStatus as RemoteAccessStatusWithPort;
const applyRemoteAccessModeWithPort = applyRemoteAccessMode as ApplyRemoteAccessWithPort;

export interface ApiAuth {
  authenticated: boolean;
  token: string | null;
  method: 'password' | 'device' | 'loopback-bypass' | null;
  deviceId: string | null;
}

export interface ApiRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  store: Store;
  auth: ApiAuth;
  loopbackDirect: boolean;
  https: boolean;
  clientKey: string;
  isRemote: boolean;
  rateLimiter: AuthRateLimiter;
  /** Remote access; a fake provider outside the live installation. */
  cliRunner: CliRunner;
  /** Reads of this PC's own Orca; falls back to `cliRunner`. Never for remote access. */
  localCliRunner?: CliRunner;
  now: () => number;
  /** Port the HTTP listener actually bound to (may differ from settings.json). */
  listenPort: number;
  /** Injectable progressive-delay timer so tests never wait real seconds. */
  delay: (ms: number) => Promise<void>;
  /** Per-server real read-only OABC snapshot + change feed. */
  oabcLiveRead: OabcLiveReadService;
  /** Test-only separate-disk override for real-server backup routes (never set in production). */
  oabcBackupSameDiskProbe?: BackupSameDiskProbe;
}

export interface ApiRoute {
  id: string;
  method: string;
  pattern: RegExp;
  access: 'public' | 'auth' | 'health';
  loopbackOnly: boolean;
  handler: (ctx: ApiRouteContext, params: string[]) => Promise<void>;
}

export class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor(readonly limitBytes: number) {
    super(`ข้อมูลที่ส่งมามีขนาดใหญ่เกินกำหนด (สูงสุด ${limitBytes} ไบต์)`);
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidJsonError extends Error {
  readonly status = 400;
  constructor() {
    super('ข้อมูล JSON ไม่ถูกต้อง');
    this.name = 'InvalidJsonError';
  }
}

export class UnsupportedMediaTypeError extends Error {
  readonly status = 415;
  constructor() {
    super('ต้องส่งข้อมูลเป็น application/json');
    this.name = 'UnsupportedMediaTypeError';
  }
}

/** `application/json` or `application/json; charset=...` only. */
export function isJsonContentType(req: IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return false;
  return raw.split(';')[0].trim().toLowerCase() === 'application/json';
}

/** True when the request advertises a non-empty body. */
export function hasRequestBody(req: IncomingMessage): boolean {
  const length = Number(req.headers['content-length'] ?? 0);
  return (Number.isFinite(length) && length > 0) || req.headers['transfer-encoding'] !== undefined;
}

// ---------------------------------------------------------------------------
// Small HTTP helpers
// ---------------------------------------------------------------------------

/**
 * Text redaction helper for values that a route explicitly decided to echo.
 * Every handler builds its response from an explicit allowlist of named
 * fields; `sendJson` no longer walks the payload. These helpers let an
 * allowlisted free-text field (a warning, a profile name, a block reason) be
 * checked against identifiers the server has learned, without any structural
 * deep walk and without ever turning shared references into a string.
 */
const BOT_OPAQUE_RE = /^bot_[a-f0-9]{8}$/;
const BOT_LABEL_RE = /^Bot \(bot_[a-f0-9]{8}\)$/;
/**
 * A profile name that is only the server's opaque projection. The Legacy copy
 * action appends ` (copy)` to whatever name it shows, so any suffix after the
 * label must be treated as part of the projection too (L-1).
 */
const PROFILE_LABEL_RE = /^Profile \(prof_[a-f0-9]{8}\)/i;

/** The store's specific duplicate-name message (PC owner keeps it, L-2). */
const DUPLICATE_PROFILE_NAME_ERROR = 'มีชื่อโปรไฟล์นี้แล้ว';
/** Generic remote profile-save failure; one identical body for every cause. */
const GENERIC_PROFILE_SAVE_ERROR = 'บันทึกโปรไฟล์ไม่สำเร็จ กรุณาตรวจสอบข้อมูล';

/**
 * Raw identifiers the server has seen while building a projection or profile
 * response. The values themselves are never part of a response; the registry
 * only lets an explicit text field redact a value that embeds one.
 */
const outboundRawIdentifiers = new Map<string, string>();
/** NFKC + Unicode-case-folded key → display, so a folded match still finds its projection. */
const outboundRawIdentifierDisplaysByKey = new Map<string, string>();
const outboundRawIdentifierKinds = new Map<string, OutboundIdentifierKind>();
/**
 * M-1: values that are identifiers in their own right (bot IDs, department keys,
 * agent slugs, quota pool/group names, non-public provider keys), lowercased.
 * Bot and profile display names are registered for free-text redaction but are
 * deliberately not in this set, so a display name is only excluded from the
 * scrub when it is not exactly another registered identifier.
 */
const outboundStructuralIdentifiers = new Set<string>();
/**
 * P3-11: raw bot IDs (not display names), lowercased. A bot's own derived
 * department key may equal its own display name, but a display name that equals
 * ANY raw bot ID must still keep the opaque label; this set separates the two
 * after the structure registry has already collapsed both to one value.
 */
const outboundBotRawIdentifiers = new Set<string>();
/**
 * P3-11/F3: every kind that registered a structural value. A display name that
 * equals a structural identifier may only be shown to the owner when the value
 * is the bot's own raw ID or its own (derived or bound) department key and no
 * other kind — pool id, account group, agent slug, provider key — registered
 * the same text. Tracking kinds instead of one flat set keeps that exemption
 * from widening after `/api/state` has learned the whole catalog.
 */
const outboundStructuralIdentifierKinds = new Map<string, Set<OutboundIdentifierKind>>();
let outboundIdentifierPattern: RegExp | null = null;
let outboundIdentifierPatternDirty = true;
/**
 * Bot IDs/names and department keys are structural identifiers that earlier
 * rounds already scrubbed from an owner-entered profile name. Agent slugs and
 * quota pool/group names are product-like words (`flash`, `pro`) whose
 * redaction must never touch a value that round-trips to disk, so they are
 * excluded from this narrower pattern.
 */
const PROFILE_TEXT_IDENTIFIER_KINDS: ReadonlySet<OutboundIdentifierKind> = new Set(['bot', 'dept']);
/**
 * Free-text reasons/warnings/errors must redact a long identifier even when the
 * owner or the server joined it to `-`, `_` or a letter/digit (`slug-v2`,
 * `pool_old`, `key77`). Identifiers shorter than this threshold stay whole-token
 * matches so a short product word cannot rewrite ordinary prose.
 */
const FREE_TEXT_SUBSTRING_MIN_LENGTH = 4;
let outboundProfileIdentifierPattern: RegExp | null = null;
let outboundProfileIdentifierPatternDirty = true;
let outboundBotIdentifiersLoaded = false;

/** Clear per-server learnings so one server's identifiers never leak into another's responses. */
export function resetOutboundScrubRegistry(): void {
  outboundRawIdentifiers.clear();
  outboundRawIdentifierDisplaysByKey.clear();
  outboundRawIdentifierKinds.clear();
  outboundStructuralIdentifiers.clear();
  outboundStructuralIdentifierKinds.clear();
  outboundBotRawIdentifiers.clear();
  outboundIdentifierPattern = null;
  outboundIdentifierPatternDirty = true;
  outboundProfileIdentifierPattern = null;
  outboundProfileIdentifierPatternDirty = true;
  outboundBotIdentifiersLoaded = false;
}

type OutboundIdentifierKind = 'bot' | 'dept' | 'agent' | 'pool' | 'group' | 'provider' | 'profile';

function outboundDisplayValue(value: string, kind: OutboundIdentifierKind): string {
  switch (kind) {
    case 'bot':
      return botDisplayName(value, opaqueDisplayId(value, 'bot'));
    case 'dept':
      return opaqueDisplayId(value, 'dept');
    case 'agent':
      return opaqueDisplayId(value, 'agent');
    case 'pool':
      return opaqueDisplayId(value, 'pool');
    case 'group':
      return opaqueDisplayId(value, 'group');
    case 'provider':
      return opaqueDisplayId(value, 'provider');
    case 'profile':
      return `Profile (${opaqueDisplayId(value, 'prof')})`;
  }
}

function registerOutboundRawIdentifier(
  raw: unknown,
  kind: OutboundIdentifierKind,
  isDisplayName = false,
  displayValue?: string,
): void {
  if (typeof raw !== 'string') return;
  const value = raw.trim();
  // Any non-empty identifier is redacted: a 1–3 character bot ID, bot name or
  // department key can still be embedded in a warning/reason/message.
  if (!value) return;
  if (BOT_OPAQUE_RE.test(value) || BOT_LABEL_RE.test(value)
    || /^(?:dept|agent|pool|group|provider)_[a-f0-9]{8}$/.test(value)) return;
  // A value can be learned first as a display name and only later as a real
  // identifier (bot names are registered before the quota/agent catalogs), so
  // mark it structural even when the identifier map already has it.
  const normalized = value.normalize('NFKC').trim().toLowerCase();
  if (!isDisplayName) {
    outboundStructuralIdentifiers.add(normalized);
    // P3-11/F3: remember every kind that registered this value, so a display
    // name equal to a bot's own department key can be exempted without also
    // exempting the same text when it is a pool id, group name or agent slug.
    const kinds = outboundStructuralIdentifierKinds.get(normalized) ?? new Set<OutboundIdentifierKind>();
    kinds.add(kind);
    outboundStructuralIdentifierKinds.set(normalized, kinds);
  }
  // P3-11: remember real bot IDs even when the same text was learned first as a
  // department key (a discovered department key is derived from a bot name).
  if (kind === 'bot' && !isDisplayName) outboundBotRawIdentifiers.add(normalized);
  if (outboundRawIdentifiers.has(value)) return;
  outboundRawIdentifiers.set(value, displayValue ?? outboundDisplayValue(value, kind));
  outboundRawIdentifierDisplaysByKey.set(foldIdentifierText(value), displayValue ?? outboundDisplayValue(value, kind));
  outboundRawIdentifierKinds.set(value, kind);
  outboundIdentifierPatternDirty = true;
  outboundProfileIdentifierPatternDirty = true;
}

/**
 * L-4: a profile name is an owner-entered display value, but it is also a real
 * name that must not leak through an owner-typed blocklist reason. Register it
 * as a non-structural display identifier whose projection is derived from the
 * profile id (not from the name) so the replacement is the same fixed opaque
 * label every other route uses.
 */
function registerProfileNameIdentifier(profile: { id?: unknown; name?: unknown }): void {
  const rawName = typeof profile?.name === 'string' ? profile.name.trim() : '';
  const rawId = typeof profile?.id === 'string' ? profile.id.trim() : '';
  if (!rawName || !rawId) return;
  // L-C: a raw profile UUID can be embedded in owner free text (a blocklist
  // reason copied from a log or support note). Register it as a non-structural
  // identifier whose projection is the same opaque `prof_<sha8>` id every
  // other field uses, so both the PC and paired export scrub it from reasons.
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(rawId)) {
    registerOutboundRawIdentifier(rawId, 'profile', true, opaqueDisplayId(rawId, 'prof'));
  }
  if (PROFILE_LABEL_RE.test(rawName)) return;
  registerOutboundRawIdentifier(rawName, 'profile', true, `Profile (${opaqueDisplayId(rawId, 'prof')})`);
}

function escapeIdentifierPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds one single-pass matcher over every known identifier, longest first.
 *
 * `whole-token` mode requires the characters before and after to not be a
 * letter, digit, `_` or `-`. It is used for owner-entered profile names, which
 * round-trip to disk, so a pool/group word such as `flash` or `pro` never
 * matches inside `gemini-3-flash` or an ordinary word (`quality`).
 *
 * `free-text` mode matches long identifiers as plain substrings, so a stored
 * blocklist reason or warning that embeds `agent-42-v2`, `pool_88_old` or
 * `key-77x` is still redacted (a whole-token boundary let those forms through).
 * The longest identifier wins at a given position, and replacing through a
 * callback (not sequentially over the growing string) means one replacement is
 * never re-scrubbed.
 */
function buildIdentifierPattern(
  kinds?: ReadonlySet<OutboundIdentifierKind>,
  mode: 'whole-token' | 'free-text' = 'whole-token',
  excluded?: ReadonlySet<string>,
  flags = 'g',
  completeTokenKeys?: ReadonlySet<string>,
): RegExp | null {
  // M-1: match the folded form, not the raw string. Case and compatibility
  // variants (and non-BMP code points) therefore resolve to the same entry as
  // the replacement lookup, which is also keyed by the folded value.
  const excludedKeys = new Set(Array.from(excluded ?? []).map((value) => foldIdentifierText(value)));
  const entries = Array.from(outboundRawIdentifiers.keys())
    .filter((raw) => !kinds || kinds.has(outboundRawIdentifierKinds.get(raw) ?? 'bot'))
    .map((raw) => foldIdentifierText(raw))
    .filter((folded) => folded && !excludedKeys.has(folded))
    .sort((left, right) => right.length - left.length);
  const unique = Array.from(new Set(entries));
  if (unique.length === 0) return null;
  const alternatives = unique.map((folded) => {
    const escaped = escapeIdentifierPattern(folded);
    if (mode === 'free-text' && folded.length >= FREE_TEXT_SUBSTRING_MIN_LENGTH) {
      // Backup sanitization opts in to a hex-aware complete-token match for the
      // actual exported profile UUIDs. Live responses pass no complete-token
      // keys and keep the foundation's unrestricted plain-substring matcher.
      if (completeTokenKeys?.has(folded)) {
        return `(?<![0-9a-f])(?:${escaped})(?![0-9a-f])`;
      }
      return escaped;
    }
    return `(?<![A-Za-z0-9_-])(?:${escaped})(?![A-Za-z0-9_-])`;
  });
  return new RegExp(alternatives.join('|'), flags);
}

function outboundScrubPattern(): RegExp | null {
  if (!outboundIdentifierPatternDirty) return outboundIdentifierPattern;
  outboundIdentifierPatternDirty = false;
  // L-4/M-1: owner-typed text can use any casing or compatibility form, so the
  // matcher runs over the NFKC + case-folded text; the replacement itself is
  // spliced back into the original (NFKC-normalized) text.
  outboundIdentifierPattern = buildIdentifierPattern(undefined, 'free-text');
  return outboundIdentifierPattern;
}

/** Pattern for owner-entered profile names: bots and department keys only. */
function outboundProfileTextPattern(): RegExp | null {
  if (!outboundProfileIdentifierPatternDirty) return outboundProfileIdentifierPattern;
  outboundProfileIdentifierPatternDirty = false;
  outboundProfileIdentifierPattern = buildIdentifierPattern(PROFILE_TEXT_IDENTIFIER_KINDS);
  return outboundProfileIdentifierPattern;
}

function registerProfileRawIdentifiers(profile: unknown): void {
  const record = profile && typeof profile === 'object' ? profile as Record<string, any> : null;
  // Low-1: a stored non-standard `coordinatorProvider` (settings or active
  // profile) is a provider key, so it gets the same `provider_<sha8>` reason
  // projection as every other identifier. Public keys stay readable.
  registerProviderIdentifier(record?.coordinatorProvider);
  const departments = record?.departments;
  if (!departments || typeof departments !== 'object') return;
  for (const [key, department] of Object.entries(departments as Record<string, any>)) {
    if (!/^dept_[a-f0-9]{8}$/.test(key)) registerOutboundRawIdentifier(key, 'dept');
    if (department && typeof department === 'object') {
      registerOutboundRawIdentifier(department.bot, 'bot', true);
      registerOutboundRawIdentifier(department.botName, 'bot', true);
      const escalation = department.escalation && typeof department.escalation === 'object'
        ? department.escalation
        : {};
      for (const list of [department.workers, department.reviewers, escalation.escalationWorkers]) {
        if (!Array.isArray(list)) continue;
        for (const choice of list) registerAgentIdentifier(choice && choice.agent);
      }
    }
  }
}

/**
 * Registers only internal agent slugs. A public product label (`codex`,
 * `claude`, ...) is legitimate prose and stays readable; anything the response
 * projection would collapse to `agent` is private and must not leak through a
 * blocklist reason or warning. A key that is also a public provider key (for
 * example `antigravity`, listed as an agent id by some catalogs) is public
 * vocabulary too, so it stays readable (Low-2).
 */
function registerAgentIdentifier(raw: unknown): void {
  if (typeof raw !== 'string') return;
  const value = raw.trim();
  if (!value || value === 'agent') return;
  if (SAFE_OPTION_PROVIDER_KEYS.has(value.normalize('NFKC').trim().toLowerCase())) return;
  if (safeAgentLabel(value) !== 'agent') return;
  registerOutboundRawIdentifier(value, 'agent');
}

/**
 * Low-1: a provider key outside the closed public vocabulary is an internal
 * identifier. Register it so an owner-written blocklist reason that embeds it
 * gets the same opaque `provider_<sha8>` projection as quota pools and agent
 * slugs. Public provider keys are product names and remain readable prose.
 */
function registerProviderIdentifier(raw: unknown): void {
  if (typeof raw !== 'string') return;
  const value = raw.trim();
  if (!value) return;
  if (SAFE_OPTION_PROVIDER_KEYS.has(value.normalize('NFKC').trim().toLowerCase())) return;
  registerOutboundRawIdentifier(value, 'provider');
}

/** Registers every agent id the external options catalog knows as private. */
function registerOptionsRawIdentifiers(options: unknown): void {
  const record = options && typeof options === 'object'
    ? (options as Record<string, any>).optionsByProvider
    : null;
  if (!record || typeof record !== 'object') return;
  for (const [providerId, provider] of Object.entries(record)) {
    // Low-1: the catalog provider key itself is redacted in reason text when
    // it is outside the public vocabulary.
    registerProviderIdentifier(providerId);
    if (!provider || typeof provider !== 'object') continue;
    const agentIds = (provider as Record<string, any>).agentIds;
    if (Array.isArray(agentIds)) for (const id of agentIds) registerAgentIdentifier(id);
  }
}

/**
 * Registers the raw quota pool ids and their account-group names so a stored
 * blocklist reason or an Auto-pick reason can never relay them. The same raw
 * pool becomes the opaque `pool_<sha8>` id that `/api/quota` uses.
 */
function registerQuotaRawIdentifiers(snapshot: { units?: unknown; thresholds?: unknown } | null): void {
  if (!snapshot || typeof snapshot !== 'object') return;
  if (Array.isArray(snapshot.units)) {
    for (const unit of snapshot.units) {
      if (unit && typeof unit === 'object') registerOutboundRawIdentifier((unit as Record<string, any>).pool, 'pool');
    }
  }
  const thresholds = snapshot.thresholds && typeof snapshot.thresholds === 'object'
    ? snapshot.thresholds as Record<string, any>
    : null;
  const pools = thresholds?.antigravityPools;
  if (!pools || typeof pools !== 'object') return;
  for (const [pool, group] of Object.entries(pools as Record<string, unknown>)) {
    registerOutboundRawIdentifier(pool, 'pool');
    registerOutboundRawIdentifier(group, 'group');
  }
}

/**
 * Loads the live bot list once per server so an explicitly rendered free-text
 * field (warning, profile name, block reason) can redact an embedded raw ID.
 * A failed CLI call simply leaves the already-known identifiers in place.
 */
async function ensureOutboundBotIdentifiers(cliRunner: CliRunner): Promise<void> {
  if (outboundBotIdentifiersLoaded) return;
  try {
    const bots = await listBots(cliRunner);
    for (const bot of bots) {
      registerOutboundRawIdentifier(bot.id, 'bot');
      registerOutboundRawIdentifier(bot.name, 'bot', true);
    }
    outboundBotIdentifiersLoaded = true;
  } catch {
    // No live list: keep whatever the projection/body already registered.
  }
}

/**
 * M1/N5: one registration pass for every emitter of free-text reason/warning
 * output. Lazy per-route registration missed the first request after a cold
 * start (for example `/api/auth/pc-policy`) and route-specific gaps left agent
 * slugs or pool/group names unlearned. Callers may pass values they already
 * loaded so a handler does not read the same file twice.
 */
async function registerAllOutboundIdentifiers(
  ctx: ApiRouteContext,
  known: {
    profiles?: Profile[];
    active?: ActiveProfile | null;
    options?: unknown;
    quota?: QuotaSnapshot | null;
    settings?: Settings;
  } = {},
): Promise<void> {
  await ensureOutboundBotIdentifiers(ctx.localCliRunner ?? ctx.cliRunner);
  try {
    const profiles = known.profiles ?? await ctx.store.listProfiles();
    for (const profile of profiles) {
      registerProfileRawIdentifiers(profile);
      registerProfileNameIdentifier(profile);
    }
    const active = known.active !== undefined ? known.active : await ctx.store.activeProfile();
    registerProfileRawIdentifiers(active);
    if (active) registerProfileNameIdentifier(active);
  } catch {
    // Keep whatever identifiers are already known.
  }
  try {
    // Low-1: the stored coordinator provider is a provider key, not a display
    // value, so learn it before any blocklist reason is projected.
    const settings = known.settings ?? await ctx.store.getSettings();
    registerProviderIdentifier(settings.coordinatorProvider);
  } catch {
    // A settings read failure leaves the known identifiers in place.
  }
  try {
    registerOptionsRawIdentifiers(known.options !== undefined ? known.options : await ctx.store.options());
  } catch {
    // An unreadable catalog leaves the known identifiers in place.
  }
  try {
    registerQuotaRawIdentifiers(known.quota !== undefined ? known.quota : await quotaSnapshot(ctx));
  } catch {
    // An unreadable quota snapshot leaves the known identifiers in place.
  }
}

function scrubEmbeddedIdentifiers(
  value: string,
  pattern: RegExp | null,
  replacementFor?: (match: string) => string,
): string {
  if (!value || !pattern) return value;
  // M-1: match over the folded text, then map every match back to the original
  // code-point range so the untouched text keeps its case and the replacement
  // uses the same folded lookup as the matcher. Surrogate pairs map as one
  // code point; NFKC is applied to the whole value first.
  const { base, folded, starts, ends } = foldTextWithIndexMap(value);
  let output = '';
  let last = 0;
  let match: RegExpExecArray | null;
  pattern.lastIndex = 0;
  while ((match = pattern.exec(folded)) !== null) {
    if (match[0] === '') {
      pattern.lastIndex += 1;
      continue;
    }
    const start = starts[match.index];
    const end = ends[match.index + match[0].length - 1];
    if (start === undefined || end === undefined || start < last) continue;
    const replacement = replacementFor
      ? replacementFor(match[0])
      : outboundRawIdentifierDisplaysByKey.get(match[0]) ?? match[0];
    output += base.slice(last, start) + replacement;
    last = end;
  }
  pattern.lastIndex = 0;
  return output + base.slice(last);
}

/**
 * Scrub every known identifier embedded in a value except the value itself.
 * The owner-visible bot/profile name is registered as a raw identifier (so a
 * warning/reason still redacts it); excluding the exact name lets the clean
 * name show while an embedded agent slug, pool id, bot id or department key is
 * still replaced by its opaque projection.
 */
function scrubEmbeddedIdentifiersExcept(value: string, excluded: string): string {
  const pattern = buildIdentifierPattern(undefined, 'free-text', new Set([excluded]));
  return scrubEmbeddedIdentifiers(value, pattern);
}

/**
 * P2 owner display name. The candidate gate rejects paths/tokens/opaque ids;
 * the shared free-text projection then scrubs an embedded agent slug, pool id
 * or bot/department id while the name itself stays readable. Any value that
 * still looks like an internal identifier falls back to the opaque label.
 */
function ownerVisibleDisplayName(
  rawName: unknown,
  ownRawId?: unknown,
  ownDerivedKey?: unknown,
  ownBoundDepartmentKeys?: readonly string[],
): string | null {
  const candidate = safeOwnerDisplayNameCandidate(rawName);
  if (!candidate) return null;
  // M-1: excluding the whole name from the pattern let a name that is exactly
  // another registered identifier (another bot's raw id, a pool/group id, an
  // agent slug) pass through untouched. A display name is only excluded when it
  // is not itself a structural identifier; otherwise it is projected to the
  // fixed opaque label. The check is case-insensitive but the registry pattern
  // is not, so an exact match simply keeps the opaque label.
  const candidateKey = candidate.normalize('NFKC').trim().toLowerCase();
  if (outboundStructuralIdentifiers.has(candidateKey)) {
    // P3-11/F1+F3: the only identifier kinds that may excuse a same-text display
    // name are the bot's own raw ID and the department key it is bound to or
    // derives from its own name (Sunday, custom, discovered, or a profile-stored
    // copy of that same key). Every other registrant — a pool id, an account
    // group, an agent slug, a provider key, another bot's raw ID — still forces
    // the opaque label, also after `/api/state` has learned the whole catalog.
    const ownId = typeof ownRawId === 'string' ? ownRawId.trim().toLowerCase() : '';
    const ownBotId = Boolean(ownId && candidateKey === ownId);
    const ownKeys = new Set<string>();
    if (typeof ownDerivedKey === 'string' && ownDerivedKey.trim()) {
      ownKeys.add(ownDerivedKey.normalize('NFKC').trim().toLowerCase());
    }
    for (const key of ownBoundDepartmentKeys ?? []) {
      if (typeof key === 'string' && key.trim()) {
        ownKeys.add(key.normalize('NFKC').trim().toLowerCase());
      }
    }
    const ownDepartmentKey = ownKeys.has(candidateKey);
    const kinds = outboundStructuralIdentifierKinds.get(candidateKey);
    const onlyOwnKinds = Boolean(kinds && Array.from(kinds).every(
      (kind) => (kind === 'bot' && ownBotId) || (kind === 'dept' && ownDepartmentKey),
    ));
    if (!onlyOwnKinds) return null;
    if (outboundBotRawIdentifiers.has(candidateKey) && !ownBotId) return null;
  }
  const scrubbed = scrubEmbeddedIdentifiersExcept(candidate, candidate);
  if (!scrubbed || BOT_OPAQUE_RE.test(scrubbed) || BOT_LABEL_RE.test(scrubbed)) return null;
  return scrubbed;
}

/** Explicit text redaction: redact an allowlisted free-text value, not a tree. */
function scrubTextValue(value: unknown): string {
  return typeof value === 'string' ? scrubEmbeddedIdentifiers(value, outboundScrubPattern()) : '';
}

/**
 * Redaction for an owner-entered profile name, which is stored verbatim and
 * round-trips through the Legacy editor. Only the structural bot/department
 * identifiers are removed; agent slugs and quota pool/group names are never
 * pattern-rewritten here or a save would persist the redacted text.
 */
function scrubProfileTextValue(value: unknown): string {
  return typeof value === 'string' ? scrubEmbeddedIdentifiers(value, outboundProfileTextPattern()) : '';
}

/** A structured value that round-trips to disk is never pattern-rewritten. */
function structuredTextValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// P3-14B1/B2 (L-C, finding 5): a profile UUID is case-insensitive, so the
// portable backup artifact must not carry any hex casing of it. The portable
// file is built from stored records whose structured fields (`id/provider/
// model/effort`, source paths, savedAt, ...) intentionally round-trip verbatim
// for the shared Legacy editor; redacting those values inside the store would
// silently change the owner's settings. Instead the projection is applied to
// the whole finished artifact, scoped to the actual saved and active profile
// UUIDs: an exact structured value (blocklist rule ids, profile ids) and an
// embedded complete-token occurrence (source paths, reasons, names) become the
// deterministic opaque `prof_<sha8>` value every read route uses. A registered
// UUID that is only a substring of a longer hex token is not a complete token,
// so that whole value stays byte-for-byte; UUID-shaped text that is not one of
// the exported profiles is also left untouched.
// Field names and types are untouched, so fields the Legacy editor reads still
// work.
const PROFILE_UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface BackupUuidProjection {
  /** Lower-case profile UUID -> deterministic `prof_<sha8>` projection. */
  readonly ids: ReadonlyMap<string, string>;
  /**
   * Matches only complete-token occurrences of those profile UUIDs, in any hex
   * casing. A UUID glued to another hexadecimal character is part of a longer
   * hex token and therefore not a complete UUID token.
   */
  readonly pattern: RegExp | null;
}

/** Only the saved and active profile UUIDs are in scope for the artifact. */
function buildBackupUuidProjection(
  profiles: readonly { id?: unknown }[],
  active: { id?: unknown } | null,
): BackupUuidProjection {
  const ids = new Map<string, string>();
  const candidates = [...profiles.map((profile) => profile?.id), active?.id];
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !PROFILE_UUID_TEXT_RE.test(raw)) continue;
    const lower = raw.toLowerCase();
    if (!ids.has(lower)) ids.set(lower, opaqueDisplayId(lower, 'prof'));
  }
  const ordered = Array.from(ids.keys()).sort();
  // Only a complete UUID token is masked: the characters on each side must not
  // be hexadecimal, so `uuid` embedded in `ffff<uuid>ffff` stays unchanged.
  // `[0-9a-f]` also matches A-F under the `i` flag. Alternatives are grouped so
  // the lookarounds apply to every UUID, not only the first/last branch.
  const pattern = ordered.length
    ? new RegExp(
      `(?<![0-9a-f])(?:${ordered.map((id) => escapeIdentifierPattern(id)).join('|')})(?![0-9a-f])`,
      'gi',
    )
    : null;
  return { ids, pattern };
}

/** Matcher for complete-token occurrences in the scoped projection. */
function backupUuidPattern(projection: BackupUuidProjection): RegExp | null {
  return projection.pattern;
}

/** A matched UUID becomes opaque only when it is one of the exported profiles. */
function backupUuidReplacement(match: string, projection: BackupUuidProjection): string {
  return projection.ids.get(match.toLowerCase()) ?? match;
}

/** Project a string that is exactly one saved/active profile UUID. */
function projectStructuredProfileUuid(value: string, projection: BackupUuidProjection): string {
  return PROFILE_UUID_TEXT_RE.test(value) ? backupUuidReplacement(value, projection) : value;
}

/** Project every saved/active profile UUID embedded as a complete token. */
function projectEmbeddedProfileUuid(value: string, projection: BackupUuidProjection): string {
  // An exact UUID is handled by `projectStructuredProfileUuid`; returning it
  // here keeps the two projection branches independent.
  if (PROFILE_UUID_TEXT_RE.test(value)) return value;
  const pattern = backupUuidPattern(projection);
  if (!pattern) return value;
  return value.replace(pattern, (match) => backupUuidReplacement(match, projection));
}

function projectBackupUuidString(value: string, projection: BackupUuidProjection): string {
  const structured = projectStructuredProfileUuid(value, projection);
  return structured !== value ? structured : projectEmbeddedProfileUuid(value, projection);
}

/**
 * Free-text sanitizer used only while building a portable backup. It keeps the
 * shared identifier registry for profile names, department keys and other
 * identifiers, but applies the hex-aware complete-token boundary and the
 * `prof_<sha8>` marker only to the actual exported profile UUIDs. Live routes
 * must keep using `scrubTextValue` and its unrestricted substring matcher.
 */
function buildBackupReasonScrubber(projection: BackupUuidProjection): (value: unknown) => string {
  const pattern = buildIdentifierPattern(
    undefined,
    'free-text',
    undefined,
    'g',
    new Set(projection.ids.keys()),
  );
  return (value: unknown): string => {
    if (typeof value !== 'string') return '';
    return scrubEmbeddedIdentifiers(
      value,
      pattern,
      (match) => projection.ids.get(match) ?? outboundRawIdentifierDisplaysByKey.get(match) ?? match,
    );
  };
}

/**
 * Collision-safe mapping for department keys and every reference to them. A
 * custom key equal to a profile UUID projects onto `prof_<sha8>`; a second
 * custom key that already equals that opaque value must not be overwritten by
 * it. Keys that do not change keep their value; changed keys are assigned in a
 * deterministic order and a colliding one gets a deterministic suffix.
 */
function buildBackupDepartmentKeyMap(
  keys: readonly string[],
  projection: BackupUuidProjection,
): Map<string, string> {
  const base = new Map<string, string>();
  for (const key of keys) base.set(key, projectBackupUuidString(key, projection));
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const key of keys) {
    if (base.get(key) === key) {
      result.set(key, key);
      used.add(key);
    }
  }
  for (const key of [...keys].sort()) {
    if (result.has(key)) continue;
    const projected = base.get(key) as string;
    let candidate = projected;
    if (used.has(candidate)) {
      const suffix = opaqueDisplayId(key, 'dept').slice('dept_'.length);
      candidate = `${projected}_${suffix}`;
      let attempt = 1;
      while (used.has(candidate)) candidate = `${projected}_${suffix}_${attempt++}`;
    }
    used.add(candidate);
    result.set(key, candidate);
  }
  return result;
}

/**
 * Department key locations are the only dynamic object keys in a backup. Every
 * reference must use the same collision-safe mapping so arrays and maps keep
 * the same number of distinct entries after projection.
 */
function collectBackupDepartmentKeys(artifact: Record<string, unknown>): string[] {
  const keys = new Set<string>();
  const addRecordKeys = (record: unknown): void => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return;
    for (const key of Object.keys(record as Record<string, unknown>)) keys.add(key);
  };
  const profiles = artifact.profiles;
  if (Array.isArray(profiles)) {
    for (const profile of profiles) {
      addRecordKeys(profile && typeof profile === 'object' ? (profile as Record<string, unknown>).departments : null);
    }
  }
  const active = artifact.activeProfile;
  if (active && typeof active === 'object' && !Array.isArray(active)) {
    addRecordKeys((active as Record<string, unknown>).departments);
  }
  const config = artifact.departmentsConfig;
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    const record = config as Record<string, unknown>;
    addRecordKeys(record.overrides);
    if (Array.isArray(record.hidden)) {
      for (const key of record.hidden) if (typeof key === 'string') keys.add(key);
    }
    if (Array.isArray(record.custom)) {
      for (const entry of record.custom) {
        if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).key === 'string') {
          keys.add((entry as Record<string, string>).key);
        }
      }
    }
  }
  return [...keys];
}

function remapBackupDepartmentRecord(record: unknown, keyMap: ReadonlyMap<string, string>): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const remapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
    remapped[keyMap.get(key) ?? key] = value;
  }
  return remapped;
}

function remapBackupDepartmentsConfig(config: unknown, keyMap: ReadonlyMap<string, string>): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  const source = config as Record<string, unknown>;
  const remapped: Record<string, unknown> = { ...source };
  if (source.overrides && typeof source.overrides === 'object' && !Array.isArray(source.overrides)) {
    const overrides: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source.overrides as Record<string, unknown>)) {
      overrides[keyMap.get(key) ?? key] = value;
    }
    remapped.overrides = overrides;
  }
  if (Array.isArray(source.hidden)) {
    remapped.hidden = source.hidden.map((key) => (typeof key === 'string' ? keyMap.get(key) ?? key : key));
  }
  if (Array.isArray(source.custom)) {
    remapped.custom = source.custom.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const record = entry as Record<string, unknown>;
      if (typeof record.key !== 'string') return entry;
      return { ...record, key: keyMap.get(record.key) ?? record.key };
    });
  }
  return remapped;
}

/**
 * Deep value projection for the finished backup artifact. Values only: object
 * keys are handled by the department-key mapping above. Rebuilds plain
 * objects/arrays so the response never shares a mutable reference with the
 * stored records.
 */
function projectBackupValues(value: unknown, projection: BackupUuidProjection): unknown {
  if (typeof value === 'string') return projectBackupUuidString(value, projection);
  if (Array.isArray(value)) return value.map((entry) => projectBackupValues(entry, projection));
  if (value && typeof value === 'object') {
    const safe: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      safe[key] = projectBackupValues(entry, projection);
    }
    return safe;
  }
  return value;
}

/**
 * Projects the whole built backup artifact: department keys and their
 * references first (collision-safe), then every value string (scoped to the
 * actual saved/active profile UUIDs, case-insensitive).
 */
function projectBackupArtifact(
  artifact: Record<string, unknown>,
  projection: BackupUuidProjection,
): Record<string, unknown> {
  const keyMap = buildBackupDepartmentKeyMap(collectBackupDepartmentKeys(artifact), projection);
  const keyed: Record<string, unknown> = {
    ...artifact,
    ...(Array.isArray(artifact.profiles)
      ? {
          profiles: artifact.profiles.map((profile) => {
            if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return profile;
            const record = profile as Record<string, unknown>;
            return { ...record, departments: remapBackupDepartmentRecord(record.departments, keyMap) };
          }),
        }
      : {}),
    ...(artifact.activeProfile && typeof artifact.activeProfile === 'object' && !Array.isArray(artifact.activeProfile)
      ? {
          activeProfile: {
            ...(artifact.activeProfile as Record<string, unknown>),
            departments: remapBackupDepartmentRecord(
              (artifact.activeProfile as Record<string, unknown>).departments,
              keyMap,
            ),
          },
        }
      : {}),
    ...(artifact.departmentsConfig !== null && artifact.departmentsConfig !== undefined
      ? { departmentsConfig: remapBackupDepartmentsConfig(artifact.departmentsConfig, keyMap) }
      : {}),
  };
  return projectBackupValues(keyed, projection) as Record<string, unknown>;
}

/**
 * Redacts every known raw identifier embedded in a free-text server message
 * (for example a validation error). `handleError` uses this so an error body
 * never becomes a side channel for a bot id, bot name or department key.
 */
export function scrubOutboundText(value: string): string {
  return scrubEmbeddedIdentifiers(value, outboundScrubPattern());
}

/**
 * Serializes an already-built, explicitly allowlisted payload. There is no
 * generic deep walk here: a handler that echoes a value is responsible for
 * rebuilding it from named fields and for redacting free text via
 * `scrubTextValue`. This keeps shared array references intact (JSON.stringify
 * handles them correctly) and can never emit the literal `"[Circular]"`.
 */
export function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

export function sessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  return `orca_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `orca_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

export async function readJsonBody(req: IncomingMessage, limitBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buffer.length;
    if (total > limitBytes) {
      // Keep draining without buffering so the socket survives to send 413.
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) throw new PayloadTooLargeError(limitBytes);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  if (!isJsonContentType(req)) throw new UnsupportedMediaTypeError();
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidJsonError();
  }
}

function asRecord(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}

function stringValue(value: unknown, max = 400): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function sendRateLimited(res: ServerResponse, retryAfterSec: number, message: string): void {
  sendJson(
    res,
    429,
    { ok: false, error: message, code: 'RATE_LIMITED', retryAfterSec },
    { 'retry-after': String(retryAfterSec) },
  );
}

function hideSourcePaths<T extends Pick<Settings, typeof SOURCE_PATH_FIELDS[number]>>(settings: T) {
  const { optionsPath, sundayThresholdsPath, sundayLatestReadingPath, ...safe } = settings;
  return safe;
}

function sanitizeSettings(
  settings: Omit<Settings, 'backup'> & { backup?: Settings['backup'] },
  loopbackDirect: boolean,
  scrubReason: (value: unknown) => string = scrubTextValue,
) {
  const { passwordHash: _hash, passwordSalt: _salt, ...safe } = settings;
  // Every nested settings object is part of the documented `Settings` contract.
  // The owner-editable blocklist is the only free-text field, so it is rebuilt
  // field-by-field instead of being spread back verbatim.
  const sanitized = {
    ...safe,
    // `coordinatorProvider` is a structured provider key that the settings panel
    // echoes straight back into `settings.json`. A public provider key passes
    // through verbatim; an unknown stored value is projected to an opaque
    // `provider_<sha8>` (never pattern-rewritten to `agent_<sha8>`), and the
    // settings save restores the stored value instead of persisting it.
    coordinatorProvider: publicCoordinatorProvider(settings.coordinatorProvider),
    globalBlocked: (settings.globalBlocked || []).map((rule) => sanitizeBlockedRule(rule, scrubReason)),
  };
  if (loopbackDirect) return sanitized;
  const { backup: _backup, ...withoutBackup } = sanitized;
  return hideSourcePaths(withoutBackup);
}

/** Explicit allowlist for the owner-editable blocklist rule shape. */
function sanitizeBlockedRule(
  rule: BlockedRule,
  scrubReason: (value: unknown) => string = scrubTextValue,
) {
  // `id/provider/model/effort` are structured identifiers that the Legacy
  // editor echoes straight back into `settings.json`. Rewriting them here would
  // persist the rewritten value and silently disable the owner blocklist, so
  // only the free-text `reason` is scrubbed.
  const safe: BlockedRule = {
    id: structuredTextValue(rule?.id),
    provider: structuredTextValue(rule?.provider),
    model: structuredTextValue(rule?.model),
    effort: structuredTextValue(rule?.effort),
  };
  if (typeof rule?.reason === 'string' && rule.reason) safe.reason = scrubReason(rule.reason);
  return safe;
}

/** Explicit allowlist for a stored profile's Choice rows. */
function sanitizeChoiceRow(choice: Choice) {
  const resolvedSlug = safeResolvedSlug(choice?.resolvedSlug);
  return {
    provider: safeOptionProviderKey(choice?.provider),
    // Agent/model slugs are internal identifiers. They are only echoed when
    // they belong to the closed public vocabulary; everything else becomes the
    // bounded `agent` label or a deterministic opaque `model_...` id.
    agent: safeAgentLabel(choice?.agent),
    model: safeModelId(choice?.model),
    effort: projectChoiceEffort(choice?.effort),
    ...(resolvedSlug ? { resolvedSlug } : {}),
  };
}

/**
 * Rebuilds a department profile from named fields. No stored object is spread,
 * so an unexpected key (for example a raw `botName`) can never reach a client,
 * and shared references are preserved because only fresh arrays are created.
 */
function sanitizeDepartmentProfile(
  department: any,
  scrubReason: (value: unknown) => string = scrubTextValue,
) {
  const source = department && typeof department === 'object' ? department : {};
  const escalation = source.escalation && typeof source.escalation === 'object' ? source.escalation : {};
  const swarm = source.swarm && typeof source.swarm === 'object' ? source.swarm : {};
  const autoPick = source.autoPick && typeof source.autoPick === 'object' ? source.autoPick : {};
  return {
    workers: Array.isArray(source.workers) ? source.workers.map(sanitizeChoiceRow) : [],
    reviewersEnabled: source.reviewersEnabled === true,
    reviewers: Array.isArray(source.reviewers) ? source.reviewers.map(sanitizeChoiceRow) : [],
    escalation: {
      enabled: escalation.enabled !== false,
      failThreshold: Number.isFinite(escalation.failThreshold) ? escalation.failThreshold : 2,
      strategy: escalation.strategy === 'fallback_list' ? 'fallback_list' : 'increase_effort',
      maxEffort: structuredTextValue(escalation.maxEffort),
      escalationWorkers: Array.isArray(escalation.escalationWorkers)
        ? escalation.escalationWorkers.map(sanitizeChoiceRow)
        : [],
      returnToDesignOnFailure: escalation.returnToDesignOnFailure !== false,
      // The store derives this for the active profile; keep the same bounded
      // vocabulary so the active schema validator still sees it.
      ...(escalation.effectiveStrategy === 'fallback_list' || escalation.effectiveStrategy === 'increase_effort'
        ? { effectiveStrategy: escalation.effectiveStrategy }
        : {}),
    },
    coordinatorFallback: source.coordinatorFallback === true,
    swarm: {
      enabled: swarm.enabled === true,
      maxWorkers: Number.isFinite(swarm.maxWorkers) ? swarm.maxWorkers : 3,
      reviewerRatio: '1:1',
      quotaGuardMinRemainingPercent: Number.isFinite(swarm.quotaGuardMinRemainingPercent)
        ? swarm.quotaGuardMinRemainingPercent
        : 30,
    },
    autoPick: { enabled: autoPick.enabled === true },
    blocked: Array.isArray(source.blocked)
      ? source.blocked.map((rule: BlockedRule) => sanitizeBlockedRule(rule, scrubReason))
      : [],
  };
}

/**
 * Projects a stored profile into the public response shape. Department keys go
 * through the same `DepartmentsProjection` used by `/api/departments` and the
 * OABC snapshot, so Legacy Profile/Departments and OABC always see one key set.
 * Provider/model/effort values chosen by the owner are kept (after text
 * redaction); the UI needs the real values for save/resolve.
 */
function profileNameForResponse(profile: { id?: unknown; name?: unknown }, ownerVisible: boolean): string {
  if (ownerVisible) return scrubProfileTextValue(profile.name);
  return `Profile (${opaqueDisplayId(profile.id, 'prof')})`;
}

function sanitizeProfileForResponse(
  profile: Profile,
  projection: DepartmentsProjection,
  ownerVisible = false,
  scrubReason: (value: unknown) => string = scrubTextValue,
): Profile {
  const departments: Profile['departments'] = {};
  for (const [rawKey, department] of Object.entries(profile.departments || {})) {
    const safeKey = projection.safeKey(rawKey);
    if (Object.prototype.hasOwnProperty.call(departments, safeKey)) continue;
    departments[safeKey] = sanitizeDepartmentProfile(department, scrubReason) as Profile['departments'][string];
  }
  const safe: Profile = {
    schemaVersion: 2,
    id: structuredTextValue(profile.id),
    name: profileNameForResponse(profile, ownerVisible),
    blocked: Array.isArray(profile.blocked)
      ? profile.blocked.map((rule) => sanitizeBlockedRule(rule, scrubReason))
      : [],
    departments,
  };
  if (typeof profile.savedAt === 'string' && profile.savedAt) safe.savedAt = structuredTextValue(profile.savedAt);
  return safe;
}

/**
 * Public projection of the active profile. Legacy Profile/Departments and OABC
 * must see the same single `dept_...` key set, so the active map is projected
 * exactly like `/api/profiles*` and `/api/departments`. Source paths are only
 * returned on a direct-loopback (owner PC) request.
 */
function sanitizeActiveProfile(
  active: ActiveProfile | null,
  loopbackDirect: boolean,
  projection: DepartmentsProjection,
  scrubReason: (value: unknown) => string = scrubTextValue,
) {
  if (!active) return active;
  const departments: Record<string, unknown> = {};
  for (const [rawKey, department] of Object.entries(active.departments || {})) {
    const safeKey = projection.safeKey(rawKey);
    if (Object.prototype.hasOwnProperty.call(departments, safeKey)) continue;
    departments[safeKey] = sanitizeDepartmentProfile(department, scrubReason);
  }
  const safe: Record<string, unknown> = {
    schemaVersion: 2,
    id: structuredTextValue(active.id),
    name: profileNameForResponse(active, loopbackDirect),
    activatedAt: structuredTextValue(active.activatedAt),
    coordinatorProvider: publicCoordinatorProvider(active.coordinatorProvider),
    blocked: Array.isArray(active.blocked)
      ? active.blocked.map((rule) => sanitizeBlockedRule(rule, scrubReason))
      : [],
    globalBlocked: Array.isArray(active.globalBlocked)
      ? active.globalBlocked.map((rule) => sanitizeBlockedRule(rule, scrubReason))
      : [],
    departments,
  };
  if (typeof active.savedAt === 'string' && active.savedAt) safe.savedAt = structuredTextValue(active.savedAt);
  if (loopbackDirect && active.sources) {
    safe.sources = {
      optionsPath: structuredTextValue(active.sources.optionsPath),
      sundayLatestReadingPath: structuredTextValue(active.sources.sundayLatestReadingPath),
    };
  }
  return safe;
}

/**
 * Inverse of `sanitizeProfileForResponse`: maps the opaque department keys a
 * client edited back to the raw profile keys before a save, so a legacy save
 * never creates a `dept_...` profile entry or loses the original binding.
 * An opaque-looking key that does not resolve to a known raw key is ignored
 * instead of being persisted as a brand-new department.
 */
function rawProfileDepartmentKeys(profile: Profile, projection: DepartmentsProjection): Profile {
  const departments: Profile['departments'] = {};
  for (const [safeKey, department] of Object.entries(profile.departments || {})) {
    const rawKey = projection.rawKey(safeKey);
    if (rawKey !== safeKey && /^dept_[a-f0-9]{8}$/.test(rawKey)) continue;
    if (rawKey === safeKey && /^dept_[a-f0-9]{8}$/.test(safeKey)) continue;
    departments[rawKey] = department;
  }
  return { ...profile, departments };
}

/**
 * Restores an effort the response projection hid (`__redacted__`) from the
 * profile already on disk. The client echoes the marker unchanged when the row
 * was not edited, so a rename-only Legacy save keeps the stored effort instead
 * of writing `''`. A real owner selection — including the empty "unspecified"
 * option — is never the marker and therefore wins.
 *
 * A duplicate profile is saved under a brand-new id, so there is no stored
 * profile with that id. In that case the source row is looked up only by an
 * exact provider/agent/model match across the stored profiles; there is no
 * positional fallback, so a reordered or edited row is rejected (fail closed)
 * rather than silently receiving another row's effort. When several stored
 * profiles carry the same provider/agent/model but disagree on the hidden
 * effort, there is no safe source profile, so the marker is left in place and
 * the selectable-set check rejects the save instead of copying another
 * profile's value.
 */
function restoreRedactedChoiceEfforts(
  profile: Profile,
  stored: Profile | null,
  otherStoredProfiles: Profile[] = [],
): Profile {
  if (!stored && otherStoredProfiles.length === 0) return profile;
  const storedDepartments = stored?.departments || {};
  const duplicateRows: Array<Record<string, any>> = [];
  if (!stored) {
    for (const candidate of otherStoredProfiles) {
      for (const department of Object.values(candidate.departments || {})) {
        const record = department as unknown as Record<string, any>;
        if (!record || typeof record !== 'object') continue;
        const escalation = record.escalation && typeof record.escalation === 'object'
          ? record.escalation as Record<string, any>
          : null;
        for (const list of [record.workers, record.reviewers, escalation?.escalationWorkers]) {
          if (!Array.isArray(list)) continue;
          for (const row of list) {
            if (row && typeof row === 'object') duplicateRows.push(row as Record<string, any>);
          }
        }
      }
    }
  }
  const matchingRows = (rows: Array<Record<string, any>>, row: Record<string, any>) => rows.filter((candidate) => candidate
    && candidate.provider === row.provider
    && candidate.agent === row.agent
    && candidate.model === row.model);
  const rowIdentity = (candidate: Record<string, any> | undefined, row: Record<string, any>): boolean => Boolean(candidate)
    && candidate!.provider === row.provider
    && candidate!.agent === row.agent
    && candidate!.model === row.model;
  const restoreList = (incoming: unknown, kept: unknown): void => {
    if (!Array.isArray(incoming)) return;
    const storedRows = Array.isArray(kept) ? kept as Array<Record<string, any>> : [];
    // Low-3: two rows may share provider/agent/model and differ only in a hidden
    // effort. The Legacy editor echoes rows in place, so position in the same
    // department list of the same stored profile identifies each row. Only use
    // position when the list was not reordered/resized; otherwise fall back to
    // an unambiguous exact match, and leave the marker (fail closed) under real
    // ambiguity. A stored row is never taken from a different profile.
    const positional = Boolean(stored) && incoming.length === storedRows.length;
    (incoming as Array<Record<string, any>>).forEach((row, index) => {
      if (!row || typeof row !== 'object' || row.effort !== REDACTED_CHOICE_VALUE) return;
      if (stored) {
        const samePosition = positional ? storedRows[index] : undefined;
        if (rowIdentity(samePosition, row)) {
          row.effort = typeof samePosition!.effort === 'string' ? samePosition!.effort : '';
          return;
        }
        const matches = matchingRows(storedRows, row);
        const efforts = new Set(matches.map((candidate) => (typeof candidate.effort === 'string' ? candidate.effort : '')));
        if (matches.length > 0 && efforts.size === 1) row.effort = Array.from(efforts)[0];
        return;
      }
      // Duplicate save under a new id: only rows that match this exact
      // provider/agent/model are candidates. R5: a first exact match in *any*
      // stored profile could come from a different profile, so the stored
      // efforts must all agree; otherwise the marker stays and the save fails
      // closed.
      const candidates = matchingRows(duplicateRows, row);
      const efforts = new Set(candidates.map((candidate) => (typeof candidate.effort === 'string' ? candidate.effort : '')));
      if (efforts.size === 1) row.effort = Array.from(efforts)[0];
    });
  };
  for (const [key, department] of Object.entries(profile.departments || {})) {
    const kept = storedDepartments[key] as unknown as Record<string, any> | undefined;
    if (!department || (!kept && stored)) continue;
    const incoming = department as unknown as Record<string, any>;
    restoreList(incoming.workers, kept?.workers);
    restoreList(incoming.reviewers, kept?.reviewers);
    const incomingEscalation = incoming.escalation && typeof incoming.escalation === 'object' ? incoming.escalation : null;
    const keptEscalation = kept && kept.escalation && typeof kept.escalation === 'object' ? kept.escalation : null;
    if (incomingEscalation) restoreList(incomingEscalation.escalationWorkers, keptEscalation?.escalationWorkers);
  }
  return profile;
}

/**
 * R4: a blocklist `reason` is free text, so the response projection may rewrite
 * an embedded identifier (`flash` becomes `pool_<sha8>`). The Legacy editor
 * echoes the projected rules straight back on any blocklist edit, which would
 * persist the projected text and permanently lose the owner's wording. When the
 * incoming reason is byte-for-byte the projection of the stored rule with the
 * same structured `id`, the stored reason is kept. An owner edit never equals
 * the projection of the old reason, so it still wins.
 */
function restoreProjectedBlockReasons(incoming: unknown, stored: unknown): void {
  if (!Array.isArray(incoming) || !Array.isArray(stored) || stored.length === 0) return;
  const storedById = new Map<string, BlockedRule>();
  for (const rule of stored as BlockedRule[]) {
    if (rule && typeof rule.id === 'string' && rule.id) storedById.set(rule.id, rule);
  }
  for (const rule of incoming as BlockedRule[]) {
    if (!rule || typeof rule !== 'object') continue;
    if (typeof rule.reason !== 'string' || !rule.reason) continue;
    const source = typeof rule.id === 'string' ? storedById.get(rule.id) : undefined;
    if (!source || typeof source.reason !== 'string' || !source.reason) continue;
    if (rule.reason === scrubTextValue(source.reason) && rule.reason !== source.reason) {
      rule.reason = source.reason;
    }
  }
}

/** Restores projected reasons for a profile and every department in it. */
function restoreProfileBlockReasons(profile: Profile, stored: Profile | null): void {
  if (!stored) return;
  restoreProjectedBlockReasons(profile.blocked, stored.blocked);
  for (const [key, department] of Object.entries(profile.departments || {})) {
    const kept = stored.departments?.[key];
    if (!kept || !department) continue;
    const incoming = department as unknown as Record<string, any>;
    restoreProjectedBlockReasons(incoming.blocked, kept.blocked);
  }
}

/**
 * S-F1: a client never receives the internal bot/botName binding (the response
 * projection strips it), so a rename-only save must carry the stored binding
 * back into the write. An explicit client value still wins; a new/duplicate
 * profile has no stored profile and keeps whatever the client sent.
 */
function restoreProfileDepartmentBindings(profile: Profile, stored: Profile | null): void {
  if (!stored) return;
  for (const [key, department] of Object.entries(profile.departments || {})) {
    const kept = stored.departments?.[key];
    if (!kept || !department) continue;
    const incoming = department as unknown as Record<string, unknown>;
    if (incoming.bot === undefined && kept.bot !== undefined) incoming.bot = kept.bot;
    if (incoming.botName === undefined && kept.botName !== undefined) incoming.botName = kept.botName;
  }
}

/**
 * L-B: `bot`/`botName` are owner-internal bindings, never echoed by any
 * projector. A paired (non direct-loopback) client must not be able to set or
 * replace them through an ordinary save, so whatever it sent is discarded
 * before the stored binding is restored. The direct PC owner keeps the ability
 * to write a binding.
 */
function stripProfileDepartmentBindings(profile: Profile): void {
  for (const department of Object.values(profile.departments || {})) {
    if (!department || typeof department !== 'object') continue;
    const record = department as unknown as Record<string, unknown>;
    delete record.bot;
    delete record.botName;
  }
}

/**
 * L-1: a profile name that is only the server's opaque projection must never be
 * written to disk. The Legacy editor echoes the label it received (a remote
 * `GET /api/state` label, another profile's label, or a copy prompt that appends
 * ` (copy)`), and a new/duplicate profile has no stored real name to restore.
 *
 * Returns `true` when the incoming name is safe to persist. For an existing
 * profile the stored real name wins, so the file name and the active profile
 * name never change. For a new/duplicate profile the caller must refuse the
 * write instead of inventing a name from the projection.
 */
function restoreOpaqueProfileName(profile: Profile, stored: Profile | null): boolean {
  const incoming = typeof profile.name === 'string' ? profile.name.trim() : '';
  if (!incoming || !PROFILE_LABEL_RE.test(incoming)) return true;
  if (!stored) return false;
  if (typeof stored.name !== 'string' || !stored.name) return false;
  profile.name = stored.name;
  return true;
}

/** True when a profile carries any choice row that must be checked before a write. */
function profileCarriesChoices(profile: Profile | null): boolean {
  if (!profile) return false;
  return Object.values(profile.departments || {}).some((department) => {
    if (!department || typeof department !== 'object') return false;
    const dept = department as unknown as Record<string, unknown>;
    if (Array.isArray(dept.workers) && dept.workers.length > 0) return true;
    if (Array.isArray(dept.reviewers) && dept.reviewers.length > 0) return true;
    const escalation = dept.escalation;
    return Boolean(escalation && typeof escalation === 'object'
      && Array.isArray((escalation as Record<string, unknown>).escalationWorkers)
      && ((escalation as Record<string, unknown>).escalationWorkers as unknown[]).length > 0);
  });
}

/**
 * Load the real option catalog when the profile carries choices. Returns `null`
 * after answering 503 when the catalog cannot be read or parsed: both profile
 * save and activation persist the submitted choice values, so without the real
 * selectable set there is no safe way to accept them.
 */
async function loadSelectableOptions(
  ctx: ApiRouteContext,
  profile: Profile,
  sendError = true,
): Promise<{ options: OptionsPayload | null } | null> {
  if (!profileCarriesChoices(profile)) return { options: null };
  try {
    return { options: await ctx.store.options() };
  } catch {
    if (sendError) {
      sendJson(ctx.res, 503, {
        error: 'อ่านรายการตัวเลือกที่เลือกได้ไม่ได้ จึงยังบันทึกหรือเปิดใช้โปรไฟล์นี้ไม่ได้',
        code: 'WRITE_FAILED',
      });
    }
    return null;
  }
}

function appVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Only one async scrypt job per slot; at most two may run at the same time. */
class ScryptSemaphore {
  private active = 0;
  constructor(private readonly max = 2) {}
  tryAcquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }
}

/** Shared per-server semaphore; created with the route table. */
const semaphores = new WeakMap<Store, ScryptSemaphore>();
function semaphoreFor(store: Store): ScryptSemaphore {
  let semaphore = semaphores.get(store);
  if (!semaphore) {
    semaphore = new ScryptSemaphore(2);
    semaphores.set(store, semaphore);
  }
  return semaphore;
}

// ---------------------------------------------------------------------------
// Departments + quota helpers
// ---------------------------------------------------------------------------

async function readSundayDepartments(store: Store, settings: Settings): Promise<SundayDepartmentsFile | null> {
  if (!settings.optionsPath) return null;
  try {
    const file = validateAllowedReadPath(settings.optionsPath, getAllowedReadRoots(store.root));
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    const record = asRecord(raw);
    if (!record || !asRecord(record.departments)) return null;
    return { departments: record.departments as SundayDepartmentsFile['departments'] };
  } catch {
    return null;
  }
}

type SundayDepartmentsStrictRead =
  | { ok: true; file: SundayDepartmentsFile | null }
  | { ok: false; reason: 'relation-source-unavailable' | 'relation-source-invalid' };

/**
 * M-4: quota writes may not treat a failed configured relation read as an
 * empty relation state. Missing configuration (no optionsPath) is legitimate;
 * an unreadable or malformed configured source fails closed.
 */
async function readSundayDepartmentsStrict(
  store: Store, settings: Settings,
): Promise<SundayDepartmentsStrictRead> {
  if (!settings.optionsPath) return { ok: true, file: null };
  try {
    const file = validateAllowedReadPath(settings.optionsPath, getAllowedReadRoots(store.root));
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    const record = asRecord(raw);
    if (!record || !asRecord(record.departments)) return { ok: false, reason: 'relation-source-invalid' };
    return { ok: true, file: { departments: record.departments as SundayDepartmentsFile['departments'] } };
  } catch {
    return { ok: false, reason: 'relation-source-unavailable' };
  }
}

class QuotaRelationStateUnavailableError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super('Orca relation or bot agent state could not be verified');
    this.name = 'QuotaRelationStateUnavailableError';
    this.reason = reason;
  }
}

interface DepartmentsState {
  sync: DepartmentsSyncResult;
  config: DepartmentsConfig;
}

/** `fresh` asks Orca for the bots now: the owner pressed refresh, or a department write follows. */
async function departmentsState(ctx: ApiRouteContext, fresh = false): Promise<DepartmentsState> {
  const settings = await ctx.store.getSettings();
  const configPath = path.join(ctx.store.root, DEPARTMENTS_CONFIG_FILE);
  let config = emptyDepartmentsConfig();
  try {
    if (await isContainedPath(ctx.store.root, configPath)) {
      config = await loadDepartmentsConfig(configPath);
    }
  } catch {
    config = emptyDepartmentsConfig();
  }
  const sunday = await readSundayDepartments(ctx.store, settings);
  let bots: DiscoveredBot[] = [];
  let botListError: string | undefined;
  try {
    bots = await listBots(ctx.localCliRunner ?? ctx.cliRunner, fresh);
    for (const bot of bots) {
      registerOutboundRawIdentifier(bot.id, 'bot');
      registerOutboundRawIdentifier(bot.name, 'bot', true);
    }
    outboundBotIdentifiersLoaded = true;
  } catch {
    botListError = 'เรียก orca bot list ไม่สำเร็จ กำลังใช้รายชื่อบอทที่แคชไว้';
  }
  const sync = syncDepartments({ bots, sunday, config, botListError, nowMs: ctx.now() });
  return { sync, config };
}

function unavailableQuota(message: string): QuotaSnapshot {
  return {
    source: 'unavailable',
    fetchedAt: new Date().toISOString(),
    stale: true,
    thresholdsLoaded: false,
    thresholds: null,
    error: message,
    units: [],
  };
}

/** Request language for server-generated display text (EN/TH). */
function requestLang(ctx: ApiRouteContext): 'en' | 'th' {
  return ctx.url.searchParams.get('lang') === 'en' ? 'en' : 'th';
}

function localizedQuotaError(code: QuotaSnapshot['errorCode'], lang: 'en' | 'th'): string {
  if (code === 'thresholds-unreadable') {
    return lang === 'en'
      ? 'The Sunday quota-thresholds file could not be read — Auto-pick keeps the existing order.'
      : 'อ่านไฟล์เกณฑ์โควตาของซันเดย์ไม่ได้ — Auto-pick จะคงลำดับที่ตั้งไว้เดิม';
  }
  if (code === 'reading-stale') {
    return lang === 'en'
      ? 'The latest Sunday quota reading is too old and `orca account list` failed — Auto-pick keeps the existing order.'
      : 'ผลอ่านโควตาของซันเดย์เก่าเกินกำหนด และเรียก orca account list ไม่สำเร็จ — Auto-pick จะคงลำดับเดิม';
  }
  return lang === 'en' ? 'Quota is unavailable right now.' : 'อ่านผลโควตาไม่ได้ในขณะนี้';
}

/**
 * Localizes the two server-authored quota warnings so EN mode never has to
 * render Thai text. The adapter keeps a stable `errorCode`; the caller decides
 * which language to serialize.
 */
function localizeQuotaSnapshot(snapshot: QuotaSnapshot, lang: 'en' | 'th'): QuotaSnapshot {
  if (!snapshot.errorCode) return snapshot;
  return { ...snapshot, error: localizedQuotaError(snapshot.errorCode, lang) };
}

async function quotaSnapshot(ctx: ApiRouteContext, lang: 'en' | 'th' = requestLang(ctx)): Promise<QuotaSnapshot> {
  try {
    const settings = await ctx.store.getSettings();
    const roots = getAllowedReadRoots(ctx.store.root);
    const policyRuntime = await quotaPolicyRuntime(ctx).catch(() => null);
    const snapshot = await getQuotaSnapshot(settings, {
      cliRunner: ctx.localCliRunner ?? ctx.cliRunner,
      pathValidator: (candidate) => validateAllowedReadPath(candidate, roots),
      // A failed runtime must never widen to the permissive documented
      // defaults; use the fail-closed policy instead.
      policy: policyRuntime?.policy ?? invalidQuotaPolicyFallback(),
      reserveProviders: policyRuntime?.reserveProviders,
    });
    return localizeQuotaSnapshot(snapshot, lang);
  } catch {
    return unavailableQuota(localizedQuotaError(undefined, lang));
  }
}

const PROVIDER_AGENT_ALIASES: Record<string, string> = {
  opencode: 'opencodeGo',
  'opencode-go': 'opencodeGo',
  opencodego: 'opencodeGo',
  'opencode-go-1': 'opencodeGo',
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
};

/** Maps a bot `agent` value to the quota provider key used by the policy. */
function providerKeyForAgent(agent: string): string {
  const key = agent.trim().toLocaleLowerCase();
  return PROVIDER_AGENT_ALIASES[key] ?? (agent.trim() || '');
}

function uniqueProviders(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const key = value.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

function botNameKey(name: string): string {
  return name.normalize('NFKC').trim().toLocaleLowerCase();
}

/**
 * Reads the actual coordinator/department relationships instead of treating
 * every `orca bot list` entry as a coordinator. Sunday's departments file binds
 * a named bot to each department; only those bound bots are department heads,
 * so worker-only bots never reserve quota in `allCoordinators` mode.
 */
async function readCoordinatorBots(
  store: Store,
  settings: Settings,
  bots: DiscoveredBot[],
  sundayOverride?: SundayDepartmentsFile | null,
): Promise<DiscoveredBot[]> {
  const sunday = sundayOverride === undefined ? await readSundayDepartments(store, settings) : sundayOverride;
  if (!sunday) return [];
  const botsByName = new Map<string, DiscoveredBot>();
  for (const bot of bots) {
    const key = botNameKey(bot.name);
    if (!botsByName.has(key)) botsByName.set(key, bot);
  }
  const coordinators: DiscoveredBot[] = [];
  const seen = new Set<string>();
  for (const entry of Object.values(sunday.departments ?? {})) {
    const name = typeof entry?.bot === 'string' ? entry.bot.trim() : '';
    if (!name) continue;
    const bot = botsByName.get(botNameKey(name));
    if (!bot || seen.has(bot.id)) continue;
    seen.add(bot.id);
    coordinators.push(bot);
  }
  return coordinators;
}

/** Resolves `reserveFor.bots` to provider keys for custom reserve mode. */
function customBotProvidersFor(
  policy: QuotaPolicyV1,
  botProviders: Record<string, string | null | undefined>,
): string[] {
  if (policy.reserveFor.mode !== 'custom') return [];
  return uniqueProviders(policy.reserveFor.bots.map((bot) => botProviders[bot] ?? ''));
}

interface QuotaPolicyRuntime {
  policy: QuotaPolicyV1;
  reserveProviders: string[];
  /** Main coordinator + department-head providers, independent of reserve mode. */
  coordinatorProviders: string[];
  derived: QuotaReserveProviderDisplay;
  liveCoordinators: Array<{ id: string; name: string; provider: string; main: boolean }>;
  botProviders: Record<string, string | null | undefined>;
  /** Opaque digest of the Orca relation + bot.json.agent inputs used for this runtime. */
  relationRevision: string;
  revision: number;
  updatedAt: string | null;
  corrupt: boolean;
  error?: string;
}

function canonicalJsonForRevision(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJsonForRevision).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalJsonForRevision(record[key])}`).join(',')}}`;
}

function quotaRelationRevision(input: {
  coordinatorProvider: string;
  mainProvider: string;
  sundayDepartments: SundayDepartmentsFile['departments'] | null;
  bots: readonly DiscoveredBot[];
  liveCoordinators: ReadonlyArray<{ id: string; name: string; provider: string; main: boolean }>;
  botProviders: Record<string, string | null | undefined>;
}): string {
  const bots = input.bots
    .map((bot) => ({ id: bot.id, name: bot.name, agent: bot.agent, provider: providerKeyForAgent(bot.agent) }))
    .sort((left, right) => {
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      if (left.name !== right.name) return left.name < right.name ? -1 : 1;
      if (left.agent !== right.agent) return left.agent < right.agent ? -1 : 1;
      return left.provider < right.provider ? -1 : left.provider > right.provider ? 1 : 0;
    });
  const botProviders = Object.keys(input.botProviders).sort()
    .map((id) => [id, input.botProviders[id] ?? null]);
  const liveCoordinators = [...input.liveCoordinators]
    .sort((left, right) => {
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      if (left.name !== right.name) return left.name < right.name ? -1 : 1;
      if (left.provider !== right.provider) return left.provider < right.provider ? -1 : 1;
      return left.main === right.main ? 0 : left.main ? -1 : 1;
    });
  const canonical = {
    schemaVersion: 1,
    coordinatorProvider: input.coordinatorProvider,
    mainProvider: input.mainProvider,
    sundayDepartments: input.sundayDepartments,
    bots,
    liveCoordinators,
    botProviders,
  };
  return createHash('sha256').update(canonicalJsonForRevision(canonical), 'utf8').digest('hex');
}

/**
 * Reads `quota-policy.json` and resolves the live coordinator set used by the
 * Console. Orca bot reads are best-effort: a failed CLI call never fabricates
 * coordinators, and the main coordinator still comes from settings.
 */
async function quotaPolicyRuntime(
  ctx: ApiRouteContext,
  mainOverride?: string,
  settingsOverride?: Settings,
  options: { requireRelationInputs?: boolean } = {},
): Promise<QuotaPolicyRuntime> {
  const settings = settingsOverride ?? (await ctx.store.getSettings());
  const snapshot = await ctx.store.readQuotaPolicy();
  // An invalid/corrupt stored policy is never silently replaced with the
  // permissive documented defaults: keep the fail-closed fallback and let the
  // `corrupt` flag reach the UI so the owner sees a warning.
  const policy = snapshot.policy ?? invalidQuotaPolicyFallback();
  const mainProvider = providerKeyForAgent(mainOverride || settings.coordinatorProvider);
  let bots: DiscoveredBot[] = [];
  try {
    bots = options.requireRelationInputs
      ? await listBotsStrict(ctx.localCliRunner ?? ctx.cliRunner)
      : await listBots(ctx.localCliRunner ?? ctx.cliRunner);
  } catch {
    if (options.requireRelationInputs) throw new QuotaRelationStateUnavailableError('bot-discovery-unavailable');
    bots = [];
  }
  // Null prototype: a bot ID of `__proto__`/`constructor` must become an own
  // key, never mutate the map's prototype.
  const botProviders: Record<string, string | null | undefined> = Object.create(null);
  for (const bot of bots) botProviders[bot.id] = providerKeyForAgent(bot.agent);
  let sunday: SundayDepartmentsFile | null;
  if (options.requireRelationInputs) {
    const read = await readSundayDepartmentsStrict(ctx.store, settings);
    if (!read.ok) throw new QuotaRelationStateUnavailableError(read.reason);
    sunday = read.file;
  } else {
    sunday = await readSundayDepartments(ctx.store, settings);
  }
  const coordinatorBots = await readCoordinatorBots(ctx.store, settings, bots, sunday);
  const liveCoordinators = coordinatorBots
    .map((bot) => ({
      id: bot.id,
      name: bot.name,
      provider: providerKeyForAgent(bot.agent),
      main: providerKeyForAgent(bot.agent) === mainProvider,
    }))
    .filter((bot) => bot.provider !== '');
  const departmentHeadProviders = uniqueProviders(liveCoordinators.map((bot) => bot.provider));
  // Rule 2.3 protects every live coordinator provider, even when the reserve
  // selection is narrower (`main` mode).
  const coordinatorProviders = uniqueProviders([mainProvider, ...departmentHeadProviders]);
  // Resolve the custom bot selection here so every caller (quota, auto-pick,
  // display) sees the same provider set instead of falling back to Sunday's
  // legacy single `reserveProvider`.
  const customBotProviders = customBotProvidersFor(policy, botProviders);
  const sources = { mainCoordinatorProvider: mainProvider, departmentHeadProviders, customBotProviders };
  const reserveProviders = resolveReserveProviders(policy, sources);
  const derived = deriveReserveProviderDisplay(policy, sources, botProviders);
  // M-4: bind every quota write to the exact Orca relation + bot agent state the
  // caller confirmed. Reading the same inputs used above keeps the digest
  // deterministic; any agent, coordinator or department change moves it.
  const relationRevision = quotaRelationRevision({
    coordinatorProvider: settings.coordinatorProvider,
    mainProvider,
    sundayDepartments: sunday?.departments ?? null,
    bots,
    liveCoordinators,
    botProviders,
  });
  return {
    policy,
    reserveProviders,
    coordinatorProviders,
    derived,
    liveCoordinators,
    botProviders,
    relationRevision,
    revision: snapshot.revision,
    updatedAt: snapshot.updatedAt,
    corrupt: snapshot.corrupt,
    error: snapshot.error,
  };
}

/**
 * Quota provider keys are a closed, public set. Anything else (for example an
 * internal agent slug that `providerKeyForAgent` passed through) is reduced to
 * a fixed label so a raw agent string never serializes in quota responses.
 */
const PUBLIC_QUOTA_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'opencodeGo',
  'antigravity',
]);

function publicProviderKey(value: string): string {
  return PUBLIC_QUOTA_PROVIDER_KEYS.has(value) ? value : 'Provider';
}

function quotaPolicyErrorField(reason?: string): string | undefined {
  if (!reason) return undefined;
  const separator = reason.indexOf(':');
  if (separator < 0) return undefined;
  const field = reason.slice(separator + 1).trim();
  return field || undefined;
}

function sanitizeQuotaDerived(derived: QuotaReserveProviderDisplay) {
  const botOpaque = (bot: string): string => opaqueDisplayId(bot, 'bot');
  return {
    mode: derived.mode,
    reserveProviders: derived.reserveProviders.map((provider) => publicProviderKey(provider)),
    providers: derived.providers.map((entry) => ({
      provider: publicProviderKey(entry.provider),
      sources: entry.sources.slice(),
      bots: entry.bots.map(botOpaque),
    })),
    unresolvedBots: derived.unresolvedBots.map(botOpaque),
    dispatchBlocked: derived.dispatchBlocked,
  };
}

function sanitizeQuotaPolicyForResponse(policy: QuotaPolicyV1): QuotaPolicyV1 {
  return {
    ...policy,
    reserveFor: {
      mode: policy.reserveFor.mode,
      bots: policy.reserveFor.bots.map((bot) => opaqueDisplayId(bot, 'bot')),
    },
  };
}

/**
 * Public projection of the quota runtime for `/api/quota-policy` and
 * `/api/state`. Raw bot IDs are replaced with deterministic opaque IDs, names
 * go through the approved-label allowlist, and provider/agent slugs are
 * reduced to public product labels, so no internal identifier leaks to an
 * authenticated client or a remote proxy.
 */
function sanitizeQuotaRuntime(runtime: QuotaPolicyRuntime) {
  const liveCoordinators = runtime.liveCoordinators.map((bot) => {
    const id = opaqueDisplayId(bot.id, 'bot');
    return {
      id,
      name: botDisplayName(bot.name, id),
      provider: publicProviderKey(bot.provider),
      main: bot.main,
    };
  });
  return {
    policy: sanitizeQuotaPolicyForResponse(runtime.policy),
    derived: sanitizeQuotaDerived(runtime.derived),
    reserveProviders: runtime.reserveProviders.map((provider) => publicProviderKey(provider)),
    liveCoordinators,
    relationRevision: runtime.relationRevision,
    revision: runtime.revision,
    updatedAt: runtime.updatedAt,
    corrupt: runtime.corrupt,
    ...(runtime.error ? { error: runtime.error } : {}),
  };
}

/**
 * Public projection of a bot/department display value. Mirrors the
 * `/api/oabc/snapshot` filter: a fixed opaque ID, an allowlisted display label
 * and a bounded agent label, so no raw bot ID, name or internal agent slug is
 * ever serialized.
 */
function sanitizeBotField(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return botDisplayName(value, opaqueDisplayId(value, 'bot'));
}

function sanitizeAgentField(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return safeAgentLabel(value);
}

/**
 * External options files are not owner-authored display configuration: their
 * provider keys, model ids, slug patterns and effort levels are free text that
 * could carry a raw bot ID, agent slug or secret. The public projection only
 * echoes a value that belongs to a closed public vocabulary; every other value
 * becomes a deterministic opaque id or is dropped.
 */
const SAFE_OPTION_PROVIDER_KEYS: ReadonlyMap<string, string> = new Map([
  ['anthropic', 'anthropic'],
  ['antigravity', 'antigravity'],
  ['azure', 'azure'],
  ['bedrock', 'bedrock'],
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['deepseek', 'deepseek'],
  ['default', 'default'],
  ['gemini', 'gemini'],
  ['google', 'google'],
  ['groq', 'groq'],
  ['mistral', 'mistral'],
  ['ollama', 'ollama'],
  ['openai', 'openai'],
  ['opencode', 'opencode'],
  ['opencodego', 'opencodeGo'],
  ['openrouter', 'openrouter'],
  ['xai', 'xai'],
]);

function safeOptionProviderKey(value: string): string {
  const normalized = value.normalize('NFKC').trim().toLowerCase();
  return SAFE_OPTION_PROVIDER_KEYS.get(normalized) ?? opaqueDisplayId(value, 'provider');
}

/**
 * S1/S2 + M-1 (round 10): label for a catalog provider row. A key in the public
 * vocabulary gets a label from the closed, server-owned display vocabulary; the
 * external catalog label is never echoed, even for a public key, because it is
 * free text that could relay a non-public provider key, an agent slug or
 * arbitrary text to remote clients. A key outside the vocabulary is an internal
 * identifier, so it becomes a generic `Provider (provider_<sha8>)` label. The
 * hash is the same `<sha8>` used for the key, which keeps two unknown providers
 * distinguishable without revealing either raw key.
 */
function publicProviderOptionLabel(providerId: string): string {
  const normalized = providerId.normalize('NFKC').trim().toLowerCase();
  const publicKey = SAFE_OPTION_PROVIDER_KEYS.get(normalized);
  if (publicKey) {
    return PUBLIC_PROVIDER_LABELS.get(normalized) ?? providerDisplayLabel(publicKey);
  }
  return `Provider (${opaqueDisplayId(providerId, 'provider')})`;
}

/**
 * `coordinatorProvider` is a structured provider key that round-trips to disk.
 * A key in the closed public vocabulary is returned verbatim (for example
 * `antigravity`, which is also listed as an agent id by some catalogs, must
 * never become `agent_<sha8>`). An unknown stored value is projected to the same
 * opaque `provider_<sha8>` form the choice options use, and a save that echoes
 * that projection is restored from disk first, so a projected value is never
 * persisted.
 */
function publicCoordinatorProvider(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return safeOptionProviderKey(trimmed);
}

/**
 * Every opaque display shape the server emits (`provider_<sha8>`,
 * `agent_<sha8>`, `model_<sha8>`, `pool_<sha8>`). Matched case-insensitively and
 * after trimming: a value in one of these shapes is a rendered projection, never
 * a real catalog key, so it must either resolve or be rejected (T3).
 */
const OPAQUE_DISPLAY_VALUE_RE = /^(?:provider|agent|model|pool)_[a-f0-9]{8}$/i;

/**
 * A projected provider key is a display value, never a real catalog key. The
 * settings panel offers the projected catalog keys, and the Auto-pick preview
 * echoes the projected coordinator, so a save/preview can legitimately carry a
 * `provider_<sha8>` value. It is resolved back to exactly one real value before
 * any write:
 *
 * - the projection of the currently stored value (an untouched R1 echo) keeps
 *   the stored value byte-for-byte, whatever its shape (`claude` for a stored
 *   `Claude`);
 * - otherwise a value in an opaque display shape must resolve to exactly one
 *   provider key in the current catalog whose public projection equals it;
 * - an unmatched, ambiguous or non-lowercase opaque value returns `null`, so
 *   the caller rejects it instead of writing a display value to disk.
 *
 * A value that is not a display projection is returned unchanged (existing
 * free-text behaviour); only an opaque shape is trimmed before matching.
 */
async function resolveProjectedCoordinatorProvider(
  ctx: ApiRouteContext,
  incoming: string,
  stored: string,
): Promise<string | null> {
  const requested = incoming.trim();
  // T2/R1: an unchanged echo of the stored value is not a change, even when the
  // public form is a vocabulary key (`Claude` is shown as `claude`).
  if (stored && publicCoordinatorProvider(stored) === requested) return stored;
  if (!OPAQUE_DISPLAY_VALUE_RE.test(requested)) return incoming;
  let options: OptionsPayload;
  try {
    options = await ctx.store.options();
  } catch {
    // Without the real catalog an unmatched projection cannot be resolved;
    // fail closed instead of persisting the display value.
    return null;
  }
  const catalog = options?.optionsByProvider;
  if (!catalog || typeof catalog !== 'object') return null;
  const candidates: string[] = [];
  for (const key of Object.keys(catalog)) {
    if (typeof key !== 'string' || !key.trim()) continue;
    if (safeOptionProviderKey(key) !== requested) continue;
    if (!candidates.includes(key)) candidates.push(key);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

/**
 * Public model-name vocabulary. An external model id is only echoed when its
 * first `-`/`.`-separated token is a known model family and every later token
 * is a known family (optionally with a 1-2 digit version) or a short version
 * token such as `4`, `4o` or `v3`. A pure numeric id and any long numeric
 * segment (for example a raw 12-digit bot id) therefore falls back to the
 * opaque `model_<sha8>` form instead of serializing verbatim.
 */
const SAFE_MODEL_TOKENS: ReadonlySet<string> = new Set([
  'ai21', 'amazon', 'arctic', 'audio', 'baichuan', 'chat', 'chatgpt', 'claude',
  'code', 'coder', 'codellama', 'codestral', 'cohere', 'command', 'dbrx',
  'deepseek', 'doubao', 'embed', 'embedding', 'ernie', 'falcon', 'flash',
  'gemini', 'gemma', 'glm', 'gpt', 'grok', 'haiku', 'hermes', 'instruct',
  'internlm', 'jamba', 'kimi', 'latest', 'llama', 'math', 'meta', 'microsoft',
  'mini', 'minimax', 'mistral', 'mixtral', 'moonshot', 'mpt', 'nano', 'nova',
  'nous', 'o', 'omni', 'openchat', 'opus', 'perplexity', 'phi', 'preview',
  'pro', 'qwen', 'reasoner', 'reasoning', 'replit', 'smaug', 'solar', 'sonar',
  'sonnet', 'starcoder', 'thinking', 'titan', 'together', 'turbo', 'vicuna',
  'vision', 'wizard', 'yi', 'zephyr',
]);

const SAFE_EFFORT_LEVELS: ReadonlySet<string> = new Set([
  'default', 'high', 'highest', 'low', 'lowest', 'max', 'medium', 'minimal',
  'none', 'ultra', 'xhigh',
]);

function safeModelFamilyToken(token: string): boolean {
  if (SAFE_MODEL_TOKENS.has(token)) return true;
  const parts = /^([a-z]+)(\d{1,2}[a-z]?)?$/.exec(token);
  return Boolean(parts && SAFE_MODEL_TOKENS.has(parts[1]));
}

/** A numeric-only token is public only as a short version, never as an id. */
function safeModelVersionToken(token: string): boolean {
  return /^(?:v\d{1,2}|\d{1,2}[a-z]?)$/.test(token);
}

function safeModelToken(token: string): boolean {
  if (!/^[a-z0-9]+$/.test(token)) return false;
  return safeModelFamilyToken(token) || safeModelVersionToken(token);
}

function safeModelId(value: unknown): string {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return '';
  const normalized = raw.normalize('NFKC').toLowerCase();
  if (normalized.length <= 64 && /^[a-z0-9][a-z0-9.-]*$/.test(normalized)) {
    const segments = normalized.split(/[.-]+/);
    // The id must start with a known model family, so a pure numeric or raw
    // bot id can never satisfy the grammar even when it is short.
    if (safeModelFamilyToken(segments[0]) && segments.every(safeModelToken)) {
      return normalized;
    }
  }
  return opaqueDisplayId(raw, 'model');
}

/**
 * A concrete resolved model slug (`opus-high`, `claude/opus/high`) is derived
 * from a validated provider/model/effort by the server, but it is still an
 * external-data string. Echo it only when every path/version/effort segment is
 * on the public allowlist; otherwise return a deterministic opaque id.
 */
function safeResolvedSlug(value: unknown): string {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw) return '';
  if (raw.length <= 128 && /^[a-z0-9][a-z0-9._/-]*$/.test(raw)) {
    const segments = raw.split(/[./-]+/).filter(Boolean);
    if (segments.length > 0 && segments.every(
      (segment) => safeModelToken(segment) || SAFE_EFFORT_LEVELS.has(segment),
    )) {
      return raw;
    }
  }
  return opaqueDisplayId(raw, 'model');
}

const SAFE_SLUG_PLACEHOLDERS: ReadonlySet<string> = new Set([
  '{agent}', '{effort}', '{model}', '{provider}',
]);

/**
 * A slug pattern is echoed only when it is a template over the public
 * placeholders and known-vocabulary literals. A numeric pattern such as
 * `123456789012` (or any unknown literal) is omitted instead of serialized.
 */
function safeSlugPattern(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 64 || !/^[a-z0-9.\-{}]+$/.test(raw)) return null;
  const placeholders = raw.match(/\{[^}]*\}/g) ?? [];
  if (placeholders.length === 0) return null;
  if (placeholders.some((placeholder) => !SAFE_SLUG_PLACEHOLDERS.has(placeholder))) return null;
  const stripped = raw.replace(/\{[^}]*\}/g, '');
  if (/[{}]/.test(stripped)) return null;
  const literals = stripped.split(/[.-]+/).filter(Boolean);
  const safeLiteral = (segment: string): boolean =>
    /^[a-z0-9]+$/.test(segment)
    && (safeModelToken(segment) || SAFE_EFFORT_LEVELS.has(segment));
  return literals.every(safeLiteral) ? raw : null;
}

function safeEffortLevel(value: unknown): string {
  if (typeof value !== 'string') return '';
  const normalized = value.normalize('NFKC').trim().toLowerCase();
  return SAFE_EFFORT_LEVELS.has(normalized) ? normalized : '';
}

/**
 * Sentinel the response projection emits for a stored effort it cannot show.
 * It is deliberately distinct from `''` (truly unspecified): a Legacy save that
 * echoes it unchanged restores the stored value instead of clearing the field.
 * The literal is duplicated in `public/components/choice-list.js`, which must
 * echo it back verbatim.
 */
export const REDACTED_CHOICE_VALUE = '__redacted__';

function projectChoiceEffort(value: unknown): string {
  const safe = safeEffortLevel(value);
  if (safe) return safe;
  return typeof value === 'string' && value.trim() ? REDACTED_CHOICE_VALUE : '';
}

function sanitizeBotCache(
  cache: DepartmentsConfig['discoveredBotsCache'],
): DepartmentsConfig['discoveredBotsCache'] {
  if (!cache) return null;
  return {
    fetchedAt: cache.fetchedAt,
    bots: cache.bots.map((bot) => {
      const id = opaqueDisplayId(bot.id, 'bot');
      return {
        id,
        name: botDisplayName(bot.name, id),
        agent: safeAgentLabel(bot.agent),
        paused: bot.paused,
        ...(bot.specialty
          ? { specialty: approvedDisplayLabel(bot.specialty) ?? 'Configured specialty' }
          : {}),
      };
    }),
  };
}

/** A cache with every ID/name already in the sanitized display shape. */
function isProjectedBotCache(cache: DepartmentsConfig['discoveredBotsCache']): boolean {
  return Boolean(cache && cache.bots.length > 0 && cache.bots.every(
    (bot) => /^bot_[a-f0-9]{8}$/.test(bot.id) && bot.name === `Bot (${bot.id})`,
  ));
}

/**
 * Bidirectional projection between the raw discoverable identifiers and the
 * public response shape. The request handlers build the same projection on read
 * and on save, so a UI round-trip (hide/rename) resolves opaque keys and bot
 * display values back to the raw identifiers the sync adapter matches against.
 */
interface DepartmentsProjection {
  safeKey(rawKey: string): string;
  rawKey(safeKey: string): string;
  labelFor(rawKey: string): string;
  rawBot(value: string): string;
}

function buildDepartmentsProjection(
  state: DepartmentsState,
  extraRawKeys: Iterable<string> = [],
): DepartmentsProjection {
  const keyToSafe = new Map<string, string>();
  const safeToKey = new Map<string, string>();
  const rawToLabel = new Map<string, string>();
  const overrideFor = (rawKey: string): string | undefined => state.config.overrides[rawKey]?.label;
  const addKey = (rawKey: string, projectedKey: string): void => {
    if (!rawKey) return;
    keyToSafe.set(rawKey, projectedKey);
    if (!safeToKey.has(projectedKey)) safeToKey.set(projectedKey, rawKey);
    registerOutboundRawIdentifier(rawKey, 'dept');
  };
  for (const record of state.sync.departments) {
    // Sunday keys and discovered keys both derive from external data (a bot
    // name or an externally written department key), so both become opaque.
    // Owner-added custom departments keep their own identifier.
    const projectedKey = record.source === 'custom'
      ? record.key
      : opaqueDisplayId(record.key, 'dept');
    addKey(record.key, projectedKey);
    const overrideLabel = overrideFor(record.key);
    rawToLabel.set(
      record.key,
      overrideLabel
        ?? (record.source === 'discovered'
          ? botDisplayName(record.key, opaqueDisplayId(record.key, 'bot'))
          : record.source === 'sunday'
            ? approvedDisplayLabel(record.label) ?? `Department (${projectedKey})`
            : record.label),
    );
  }
  // A key that survives in config but is no longer in the sync result was
  // projected through the fallback opaque ID; register it so the round-trip
  // still resolves to the original identifier.
  const configKeys = new Set<string>([
    ...state.config.hidden,
    ...Object.keys(state.config.overrides),
    ...state.config.custom.map((entry) => entry.key),
  ]);
  for (const rawKey of configKeys) {
    if (!keyToSafe.has(rawKey)) addKey(rawKey, opaqueDisplayId(rawKey, 'dept'));
  }
  // Profiles may still carry a department that vanished from the current sync
  // result and config. Register those stored keys too, otherwise an opaque
  // `dept_...` mapped back on save would persist as a brand-new opaque key and
  // lose the real binding.
  for (const rawKey of extraRawKeys) {
    if (!keyToSafe.has(rawKey)) addKey(rawKey, opaqueDisplayId(rawKey, 'dept'));
  }

  const botToRaw = new Map<string, string>();
  const addBot = (rawBot: string, includeIdentity: boolean, isDisplayName: boolean): void => {
    if (!rawBot) return;
    registerOutboundRawIdentifier(rawBot, 'bot', isDisplayName);
    const opaque = opaqueDisplayId(rawBot, 'bot');
    if (includeIdentity && !botToRaw.has(rawBot)) botToRaw.set(rawBot, rawBot);
    for (const safe of [opaque, botDisplayName(rawBot, opaque)]) {
      if (!botToRaw.has(safe)) botToRaw.set(safe, rawBot);
    }
  };
  for (const record of state.sync.departments) if (record.bot) addBot(record.bot, true, true);
  for (const entry of state.config.custom) if (entry.bot) addBot(entry.bot, true, true);
  for (const bot of state.config.discoveredBotsCache?.bots ?? []) {
    addBot(bot.name, true, true);
    addBot(bot.id, false, false);
  }
  return {
    safeKey: (rawKey) => keyToSafe.get(rawKey) ?? opaqueDisplayId(rawKey, 'dept'),
    rawKey: (safeKey) => safeToKey.get(safeKey) ?? safeKey,
    labelFor: (rawKey) => rawToLabel.get(rawKey) ?? `Department (${opaqueDisplayId(rawKey, 'dept')})`,
    rawBot: (value) => botToRaw.get(value) ?? value,
  };
}

/**
 * B1 fix 2: the live projection can map two distinct raw department identities
 * to the same safe key (an old stored department absent from sync projects to
 * `dept_<sha8>`, and a current custom department may already use that exact
 * key). The response sanitizers keep the first record and silently skip the
 * second, which is not acceptable for a portable backup. Allocate one unique
 * export key per raw identity before any export map is built, then use this one
 * allocation for profiles, the active profile, custom entries, overrides and
 * hidden references. Export-only: the Legacy read/save projection above is
 * untouched.
 */
function buildExportDepartmentsProjection(
  projection: DepartmentsProjection,
  rawKeys: Iterable<string>,
): DepartmentsProjection {
  // Keep every key string the store accepts, including the empty string: an
  // empty stored department key still projects to a generated dept_<sha8> and
  // must take part in collision handling like any other raw identity.
  const keys = Array.from(new Set(Array.from(rawKeys).filter((key) => typeof key === 'string')));
  const base = new Map<string, string>();
  for (const key of keys) base.set(key, projection.safeKey(key));
  const allocated = new Map<string, string>();
  const used = new Set<string>();
  for (const key of keys) {
    if (base.get(key) === key) {
      allocated.set(key, key);
      used.add(key);
    }
  }
  for (const key of [...keys].sort()) {
    if (allocated.has(key)) continue;
    let candidate = base.get(key) as string;
    if (used.has(candidate)) {
      const suffix = opaqueDisplayId(key, 'dept').slice('dept_'.length);
      candidate = `${base.get(key)}_${suffix}`;
      let attempt = 1;
      while (used.has(candidate)) candidate = `${base.get(key)}_${suffix}_${attempt++}`;
    }
    used.add(candidate);
    allocated.set(key, candidate);
  }
  return {
    safeKey: (rawKey) => allocated.get(rawKey) ?? projection.safeKey(rawKey),
    rawKey: (safeKey) => projection.rawKey(safeKey),
    labelFor: (rawKey) => projection.labelFor(rawKey),
    rawBot: (value) => projection.rawBot(value),
  };
}

/** Every raw department identity referenced by the portable backup artifact. */
function collectBackupRawDepartmentKeys(
  profiles: readonly Profile[],
  active: ActiveProfile | null,
  departmentsConfig: unknown,
): string[] {
  const keys = new Set<string>();
  for (const profile of profiles) {
    for (const key of Object.keys(profile.departments || {})) keys.add(key);
  }
  for (const key of Object.keys(active?.departments || {})) keys.add(key);
  const config = normalizeDepartmentsConfig(departmentsConfig);
  for (const key of Object.keys(config.overrides)) keys.add(key);
  for (const key of config.hidden) keys.add(key);
  for (const entry of config.custom) keys.add(entry.key);
  return [...keys];
}

/**
 * Redacts the departments sync result + owner config. Discovered and Sunday
 * keys become deterministic opaque IDs; owner-added custom identifiers stay
 * stable. Labels fall back to a bounded fixed form unless an allowlisted name
 * or an explicit owner rename exists.
 */
function sanitizeDepartmentsState(state: DepartmentsState) {
  const projection = buildDepartmentsProjection(state);
  const safeKey = projection.safeKey;
  const departments = state.sync.departments.map((record) => {
    const key = safeKey(record.key);
    return {
      key,
      label: projection.labelFor(record.key),
      bot: sanitizeBotField(record.bot),
      agent: sanitizeAgentField(record.agent),
      source: record.source,
      hidden: record.hidden,
      available: record.available,
      selected: record.selected
        ? {
            agent: record.selected.agent ? safeAgentLabel(record.selected.agent) : '',
            model: safeModelId(record.selected.model),
            effort: safeEffortLevel(record.selected.effort),
          }
        : null,
      // Sunday `notes` is free-form external text; it is never echoed.
      notes: '',
    };
  });
  const overrides: DepartmentsConfig['overrides'] = {};
  for (const [key, value] of Object.entries(state.config.overrides)) {
    overrides[safeKey(key)] = value;
  }
  const config: DepartmentsConfig = {
    version: 1,
    hidden: state.config.hidden.map(safeKey),
    overrides,
    custom: state.config.custom.map((entry) => ({
      key: safeKey(entry.key),
      label: entry.label,
      ...(entry.bot ? { bot: sanitizeBotField(entry.bot) ?? '' } : {}),
    })),
    discoveredBotsCache: sanitizeBotCache(state.config.discoveredBotsCache),
  };
  const warningCount = Math.max(state.sync.warnings.length, state.sync.warningCodes.length);
  const warnings = Array.from({ length: warningCount }, (_unused, index) =>
    departmentWarningLabel(state.sync.warningCodes[index]));
  return {
    departments,
    warnings,
    warningCodes: state.sync.warningCodes.slice(),
    usedCache: state.sync.usedCache,
    syncedAt: state.sync.syncedAt,
    config,
  };
}

/**
 * Redacts the Sunday options payload echoed by `/api/state`: provider agent
 * IDs, department bot bindings and the selected agent are internal identifiers
 * and go through the same opaque/bounded labels as the snapshot. Fields are
 * rebuilt from an explicit allowlist; no option object is spread, so an
 * unexpected key in the external file can never serialize verbatim.
 */
function sanitizeOptionsForResponse(options: {
  optionsByProvider: Record<string, any>;
  departments: Record<string, any>;
}, projection: DepartmentsProjection): { optionsByProvider: Record<string, any>; departments: Record<string, any> } {
  const optionsByProvider: Record<string, any> = {};
  for (const [providerId, value] of Object.entries(options.optionsByProvider || {})) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const safeProviderId = safeOptionProviderKey(providerId);
    if (Object.prototype.hasOwnProperty.call(optionsByProvider, safeProviderId)) continue;
    const models: Record<string, any>[] = [];
    if (Array.isArray(value.models)) {
      for (const model of value.models) {
        if (!model || typeof model !== 'object' || Array.isArray(model) || typeof model.id !== 'string' || !model.id) {
          continue;
        }
        const id = safeModelId(model.id);
        if (!id) continue;
        const efforts = Array.isArray(model.efforts)
          ? Array.from(new Set(model.efforts.map((effort: unknown) => safeEffortLevel(effort)).filter(Boolean)))
          : [];
        const defaultEffort = safeEffortLevel(model.defaultEffort);
        const slugPattern = safeSlugPattern(model.slugPattern);
        models.push({
          id,
          ...(efforts.length ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
          ...(slugPattern ? { slugPattern } : {}),
        });
      }
    }
    optionsByProvider[safeProviderId] = {
      label: publicProviderOptionLabel(providerId),
      agentIds: Array.isArray(value.agentIds) ? value.agentIds.map((id: unknown) => safeAgentLabel(id)) : [],
      models,
    };
  }
  const departments: Record<string, any> = {};
  for (const [rawKey, value] of Object.entries(options.departments || {})) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const selected = value.selected && typeof value.selected === 'object' && !Array.isArray(value.selected)
      ? {
          agent: sanitizeAgentField(value.selected.agent) ?? '',
          model: safeModelId(value.selected.model),
          effort: safeEffortLevel(value.selected.effort),
        }
      : null;
    departments[projection.safeKey(rawKey)] = {
      label: projection.labelFor(rawKey),
      bot: sanitizeBotField(value.bot),
      // Sunday `notes` is free-form external text; it is never echoed.
      notes: '',
      ...(selected ? { selected } : {}),
    };
  }
  return { optionsByProvider, departments };
}

/**
 * Remote (non direct-loopback) backup exports must not echo raw bot IDs from
 * `departments-config.json` either. The full backup is an owner-PC artifact;
 * a proxied/paired client only needs a redacted config view.
 */
function sanitizeDepartmentsConfigForRemote(raw: unknown, projection: DepartmentsProjection): DepartmentsConfig {
  const config = normalizeDepartmentsConfig(raw);
  const safeKey = (key: string): string => projection.safeKey(key);
  const safeLabel = (rawKey: string, label: unknown): string =>
    approvedDisplayLabel(label)
    ?? approvedDisplayLabel(projection.labelFor(rawKey))
    ?? `Department (${projection.safeKey(rawKey)})`;
  const overrides: DepartmentsConfig['overrides'] = {};
  for (const [key, value] of Object.entries(config.overrides)) {
    overrides[safeKey(key)] = {
      ...(typeof value.hidden === 'boolean' ? { hidden: value.hidden } : {}),
      ...(typeof value.label === 'string' && value.label
        ? { label: safeLabel(key, value.label) }
        : {}),
    };
  }
  return {
    version: 1,
    hidden: config.hidden.map(safeKey),
    overrides,
    custom: config.custom.map((entry) => ({
      key: safeKey(entry.key),
      label: safeLabel(entry.key, entry.label),
      ...(entry.bot ? { bot: sanitizeBotField(entry.bot) ?? '' } : {}),
    })),
    discoveredBotsCache: sanitizeBotCache(config.discoveredBotsCache),
  };
}

/**
 * Maps the opaque bot IDs the UI edits back to the raw IDs the policy stores.
 * The opaque ID is deterministic, so every known raw ID is mapped once.
 */
function quotaBotIdReverseMap(...sources: Array<Iterable<string>>): Map<string, string> {
  const reverse = new Map<string, string>();
  for (const source of sources) {
    for (const raw of source) {
      if (typeof raw !== 'string' || !raw) continue;
      reverse.set(opaqueDisplayId(raw, 'bot'), raw);
    }
  }
  return reverse;
}

/** Inverse of `sanitizeQuotaPolicyForResponse` for the writable `bots` list. */
function restoreQuotaPolicyBots(policy: unknown, reverse: Map<string, string>): unknown {
  const record = asRecord(policy);
  if (!record) return policy;
  const reserveFor = asRecord(record.reserveFor);
  if (!reserveFor || !Array.isArray(reserveFor.bots)) return policy;
  const bots = reserveFor.bots.map((entry) => (
    typeof entry === 'string' ? (reverse.get(entry) ?? entry) : entry
  ));
  return { ...record, reserveFor: { ...reserveFor, bots } };
}

const WARNING_MESSAGES_EN: Record<string, string> = {
  'coordinator-provider': 'The primary worker uses the same provider as the coordinator',
  'reviewer-same-provider': 'The primary reviewer uses the same provider as the worker',
  'missing-model': 'A configured choice is no longer in the latest options list',
  'blocked': 'A configured choice is in the owner blocklist',
  'swarm-without-reviewers': 'Swarm is on but a 1:1 reviewer is not enabled',
  'options-unreadable': 'The options file could not be read, so warnings could not be checked',
};

function warningMessages(
  profile: Profile | null,
  settings: Settings,
  options: unknown,
  departments: unknown,
  lang: 'en' | 'th' = 'th',
): string[] {
  if (!profile) return [];
  try {
    return evaluateWarnings(profile, settings, options, departments as any)
      .map((item) => (lang === 'en'
        ? (WARNING_MESSAGES_EN[item.code] ?? 'A configuration warning needs attention')
        : scrubTextValue(item.message)));
  } catch {
    return [];
  }
}

function activeBaseUrl(settings: Settings, listenPort: number): string {
  const remote = settings.remoteAccess;
  if (remote.mode === 'tailscale-funnel' && remote.tailscaleFunnel.url) return remote.tailscaleFunnel.url;
  if (remote.mode === 'tailscale-serve' && remote.tailscaleServe.url) return remote.tailscaleServe.url;
  if (remote.mode === 'cloudflare-tunnel' && remote.cloudflareTunnel.hostname) {
    return `https://${remote.cloudflareTunnel.hostname}`;
  }
  return `http://${DEFAULT_BIND_HOST}:${listenPort || settings.server.port}`;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleHealth(ctx: ApiRouteContext): Promise<void> {
  const settings = await ctx.store.getSettings();
  sendJson(ctx.res, 200, {
    ok: true,
    version: appVersion(),
    mode: settings.remoteAccess.mode,
    port: ctx.listenPort || settings.server.port,
    bindHost: DEFAULT_BIND_HOST,
  });
}

async function handleAuthState(ctx: ApiRouteContext): Promise<void> {
  let hasPassword = false;
  let requirePasswordOnPc = true;
  let settingsError = false;
  try {
    const settings = await ctx.store.getSettings();
    hasPassword = Boolean(settings.passwordHash && settings.passwordSalt);
    requirePasswordOnPc = settings.auth.requirePasswordOnPc;
  } catch {
    // Fail-closed: a broken settings file must never look like "needs setup".
    settingsError = true;
    hasPassword = false;
    requirePasswordOnPc = true;
  }
  const needsSetup = !settingsError && !hasPassword && requirePasswordOnPc;
  // Architecture §1.1.1 item 2 & 7: an unauthenticated remote request learns
  // only the four minimal fields (never leaking requirePasswordOnPc/hasPassword).
  const exposeDetails = !settingsError && (ctx.loopbackDirect || ctx.auth.authenticated);
  const payload: Record<string, unknown> = {
    authenticated: ctx.auth.authenticated,
    needsSetup: exposeDetails ? needsSetup : false,
    settingsError,
    isLoopbackDirect: ctx.loopbackDirect,
  };
  if (exposeDetails) {
    payload.requirePasswordOnPc = requirePasswordOnPc;
    payload.hasPassword = hasPassword;
  }
  if (ctx.auth.authenticated) {
    payload.authMethod = ctx.auth.method;
    if (ctx.auth.deviceId) payload.deviceId = ctx.auth.deviceId;
  } else if (ctx.loopbackDirect && needsSetup && !settingsError) {
    payload.setupRequiredOnPc = true;
  }
  sendJson(ctx.res, 200, payload);
}

async function handleSetup(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  const password = stringValue(body?.password, PASSWORD_MAX_LEN + 1);
  if (password.length < PASSWORD_MIN_LEN || password.length > PASSWORD_MAX_LEN) {
    sendJson(ctx.res, 400, { error: `รหัสผ่านต้องมี ${PASSWORD_MIN_LEN}..${PASSWORD_MAX_LEN} ตัวอักษร`, code: 'PASSWORD_LENGTH_INVALID' });
    return;
  }
  const settings = await ctx.store.getSettings();
  if (settings.passwordHash) {
    sendJson(ctx.res, 409, { error: 'ตั้งรหัสผ่านไปแล้ว', code: 'PASSWORD_ALREADY_SET' });
    return;
  }
  const nextRequirePasswordOnPc = typeof body?.requirePasswordOnPc === 'boolean'
    ? body.requirePasswordOnPc
    : settings.auth.requirePasswordOnPc;
  const release = semaphoreFor(ctx.store).tryAcquire();
  if (!release) {
    sendRateLimited(ctx.res, 5, 'ระบบกำลังตรวจสอบรหัสผ่าน กรุณาลองใหม่ในอีกสักครู่');
    return;
  }
  let credentials;
  try {
    credentials = await ctx.store.setupPasswordAtomic(password, {
      requirePasswordOnPc: nextRequirePasswordOnPc,
    });
  } finally {
    release();
  }
  const session = await ctx.store.createVerifiedSession(credentials, false, 'web', 'ตั้งรหัสผ่าน', ctx.now());
  if (!session) {
    sendJson(ctx.res, 409, { error: 'รหัสผ่านถูกเปลี่ยนแล้ว กรุณาเข้าสู่ระบบใหม่', code: 'PASSWORD_CHANGED' });
    return;
  }
  sendJson(
    ctx.res,
    200,
    {
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      requirePasswordOnPc: nextRequirePasswordOnPc,
    },
    { 'set-cookie': sessionCookie(session.token, SESSION_WEB_MS / 1000, ctx.https) },
  );
}

async function handleAuthPcPolicy(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  if (!body || typeof body.requirePasswordOnPc !== 'boolean') {
    sendJson(ctx.res, 400, { error: 'กรุณาระบุค่า requirePasswordOnPc เป็น true หรือ false', code: 'INVALID_PC_POLICY' });
    return;
  }
  const target = body.requirePasswordOnPc;

  if (!target) {
    const pre = ctx.rateLimiter.check(ctx.clientKey, ctx.isRemote, ctx.now());
    if (!pre.allowed) {
      sendRateLimited(ctx.res, pre.retryAfterSec, 'ลองรหัสผ่านผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
      return;
    }
    const release = semaphoreFor(ctx.store).tryAcquire();
    if (!release) {
      sendRateLimited(ctx.res, 5, 'ระบบกำลังตรวจสอบรหัสผ่าน กรุณาลองใหม่ในอีกสักครู่');
      return;
    }
    let result;
    try {
      result = await ctx.store.setRequirePasswordOnPc(false, {
        currentPassword: stringValue(body.currentPassword, PASSWORD_MAX_LEN + 1),
        nowMs: ctx.now(),
      });
    } finally {
      release();
    }
    if (!result.ok && result.code === 'INVALID_CURRENT_PASSWORD') {
      const after = ctx.rateLimiter.recordFailure(ctx.clientKey, ctx.isRemote, ctx.now());
      if (after.delayMs > 0) await ctx.delay(after.delayMs);
      if (!after.allowed) {
        sendRateLimited(ctx.res, after.retryAfterSec, 'ลองรหัสผิดหลายครั้งเกินกำหนด กรุณารอแล้วลองใหม่');
        return;
      }
      sendJson(ctx.res, 400, { error: result.message, code: result.code });
      return;
    }
    if (!result.ok) {
      sendJson(ctx.res, 400, { error: result.message, code: result.code });
      return;
    }
    if (result.changed) ctx.rateLimiter.recordSuccess(ctx.clientKey);
    // N5: this response carries the owner blocklist reasons; on a cold server
    // no other route may have run yet, so register every identifier here.
    await registerAllOutboundIdentifiers(ctx);
    sendJson(ctx.res, 200, {
      ok: true,
      settings: sanitizeSettings(result.settings, ctx.loopbackDirect),
      requiresLogin: false,
    });
    return;
  }

  const result = await ctx.store.setRequirePasswordOnPc(true, { nowMs: ctx.now() });
  if (!result.ok) {
    sendJson(ctx.res, 400, { error: result.message, code: result.code });
    return;
  }
  // Turning the PC password requirement ON invalidates every loopback-bypass
  // stream immediately: those clients are no longer authenticated.
  if (result.changed) ctx.oabcLiveRead.closeLoopbackBypassStreams();
  // เปิดกลับเป็น ON ขณะใช้ loopback-bypass: ห้ามออก session cookie แทน — ให้กลับหน้าล็อกอิน
  const requiresLogin = ctx.auth.method === 'loopback-bypass';
  await registerAllOutboundIdentifiers(ctx);
  sendJson(ctx.res, 200, {
    ok: true,
    settings: sanitizeSettings(result.settings, ctx.loopbackDirect),
    requiresLogin,
  });
}

async function handleLogin(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  const password = stringValue(body?.password, PASSWORD_MAX_LEN + 1);
  const rememberMe = body?.rememberMe === true;
  const clientType = stringValue(body?.clientType, 40) || 'web';

  const pre = ctx.rateLimiter.check(ctx.clientKey, ctx.isRemote, ctx.now());
  if (!pre.allowed) {
    sendRateLimited(ctx.res, pre.retryAfterSec, 'ลองรหัสผ่านผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    return;
  }

  const settings = await ctx.store.getSettings();
  if (!settings.passwordHash || !settings.passwordSalt) {
    if (ctx.isRemote) {
      const after = ctx.rateLimiter.recordFailure(ctx.clientKey, ctx.isRemote, ctx.now());
      if (after.delayMs > 0) await ctx.delay(after.delayMs);
      if (!after.allowed) {
        sendRateLimited(ctx.res, after.retryAfterSec, 'ลองรหัสผิดหลายครั้งเกินกำหนด กรุณารอแล้วลองใหม่');
        return;
      }
      sendJson(ctx.res, 401, { error: 'รหัสผ่านไม่ถูกต้อง', code: 'INVALID_PASSWORD' });
      return;
    }
    sendJson(ctx.res, 400, { error: 'ยังไม่ได้ตั้งรหัสผ่านบนเครื่องคอมหลัก', code: 'PASSWORD_NOT_SET' });
    return;
  }

  const release = semaphoreFor(ctx.store).tryAcquire();
  if (!release) {
    sendRateLimited(ctx.res, 5, 'ระบบกำลังตรวจสอบรหัสผ่าน กรุณาลองใหม่ในอีกสักครู่');
    return;
  }
  let valid = false;
  try {
    if (password.length >= PASSWORD_MIN_LEN && password.length <= PASSWORD_MAX_LEN) {
      valid = await verifyPasswordAsync(password, settings.passwordHash, settings.passwordSalt);
    }
  } finally {
    release();
  }

  if (!valid) {
    const after = ctx.rateLimiter.recordFailure(ctx.clientKey, ctx.isRemote, ctx.now());
    if (after.delayMs > 0) await ctx.delay(after.delayMs);
    if (!after.allowed) {
      sendRateLimited(ctx.res, after.retryAfterSec, 'ลองรหัสผิดหลายครั้งเกินกำหนด กรุณารอแล้วลองใหม่');
      return;
    }
    sendJson(ctx.res, 401, { error: 'รหัสผ่านไม่ถูกต้อง', code: 'INVALID_PASSWORD' });
    return;
  }

  const session = await ctx.store.createVerifiedSession(
    { passwordHash: settings.passwordHash, passwordSalt: settings.passwordSalt },
    rememberMe, clientType, 'รหัสผ่าน', ctx.now(),
  );
  if (!session) {
    sendJson(ctx.res, 401, { error: 'รหัสผ่านถูกเปลี่ยนแล้ว กรุณาเข้าสู่ระบบใหม่', code: 'PASSWORD_CHANGED' });
    return;
  }
  ctx.rateLimiter.recordSuccess(ctx.clientKey);
  const maxAgeSec = (rememberMe ? SESSION_REMEMBER_MS : SESSION_WEB_MS) / 1000;
  sendJson(
    ctx.res,
    200,
    { ok: true, token: session.token, expiresAt: session.expiresAt },
    { 'set-cookie': sessionCookie(session.token, maxAgeSec, ctx.https) },
  );
}

async function handlePairingRedeem(ctx: ApiRouteContext): Promise<void> {
  // Fail-closed: a corrupt settings file must answer 503 here as well.
  await ctx.store.getSettings();
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  const code = stringValue(body?.code, 64);
  const deviceName = stringValue(body?.deviceName, 80);

  const pre = ctx.rateLimiter.check(ctx.clientKey, ctx.isRemote, ctx.now());
  if (!pre.allowed) {
    sendRateLimited(ctx.res, pre.retryAfterSec, 'ลองรหัสผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    return;
  }

  const userAgent = stringValue(ctx.req.headers['user-agent'], 120);
  let result;
  try {
    result = ctx.store.redeemPairingCodeAtomic(code, deviceName, userAgent, ctx.now());
  } catch {
    sendJson(ctx.res, 500, { error: 'ไม่สามารถยกเลิกรหัสจับคู่ที่ใช้แล้วได้ กรุณาลองใหม่', code: 'PAIRING_REDEEM_FAILED' });
    return;
  }
  if (!result.ok) {
    const after = ctx.rateLimiter.recordFailure(ctx.clientKey, ctx.isRemote, ctx.now());
    if (after.delayMs > 0) await ctx.delay(after.delayMs);
    if (!after.allowed) {
      sendRateLimited(ctx.res, after.retryAfterSec, 'ลองรหัสผิดหลายครั้งเกินกำหนด กรุณารอแล้วลองใหม่');
      return;
    }
    sendJson(ctx.res, 401, { error: 'รหัสจับคู่ไม่ถูกต้องหรือหมดอายุแล้ว', code: 'PAIRING_CODE_INVALID' });
    return;
  }

  ctx.rateLimiter.recordSuccess(ctx.clientKey);
  sendJson(
    ctx.res,
    200,
    { ok: true, token: result.token, device: result.device },
    { 'set-cookie': sessionCookie(result.token, DEVICE_COOKIE_MAX_AGE_SEC, ctx.https) },
  );
}

async function handlePairingCreate(ctx: ApiRouteContext): Promise<void> {
  const settings = await ctx.store.getSettings();
  const pairing = ctx.store.createPairingCode(ctx.now());
  const pairPath = `/#pair=${encodeURIComponent(pairing.code)}`;
  const base = activeBaseUrl(settings, ctx.listenPort).replace(/\/+$/, '');
  sendJson(ctx.res, 200, {
    code: pairing.code,
    pairPath,
    pairUrl: `${base}${pairPath}`,
    expiresAt: pairing.expiresAt,
  });
}

async function handlePairingPendingCancel(ctx: ApiRouteContext): Promise<void> {
  try {
    ctx.store.cancelPendingPairing();
  } catch {
    sendJson(ctx.res, 500, { error: 'ไม่สามารถยกเลิกรหัสจับคู่ที่ค้างอยู่ได้', code: 'PAIRING_CANCEL_FAILED' });
    return;
  }
  sendJson(ctx.res, 200, { ok: true });
}

async function handleDevices(ctx: ApiRouteContext): Promise<void> {
  sendJson(ctx.res, 200, {
    devices: ctx.store.listPairedDevices(ctx.auth.deviceId ?? undefined),
  });
}

async function handleDeviceDelete(ctx: ApiRouteContext, params: string[]): Promise<void> {
  const id = params[0] || '';
  const isCurrentDevice = ctx.auth.deviceId === id;
  if (!ctx.loopbackDirect && !isCurrentDevice) {
    sendJson(ctx.res, 403, { error: 'เพิกถอนอุปกรณ์เครื่องอื่นได้เฉพาะบนเครื่องคอมหลักเท่านั้น', code: 'DEVICE_REVOKE_FORBIDDEN' });
    return;
  }
  if (!id || !ctx.store.revokePairedDevice(id)) {
    sendJson(ctx.res, 404, { error: 'ไม่พบอุปกรณ์นี้', code: 'DEVICE_NOT_FOUND' });
    return;
  }
  ctx.oabcLiveRead.closeDeviceStreams(id);
  sendJson(ctx.res, 200, { ok: true }, isCurrentDevice ? { 'set-cookie': clearSessionCookie(ctx.https) } : {});
}

async function handleDevicesRevokeAll(ctx: ApiRouteContext): Promise<void> {
  const revokedCount = ctx.store.revokeAllPairedDevices();
  ctx.oabcLiveRead.closeDeviceStreams();
  sendJson(ctx.res, 200, { ok: true, revokedCount });
}

async function handleRemoteAccess(ctx: ApiRouteContext): Promise<void> {
  const settings = await ctx.store.getSettings();
  const status = await getRemoteAccessStatusWithPort(settings, ctx.cliRunner, ctx.listenPort);
  sendJson(ctx.res, 200, { status, canManageRemoteAccess: ctx.loopbackDirect });
}

/**
 * Per-action owner re-auth for sensitive PC actions (public remote mode,
 * bulk revocation). The caller must prove ownership with the current
 * password even when it already holds a loopback/authenticated session.
 * Returns the verified credential snapshot only when verification succeeded;
 * any failure has already sent the response. Callers that mutate settings must
 * pass this proof to `saveSettingsWithOwnerProof` so a concurrent password
 * rotation invalidates it at commit time.
 */
async function verifyOwnerReauth(
  ctx: ApiRouteContext,
  body: Record<string, any> | null,
): Promise<OwnerCredentialProof | null> {
  const credentials = await ctx.store.getOwnerCredentialProof();
  if (!credentials.passwordHash || !credentials.passwordSalt) {
    sendJson(ctx.res, 403, {
      error: 'ยังไม่ได้ตั้งรหัสผ่านบนเครื่องคอมหลัก จึงยืนยันเจ้าของเครื่องไม่ได้',
      code: 'OWNER_REAUTH_REQUIRED',
    });
    return null;
  }
  const password = stringValue(body?.currentPassword, PASSWORD_MAX_LEN + 1);
  if (!password) {
    sendJson(ctx.res, 403, {
      error: 'ต้องยืนยันรหัสผ่านเจ้าของเครื่อง (currentPassword) สำหรับคำสั่งนี้',
      code: 'OWNER_PASSWORD_REQUIRED',
    });
    return null;
  }
  const pre = ctx.rateLimiter.check(ctx.clientKey, ctx.isRemote, ctx.now());
  if (!pre.allowed) {
    sendRateLimited(ctx.res, pre.retryAfterSec, 'ลองรหัสผ่านผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    return null;
  }
  const release = semaphoreFor(ctx.store).tryAcquire();
  if (!release) {
    sendRateLimited(ctx.res, 5, 'ระบบกำลังตรวจสอบรหัสผ่าน กรุณาลองใหม่ในอีกสักครู่');
    return null;
  }
  let valid = false;
  try {
    if (password.length >= PASSWORD_MIN_LEN && password.length <= PASSWORD_MAX_LEN) {
      valid = await verifyPasswordAsync(password, credentials.passwordHash, credentials.passwordSalt);
    }
  } finally {
    release();
  }
  if (!valid) {
    const after = ctx.rateLimiter.recordFailure(ctx.clientKey, ctx.isRemote, ctx.now());
    if (after.delayMs > 0) await ctx.delay(after.delayMs);
    if (!after.allowed) {
      sendRateLimited(ctx.res, after.retryAfterSec, 'ลองรหัสผิดหลายครั้งเกินกำหนด กรุณารอแล้วลองใหม่');
      return null;
    }
    sendJson(ctx.res, 403, { error: 'รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง', code: 'OWNER_REAUTH_INVALID' });
    return null;
  }
  ctx.rateLimiter.recordSuccess(ctx.clientKey);
  return { passwordHash: credentials.passwordHash, passwordSalt: credentials.passwordSalt };
}

const OABC_OWNER_REAUTH_BODY_LIMIT = 16 * 1024;
const OABC_OWNER_REAUTH_BODY_KEYS = new Set(['currentPassword', 'operation']);

/**
 * H-1: issues a short-lived owner-reauth grant bound to the current session
 * and one sensitive OABC read/preview operation. Direct loopback only; the
 * owner password is verified with the shared rate limiter and proof snapshot.
 */
async function handleOabcOwnerReauth(ctx: ApiRouteContext): Promise<void> {
  if (!ctx.loopbackDirect || ctx.isRemote) {
    sendJson(ctx.res, 403, {
      ok: false,
      code: 'PC_ONLY_ACTION',
      error: 'owner re-authentication grants are available only on the owner PC',
    });
    return;
  }
  if (!isJsonContentType(ctx.req)) throw new UnsupportedMediaTypeError();
  const body = asRecord(await readJsonBody(ctx.req, OABC_OWNER_REAUTH_BODY_LIMIT));
  if (!body) {
    sendJson(ctx.res, 400, { ok: false, code: 'INVALID_INPUT', error: 'request body must be an object' });
    return;
  }
  for (const key of Object.keys(body)) {
    if (!OABC_OWNER_REAUTH_BODY_KEYS.has(key)) {
      sendJson(ctx.res, 400, { ok: false, code: 'UNKNOWN_FIELD', error: 'unknown envelope field', field: key });
      return;
    }
  }
  const operation = body.operation;
  if (!isOabcOwnerReauthOperation(operation)) {
    sendJson(ctx.res, 400, {
      ok: false,
      code: 'INVALID_INPUT',
      error: 'operation must name a sensitive OABC read or preview',
      field: 'operation',
    });
    return;
  }
  if (typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
    sendJson(ctx.res, 403, {
      ok: false,
      code: 'OWNER_REAUTH_REQUIRED',
      error: 'owner password is required to re-authenticate',
    });
    return;
  }
  const proof = await verifyOwnerReauth(ctx, body);
  if (!proof) return;
  const minted = mintOabcOwnerReauthGrant(ctx, operation, proof);
  if (!minted) {
    sendJson(ctx.res, 403, {
      ok: false,
      code: 'OWNER_REAUTH_INVALID',
      error: 'owner re-authentication grants require a password or paired-device session',
    });
    return;
  }
  sendJson(ctx.res, 200, {
    ok: true,
    grant: minted.grant,
    operation: minted.operation,
    expiresAt: minted.expiresAt,
  }, { 'cache-control': 'no-store' });
}

function normalizeServeUrlValue(value: unknown): string {
  // Keep this identical to `migrateSettings`: any non-string is coerced to ''
  // instead of being silently ignored, so a `null`/number/object URL is
  // compared and patched consistently.
  return typeof value === 'string' ? value : '';
}

const REMOTE_MODES: RemoteAccessMode[] = ['off', 'tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel'];

async function handleRemoteAccessMode(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  const mode = stringValue(body?.mode, 40) as RemoteAccessMode;
  if (!REMOTE_MODES.includes(mode)) {
    sendJson(ctx.res, 400, { error: 'โหมดการเข้าถึงระยะไกลไม่ถูกต้อง', code: 'INVALID_REMOTE_MODE' });
    return;
  }

  // Public doors (Tailscale Funnel / Cloudflare named tunnel) expose the API
  // to the internet. Enabling one requires fresh per-action owner proof even
  // on direct loopback, so a hijacked desktop session cannot open the door.
  let ownerProof: OwnerCredentialProof | null = null;
  if (OWNER_REAUTH_REMOTE_MODES.has(mode)) {
    ownerProof = await verifyOwnerReauth(ctx, body);
    if (!ownerProof) return;
  }

  const cloudflareInput = asRecord(body?.cloudflareTunnel);
  if (cloudflareInput) {
    const hostname = stringValue(cloudflareInput.hostname, 253).trim();
    if (hostname.toLocaleLowerCase().includes(CLOUDFLARE_QUICK_TUNNEL_HOST)) {
      sendJson(ctx.res, 400, {
        error: 'ปฏิเสธลิงก์ Quick Tunnel (trycloudflare.com) — ต้องใช้ Named Tunnel ที่ผูกโดเมนส่วนตัวเท่านั้น',
        code: 'CLOUDFLARE_QUICK_TUNNEL_REJECTED',
      });
      return;
    }
  }
  const buildCandidate = (settings: Settings): Settings => {
    if (!cloudflareInput) return settings;
    return {
      ...settings,
      remoteAccess: {
        ...settings.remoteAccess,
        cloudflareTunnel: {
          configured: cloudflareInput.configured === true,
          hostname: stringValue(cloudflareInput.hostname, 253).trim(),
          tunnelName: stringValue(cloudflareInput.tunnelName, 80).trim(),
          accessConfigured: cloudflareInput.accessConfigured === true,
        },
      },
    };
  };

  // The credential check, the connector side effect and the settings commit run
  // under the same settings mutation guard that serializes password changes.
  // A concurrent rotation therefore either finishes before the guard is taken
  // (rejected as `OWNER_REAUTH_STALE` before any public connector starts) or
  // waits until the connector and the saved mode match the verified credential.
  const outcome = await ctx.store.withSettingsMutationGuard(async (guard) => {
    const current = await guard.read();
    if (OWNER_REAUTH_REMOTE_MODES.has(mode)) {
      if (!ownerProof) return { kind: 'owner-required' as const };
      if (
        current.passwordHash !== ownerProof.passwordHash
        || current.passwordSalt !== ownerProof.passwordSalt
      ) {
        return { kind: 'owner-stale' as const };
      }
    }

    const candidate = buildCandidate(current);
    const result = await applyRemoteAccessModeWithPort(mode, candidate, ctx.cliRunner, ctx.listenPort);
    if (!result.ok) {
      return {
        kind: 'apply-failed' as const,
        error: result.error || 'สลับโหมดการเข้าถึงระยะไกลไม่สำเร็จ',
        status: result.status,
      };
    }

    const saved = await guard.commit(
      { remoteAccess: result.updatedRemoteAccess },
      ownerProof,
      (next) => OWNER_REAUTH_REMOTE_MODES.has(next.remoteAccess.mode),
    );
    if (!saved.ok) return { kind: 'save-failed' as const, code: saved.code };
    return { kind: 'ok' as const, status: result.status };
  });

  const saveCode = outcome.kind === 'save-failed' ? outcome.code : null;
  if (outcome.kind === 'owner-stale' || saveCode === 'OWNER_REAUTH_STALE') {
    sendJson(ctx.res, 409, {
      error: 'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการสลับโหมด กรุณายืนยันใหม่',
      code: 'OWNER_REAUTH_STALE',
    });
    return;
  }
  if (outcome.kind === 'owner-required' || saveCode === 'OWNER_REAUTH_REQUIRED') {
    sendJson(ctx.res, 403, {
      error: 'ต้องยืนยันรหัสผ่านเจ้าของเครื่องสำหรับคำสั่งนี้',
      code: 'OWNER_REAUTH_REQUIRED',
    });
    return;
  }
  if (outcome.kind === 'apply-failed') {
    // Prerequisite failures (Tailscale logged out, Cloudflare not configured)
    // are actionable instructions for the owner, not server errors.
    sendJson(ctx.res, 400, { error: outcome.error, code: 'REMOTE_MODE_APPLY_FAILED', status: outcome.status });
    return;
  }
  sendJson(ctx.res, 200, { ok: true, status: outcome.status });
}

async function handleLogout(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  const wantsAllPasswordSessions = body?.allPasswordSessions === true;
  const allDevices = body?.allDevices === true;
  const bulk = wantsAllPasswordSessions || allDevices;
  // Bulk revocation is owner-only. A remote device pass may end its own
  // session, but it must never wipe every password session on the PC. Even a
  // direct-loopback cookie or loopback auto-login must prove ownership per
  // action, so a hijacked desktop session cannot clear every session/device.
  if (bulk && !ctx.loopbackDirect) {
    sendJson(ctx.res, 403, {
      error: 'การออกจากระบบทุกเซสชันทำได้เฉพาะบนเครื่องคอมหลัก (direct loopback) เท่านั้น',
      code: 'REMOTE_BULK_LOGOUT_FORBIDDEN',
    });
    return;
  }
  if (bulk) {
    // Verify once to produce the credential proof, then re-verify that proof
    // against the *current* hash/salt under the settings mutation guard. A
    // password rotation between the two steps must invalidate the proof before
    // any bulk revocation runs, otherwise a stale proof could wipe every
    // session with a password the owner has already retired.
    const proof = await verifyOwnerReauth(ctx, body);
    if (!proof) return;
    const outcome = await ctx.store.withSettingsMutationGuard(async (guard) => {
      const current = await guard.read();
      if (
        current.passwordHash !== proof.passwordHash
        || current.passwordSalt !== proof.passwordSalt
      ) {
        return { kind: 'stale' as const };
      }
      if (wantsAllPasswordSessions) {
        // The dedicated password-session action leaves paired devices signed in.
        await ctx.store.revokeAllSessions();
      } else {
        if (ctx.auth.deviceId) ctx.store.revokePairedDevice(ctx.auth.deviceId);
        else if (ctx.auth.token) await ctx.store.revokeSession(ctx.auth.token);
        await ctx.store.revokeAllSessions();
        // Only the main PC may revoke all paired-device passes.
        if (ctx.loopbackDirect) ctx.store.revokeAllPairedDevices();
      }
      return {
        kind: 'ok' as const,
        pcAutoLoginActive: current.auth.requirePasswordOnPc === false,
      };
    });
    if (outcome.kind === 'stale') {
      sendJson(ctx.res, 409, {
        error: 'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการยืนยัน กรุณาลองใหม่อีกครั้ง',
        code: 'OWNER_REAUTH_STALE',
      });
      return;
    }
    // Revoked credentials must stop receiving snapshot metadata immediately.
    if (wantsAllPasswordSessions) ctx.oabcLiveRead.closeSessionStreams();
    else {
      ctx.oabcLiveRead.closeSessionStreams();
      ctx.oabcLiveRead.closeDeviceStreams();
    }
    sendJson(
      ctx.res,
      200,
      outcome.pcAutoLoginActive ? { ok: true, pcAutoLoginActive: true } : { ok: true },
      { 'set-cookie': clearSessionCookie(ctx.https) },
    );
    return;
  }
  // Single-session self-logout stays password-free: a paired device or a
  // password session may always end itself.
  let pcAutoLoginActive = false;
  if (ctx.loopbackDirect) {
    const current = await ctx.store.getSettings().catch(() => null);
    pcAutoLoginActive = Boolean(current && current.auth.requirePasswordOnPc === false);
  }
  const responseBody = pcAutoLoginActive ? { ok: true, pcAutoLoginActive: true } : { ok: true };
  if (ctx.auth.deviceId) ctx.store.revokePairedDevice(ctx.auth.deviceId);
  else if (ctx.auth.token) await ctx.store.revokeSession(ctx.auth.token);
  if (ctx.auth.deviceId) ctx.oabcLiveRead.closeDeviceStreams(ctx.auth.deviceId);
  else if (ctx.auth.token) ctx.oabcLiveRead.closeSessionStreams(ctx.auth.token);
  sendJson(ctx.res, 200, responseBody, { 'set-cookie': clearSessionCookie(ctx.https) });
}

const CHANGE_PASSWORD_BAD_REQUEST = new Set([
  'PASSWORD_NOT_SET',
  'INVALID_CURRENT_PASSWORD',
  'INVALID_NEW_PASSWORD',
  'SETTINGS_INVALID_PATH',
]);

async function handleChangePassword(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  const currentPassword = stringValue(body?.currentPassword, PASSWORD_MAX_LEN + 1);
  const newPassword = stringValue(body?.newPassword, PASSWORD_MAX_LEN + 1);
  // W4 sends `revokePairedDevices`; the design/owner wording uses
  // `signOutAllDevices`. Both mean the same change-time checkbox.
  const revokeDevices = body?.signOutAllDevices === true
    || body?.revokePairedDevices === true
    || body?.allDevices === true;

  // Owner decision (28 Nov): signing out all paired devices is a PC-only action,
  // exactly like POST /api/devices/revoke-all. A phone or proxied caller may
  // still change the password, but only without this checkbox.
  if (revokeDevices && !ctx.loopbackDirect) {
    sendJson(ctx.res, 403, { error: 'คำสั่งนี้ทำได้เฉพาะบนเครื่องคอมหลัก (direct loopback) เท่านั้น', code: 'PC_ONLY_ACTION' });
    return;
  }

  // The store performs the all-or-nothing transaction and returns the exact
  // failure code (§3.4.1). W3 maps that code directly — it must never re-check
  // the password to guess why the operation failed (a concurrent successful
  // change could otherwise turn a device-store failure into "wrong password").
  const pre = ctx.rateLimiter.check(ctx.clientKey, ctx.isRemote, ctx.now());
  if (!pre.allowed) {
    sendRateLimited(ctx.res, pre.retryAfterSec, 'ลองรหัสผ่านผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    return;
  }
  const release = semaphoreFor(ctx.store).tryAcquire();
  if (!release) {
    sendRateLimited(ctx.res, 5, 'ระบบกำลังตรวจสอบรหัสผ่าน กรุณาลองใหม่ในอีกสักครู่');
    return;
  }
  let result;
  try {
    result = await ctx.store.changePassword(currentPassword, newPassword, {
      // เมื่อติ๊ก "ออกจากระบบทุกเครื่อง" ผู้เรียกก็ต้องถูกออกจากระบบด้วย — ไม่ส่ง
      // keepSessionToken เพื่อให้ store ล้างทุกเซสชันรหัสผ่าน (รวมของผู้เรียก)
      // และไม่สร้างเซสชันใหม่
      keepSessionToken: revokeDevices
        ? undefined
        : (ctx.auth.method === 'password' ? (ctx.auth.token ?? undefined) : undefined),
      revokeDevices,
    });
  } finally {
    release();
  }
  if (!result.ok && result.code === 'INVALID_CURRENT_PASSWORD') {
    const after = ctx.rateLimiter.recordFailure(ctx.clientKey, ctx.isRemote, ctx.now());
    if (after.delayMs > 0) await ctx.delay(after.delayMs);
    if (!after.allowed) {
      sendRateLimited(ctx.res, after.retryAfterSec, 'ลองรหัสผิดหลายครั้งเกินกำหนด กรุณารอแล้วลองใหม่');
      return;
    }
    sendJson(ctx.res, 400, { error: result.message, code: result.code });
    return;
  }
  if (!result.ok) {
    const status = CHANGE_PASSWORD_BAD_REQUEST.has(result.code) ? 400 : 500;
    sendJson(ctx.res, status, {
      error: result.message,
      code: result.code,
      ...(result.causeCode ? { causeCode: result.causeCode } : {}),
      ...(result.rollback ? { rollback: result.rollback } : {}),
    });
    return;
  }
  ctx.rateLimiter.recordSuccess(ctx.clientKey);
  // `signOutAllDevices` ออกจากระบบทุกเครื่อง รวมผู้เรียกด้วย: store ล้างอุปกรณ์
  // ที่จับคู่ทั้งหมดและ (เพราะไม่ส่ง keepSessionToken) ล้างทุกเซสชันรหัสผ่าน
  // แล้ว — ไม่สร้างเซสชันใหม่, ไม่คืน raw token ใน body, และล้าง cookie เพื่อให้
  // UI พาผู้ใช้กลับหน้า login
  if (revokeDevices) {
    // The call revoked every password session and paired device, including
    // the caller's: close every stream tied to those credentials now.
    ctx.oabcLiveRead.closeSessionStreams();
    ctx.oabcLiveRead.closeDeviceStreams();
    sendJson(ctx.res, 200, {
      ok: true,
      revokedDeviceCount: result.revokedDeviceCount,
      signedOut: true,
    }, { 'set-cookie': clearSessionCookie(ctx.https) });
    return;
  }
  // เปลี่ยนรหัสผ่านโดยไม่ติ๊ก: store คงเซสชันรหัสผ่านของผู้เรียกไว้ (cookie เดิม
  // ยังใช้ได้) และไม่คืน token ใน body — แต่เซสชันอื่นถูกเพิกถอนแล้ว จึงปิด SSE
  // ของเซสชันเหล่านั้น (คงเฉพาะ stream ของผู้เรียกถ้าเป็น password session).
  if (ctx.auth.method === 'password' && ctx.auth.token) {
    ctx.oabcLiveRead.closeSessionStreamsExcept(ctx.auth.token);
  } else {
    ctx.oabcLiveRead.closeSessionStreams();
  }
  sendJson(ctx.res, 200, { ok: true, revokedDeviceCount: result.revokedDeviceCount });
}

async function handleState(ctx: ApiRouteContext): Promise<void> {
  const settings = await ctx.store.getSettings();
  const [profiles, active] = await Promise.all([ctx.store.listProfiles(), ctx.store.activeProfile()]);
  let options: { optionsByProvider: Record<string, any>; departments: Record<string, any> } = {
    optionsByProvider: {},
    departments: {},
  };
  let optionsError = '';
  try {
    options = await ctx.store.options();
  } catch {
    optionsError = 'อ่านไฟล์รายการตัวเลือกไม่ได้ กรุณาตรวจสอบ path และรูปแบบไฟล์';
  }

  const departments = await departmentsState(ctx).catch(() => null);
  const storedDepartmentKeys = [
    ...profiles.flatMap((profile) => Object.keys(profile.departments || {})),
    ...Object.keys(active?.departments || {}),
  ];
  const projection = buildDepartmentsProjection(departments ?? {
    sync: {
      departments: [],
      warnings: [],
      warningCodes: [],
      usedCache: false,
      syncedAt: new Date().toISOString(),
    },
    config: emptyDepartmentsConfig(),
  }, storedDepartmentKeys);
  const publicDepartments = departments
    ? sanitizeDepartmentsState(departments)
    : {
        departments: [],
        warnings: [],
        warningCodes: [],
        usedCache: false,
        syncedAt: new Date().toISOString(),
        config: emptyDepartmentsConfig(),
      };
  const quotaRaw = await quotaSnapshot(ctx);
  // M1/N5: register every internal identifier a stored blocklist reason or
  // warning could embed before any reason text is projected. One helper so a
  // cold-start route cannot emit an unregistered identifier.
  await registerAllOutboundIdentifiers(ctx, {
    profiles,
    active,
    options,
    quota: quotaRaw,
  });
  const quota = sanitizeQuotaSnapshotForResponse(quotaRaw);
  const policyRuntime = await quotaPolicyRuntime(ctx).catch(() => null);
  const publicPolicy = policyRuntime ? sanitizeQuotaRuntime(policyRuntime) : null;
  const warnings = warningMessages(
    active as unknown as Profile | null,
    settings,
    options,
    departments?.sync.departments,
    requestLang(ctx),
  );
  const remoteAccess = await getRemoteAccessStatusWithPort(settings, ctx.cliRunner, ctx.listenPort);

  sendJson(ctx.res, 200, {
    settings: sanitizeSettings(settings, ctx.loopbackDirect),
    profiles: profiles.map((profile) => ({
      ...sanitizeProfileForResponse(profile, projection, ctx.loopbackDirect),
      revision: ctx.store.profileRevision(profile),
    })),
    active: active
      ? {
          ...sanitizeActiveProfile(active, ctx.loopbackDirect, projection),
          // L3: the editor opens state.active first; its profile revision must
          // travel with that body.
          revision: ctx.store.profileRevision(active),
        }
      : null,
    // M2: opaque revision of the active selection (stable string even when no
    // profile is active). Activate/Delete require it.
    activeRevision: await ctx.store.activeSelectionRevision(active?.id ?? null),
    options: sanitizeOptionsForResponse(options, projection),
    optionsError,
    departments: publicDepartments,
    warnings,
    quota,
    quotaPolicy: publicPolicy
      ? {
          exists: true,
          ...publicPolicy,
        }
      : null,
    coordinatorProviders: publicPolicy ? publicPolicy.liveCoordinators : [],
    remoteAccess,
    devices: ctx.store.listPairedDevices(ctx.auth.deviceId ?? undefined),
    canManageRemoteAccess: ctx.loopbackDirect,
    // ห้ามเปิดเผย path จริงของโฟลเดอร์ข้อมูล — ส่งเฉพาะข้อความแสดงผล (B3)
    ...(ctx.loopbackDirect ? { dataDir: '%USERPROFILE%\\.orca\\console-data' } : {}),
  });
}

async function handleProfileNew(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  const name = stringValue(body?.name, 120).trim() || 'โปรไฟล์ใหม่';
  let departments: Record<string, any> = {};
  try {
    departments = (await ctx.store.options()).departments;
  } catch {
    departments = {};
  }
  const state = await departmentsState(ctx).catch(() => null);
  const projection = buildDepartmentsProjection(state ?? {
    sync: {
      departments: [],
      warnings: [],
      warningCodes: [],
      usedCache: false,
      syncedAt: new Date().toISOString(),
    },
    config: emptyDepartmentsConfig(),
  });
  const profile = defaultProfile(name, departments);
  // M1/N5: a profile response carries blocklist reasons, so learn every
  // agent/pool identifier (not just the body's own values) before projecting.
  registerProfileRawIdentifiers(profile);
  await registerAllOutboundIdentifiers(ctx);
  const safeProfile = sanitizeProfileForResponse(profile, projection, ctx.loopbackDirect);
  // L-1: a remote client (the Legacy "no profiles left" path and the copy
  // prompt) uses this response as the editable name. Echo the client's own text
  // instead of the opaque projection so the next save does not persist it.
  if (!ctx.loopbackDirect) safeProfile.name = scrubProfileTextValue(profile.name);
  sendJson(ctx.res, 200, { profile: safeProfile });
}

/**
 * Item 283 G1: `expectedRevision` is mandatory on every profile mutation. An
 * absent field is a caller that did not prove which read it edited (400 with a
 * distinct code); a malformed value is rejected before any store lookup. The
 * response for a stale value is 409 under the store's profile queue.
 */
function readExpectedRevision(ctx: ApiRouteContext, body: Record<string, any> | null): string | null {
  const present = !!body && Object.prototype.hasOwnProperty.call(body, 'expectedRevision');
  const value = present ? body!.expectedRevision : undefined;
  if (!present) {
    sendJson(ctx.res, 400, {
      error: 'ต้องระบุ expectedRevision ของโปรไฟล์ที่อ่านมาก่อนบันทึก',
      code: 'EXPECTED_REVISION_REQUIRED',
    });
    return null;
  }
  if (typeof value !== 'string' || !value || value.length > 128) {
    sendJson(ctx.res, 400, {
      error: 'expectedRevision ไม่ถูกต้อง',
      code: 'INVALID_EXPECTED_REVISION',
    });
    return null;
  }
  return value;
}

function readExpectedActiveRevision(ctx: ApiRouteContext, body: Record<string, any> | null): string | null {
  const present = !!body && Object.prototype.hasOwnProperty.call(body, 'expectedActiveRevision');
  const value = present ? body!.expectedActiveRevision : undefined;
  if (!present) {
    sendJson(ctx.res, 400, {
      error: 'ต้องระบุ expectedActiveRevision ของโปรไฟล์ที่ใช้งานอยู่ก่อนเปลี่ยน',
      code: 'EXPECTED_ACTIVE_REVISION_REQUIRED',
    });
    return null;
  }
  if (typeof value !== 'string' || !value || value.length > 128) {
    sendJson(ctx.res, 400, {
      error: 'expectedActiveRevision ไม่ถูกต้อง',
      code: 'INVALID_EXPECTED_ACTIVE_REVISION',
    });
    return null;
  }
  return value;
}

function sendProfileRevisionConflict(ctx: ApiRouteContext, error: ProfileRevisionConflictError): void {
  sendJson(ctx.res, 409, {
    error: 'โปรไฟล์ถูกแก้ไขหลังจากอ่านรุ่นนี้แล้ว กรุณาโหลดข้อมูลล่าสุด',
    code: 'PROFILE_REVISION_CONFLICT',
    currentRevision: error.currentRevision,
    ...(error.currentActiveRevision !== undefined ? { currentActiveRevision: error.currentActiveRevision } : {}),
  });
}

/** The profile payload without the CAS envelope fields. */
function stripProfileRevisionFields(body: unknown): Profile {
  const record = asRecord(body) ?? {};
  const {
    expectedRevision: _expectedRevision,
    expectedActiveRevision: _expectedActiveRevision,
    revision: _revision,
    ...profile
  } = record;
  return profile as unknown as Profile;
}

/**
 * M3: reject a stale Save before the restore/name/catalog checks that can turn a
 * deleted or stale remote edit into a 400/503. The queued store check remains
 * authoritative; this only fixes the observable outcome for an already-stale
 * request and never writes.
 */
async function earlySaveRevisionConflict(
  ctx: ApiRouteContext,
  profile: Profile,
  expectedRevision: string,
): Promise<boolean> {
  const id = canonicalProfileId(profile?.id);
  if (!id) {
    if (expectedRevision === PROFILE_CREATE_REVISION) return false;
    sendJson(ctx.res, 400, {
      error: 'โปรไฟล์ใหม่ที่ไม่มี id ต้องส่ง expectedRevision เป็น "create"',
      code: 'INVALID_EXPECTED_REVISION',
    });
    return true;
  }
  const current = await ctx.store.profileRevisionFor(id);
  if (expectedRevision === PROFILE_CREATE_REVISION ? current === null : current === expectedRevision) {
    return false;
  }
  // L1: a mismatch can be an in-flight Save that has published its file but not
  // yet refreshed active or rolled back. Confirm against the queued store before
  // exposing that intermediate revision; a valid base waits for the rollback and
  // proceeds to the authoritative write path instead of a spurious 409.
  try {
    await ctx.store.confirmProfileWriteRevision(id, expectedRevision);
  } catch (error) {
    if (error instanceof ProfileRevisionConflictError) {
      sendProfileRevisionConflict(ctx, error);
      return true;
    }
    throw error;
  }
  return false;
}

async function handleProfileSave(ctx: ApiRouteContext): Promise<void> {
  const body = await readJsonBody(ctx.req, DATA_BODY_LIMIT);
  const expectedRevision = readExpectedRevision(ctx, asRecord(body));
  if (expectedRevision === null) return;
  const profileInput = stripProfileRevisionFields(body);
  if (await earlySaveRevisionConflict(ctx, profileInput, expectedRevision)) return;
  const remote = !ctx.loopbackDirect;
  const sendRemoteFailure = () => sendJson(ctx.res, 400, {
    error: GENERIC_PROFILE_SAVE_ERROR,
    code: 'PROFILE_SAVE_FAILED',
  });
  try {
    const state = await departmentsState(ctx).catch(() => null);
    // Include every stored profile department key so an orphaned key whose
    // opaque `dept_...` form arrives from the client maps back to the real key.
    const storedProfiles = await ctx.store.listProfiles();
    const storedDepartmentKeys = storedProfiles.flatMap((profile) => Object.keys(profile.departments || {}));
    const projection = buildDepartmentsProjection(state ?? {
      sync: {
        departments: [],
        warnings: [],
        warningCodes: [],
        usedCache: false,
        syncedAt: new Date().toISOString(),
      },
      config: emptyDepartmentsConfig(),
    }, storedDepartmentKeys);
    registerProfileRawIdentifiers(profileInput);
    // The UI edits opaque `dept_...` keys; map them back before the store sees
    // the profile so the saved file keeps the real Sunday/discovered keys.
    // M1/N5: the saved profile response carries blocklist reasons, so learn the
    // catalog/quota identifiers too before projecting it.
    await registerAllOutboundIdentifiers(ctx);
    const rawProfile = rawProfileDepartmentKeys(profileInput as Profile, projection);
    // M2: a rename-only Legacy save echoes the redaction marker for an effort the
    // response projection hid. Restore it from the stored profile before the
    // selectable-set check and the write, so the hidden value is never lost.
    const storedProfile = storedProfiles.find((entry) => entry.id === canonicalProfileId((rawProfile as Profile).id)) ?? null;
    restoreRedactedChoiceEfforts(rawProfile, storedProfile, storedProfile ? [] : storedProfiles);
    // R4: keep owner-entered block reasons when the Legacy editor echoes back the
    // projected text of an unchanged rule.
    restoreProfileBlockReasons(rawProfile, storedProfile);
    // S-F1/L-B: the internal bot binding is not echoed to a client, so a
    // rename-only save must keep the stored binding instead of dropping it. A
    // paired client cannot write it at all: drop whatever it sent first.
    if (remote) stripProfileDepartmentBindings(rawProfile);
    restoreProfileDepartmentBindings(rawProfile, storedProfile);
    // F2/L-1: a remote save echoes an opaque label (its own, another profile's or
    // a copy suffix). Keep the stored real name; a new/duplicate profile with no
    // real name to keep is refused instead of writing the projection.
    if (!restoreOpaqueProfileName(rawProfile as Profile, storedProfile)) {
      if (remote) {
        sendRemoteFailure();
        return;
      }
      sendJson(ctx.res, 400, {
        error: 'ชื่อโปรไฟล์นี้เป็นป้ายกำกับภายใน จึงบันทึกเป็นชื่อโปรไฟล์ไม่ได้',
        code: 'PROFILE_LABEL_NAME',
      });
      return;
    }
    // M2: never persist a value that is only a display projection. The real
    // options file is the only source of selectable providers/agents/models; an
    // unreadable catalog fails closed (503) instead of accepting unknown values.
    const loaded = await loadSelectableOptions(ctx, rawProfile, !remote);
    if (!loaded) {
      if (remote) {
        sendRemoteFailure();
        return;
      }
      return;
    }
    assertSelectableProfileChoices(rawProfile, loaded.options);
    // L-2: the PC owner keeps the specific store error. Every remote save
    // failure returns the same generic body, whatever the cause, so the outcome
    // never depends on whether a private name exists.
    const profile = remote
      ? await saveRemoteProfileWithUniqueName(ctx.store, rawProfile, expectedRevision)
      : await ctx.store.saveProfile(rawProfile, { expectedRevision });
    sendJson(ctx.res, 200, {
      profile: sanitizeProfileForResponse(profile, projection, ctx.loopbackDirect),
      revision: ctx.store.profileRevision(profile),
    });
  } catch (error) {
    if (error instanceof ProfileRevisionConflictError) {
      // The read base was stale (or a create marker hit an existing id). Nothing
      // was written; hand the client the current opaque revision so it can load
      // the latest profile instead of retrying blindly.
      sendProfileRevisionConflict(ctx, error);
      return;
    }
    if (error instanceof ProfileSaveNotStartedError) {
      // The Save aborted before its first forward write, so every original entry
      // still holds its exact bytes. Report that outcome distinctly instead of
      // the partial-rollback warning: the owner does not need to recover a
      // profile that was never changed. Fixed body, no path/name/stack.
      const cause = error.originalError as { code?: unknown } | null;
      const code = typeof cause?.code === 'string' && /^[A-Z0-9_]{1,24}$/.test(cause.code)
        ? cause.code
        : 'UNKNOWN';
      const rawId = typeof (body as { id?: unknown } | null)?.id === 'string'
        ? (body as { id: string }).id
        : 'unknown';
      console.error('profile_save_not_started', opaqueDisplayId(rawId, 'prof'), code);
      if (remote) {
        sendRemoteFailure();
        return;
      }
      sendJson(ctx.res, 400, {
        error: 'บันทึกโปรไฟล์ไม่สำเร็จ แต่โปรไฟล์เดิมและข้อมูล active ไม่ถูกเปลี่ยน',
        code: 'PROFILE_SAVE_NOT_STARTED',
      });
      return;
    }
    if (error instanceof ProfileRollbackError) {
      // Never serialize the error: native errors can carry absolute paths and
      // stack frames. A fixed event, the opaque profile id and a bounded code
      // are enough to correlate the failure.
      const cause = error.originalError as { code?: unknown } | null;
      const code = typeof cause?.code === 'string' && /^[A-Z0-9_]{1,24}$/.test(cause.code)
        ? cause.code
        : 'UNKNOWN';
      const rawId = typeof (body as { id?: unknown } | null)?.id === 'string'
        ? (body as { id: string }).id
        : 'unknown';
      console.error('profile_save_rollback_failed', opaqueDisplayId(rawId, 'prof'), code);
      if (remote) {
        sendRemoteFailure();
        return;
      }
      sendJson(ctx.res, 400, {
        error: 'บันทึกโปรไฟล์ไม่สำเร็จ และกู้คืนไฟล์เดิมไม่ครบ โปรไฟล์อาจถูกเปลี่ยนบางส่วน',
        code: 'PROFILE_ROLLBACK_FAILED',
      });
      return;
    }
    if (remote) {
      sendRemoteFailure();
      return;
    }
    throw error;
  }
}

/**
 * Save a remote profile whose requested name may already exist. The fallback
 * suffixes are fresh server-selected random values (never the caller's id), so
 * an ordinary conflict cannot reveal a private name and the caller cannot force
 * the terminal outcome. Every failure is translated by the caller to the same
 * generic response.
 */
async function saveRemoteProfileWithUniqueName(store: Store, profile: Profile, expectedRevision: string): Promise<Profile> {
  const baseName = typeof profile.name === 'string' ? profile.name.trim() : '';
  const name = baseName || 'โปรไฟล์';
  const candidates = [name];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    candidates.push(`${name} (${randomUUID().slice(0, 8)})`);
  }
  for (const candidate of candidates) {
    try {
      return await store.saveProfile(
        candidate === name ? profile : { ...profile, name: candidate },
        { expectedRevision },
      );
    } catch (error) {
      if (!(error instanceof Error) || error.message !== DUPLICATE_PROFILE_NAME_ERROR) throw error;
    }
  }
  throw new Error('remote profile name candidates exhausted');
}

async function handleProfileDelete(ctx: ApiRouteContext, params: string[]): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  const expectedRevision = readExpectedRevision(ctx, body);
  if (expectedRevision === null) return;
  const expectedActiveRevision = readExpectedActiveRevision(ctx, body);
  if (expectedActiveRevision === null) return;
  try {
    await ctx.store.deleteProfile(params[0] || '', { expectedRevision, expectedActiveRevision });
  } catch (error) {
    if (error instanceof ProfileRevisionConflictError) {
      sendProfileRevisionConflict(ctx, error);
      return;
    }
    if (error instanceof Error && error.message.startsWith('PROFILE_DELETE_READ_FAILED:')) {
      // U2: its own code, so the UI shows "refused, nothing removed" instead of
      // treating every Delete 5xx as an unknown result.
      sendJson(ctx.res, 500, {
        error: 'Delete failed before any files were removed because required data could not be read or confirmed.',
        code: 'PROFILE_DELETE_REFUSED',
      });
      return;
    }
    if (error instanceof Error && error.message.startsWith('PROFILE_DELETE_FAILED:')) {
      sendJson(ctx.res, 500, {
        error: 'Delete failed before any files were removed because the data could not be removed.',
        code: 'PROFILE_DELETE_REFUSED',
      });
      return;
    }
    if (error instanceof Error && error.message.startsWith('PROFILE_DELETE_PARTIAL:')) {
      // L3/U2: part of the profile is already gone; never report it as a plain
      // failure ("nothing removed") or as success.
      sendJson(ctx.res, 500, {
        error: 'Delete removed part of the profile and then failed; reload the profile list and retry.',
        code: 'PROFILE_DELETE_PARTIAL',
      });
      return;
    }
    throw error;
  }
  sendJson(ctx.res, 200, { ok: true });
}

async function handleActive(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  const expectedRevision = readExpectedRevision(ctx, body);
  if (expectedRevision === null) return;
  const expectedActiveRevision = readExpectedActiveRevision(ctx, body);
  if (expectedActiveRevision === null) return;
  const id = stringValue(body?.id, 64);
  // M-2: the read that decides which profile to activate, the catalog check and
  // the active-snapshot write all run inside the same per-root profile queue as
  // a save/import. A save that races an activation therefore cannot leave the
  // active snapshot pointing at an older file version.
  // Item 283 G1: a missing profile stays 404 (there is no revision to compare);
  // an existing profile with a stale profile/active revision is 409.
  let result: { found: boolean; activated: boolean; activeRevision?: string };
  try {
    result = await ctx.store.activateProfile(id, async (profile) => {
      // M2: an active snapshot is also persisted (active-profile.json), so a
      // legacy profile that only carries display projections must not be activated,
      // and an unreadable catalog fails closed instead of accepting unknown values.
      const loaded = await loadSelectableOptions(ctx, profile);
      if (!loaded) return false;
      assertSelectableProfileChoices(profile, loaded.options);
      return true;
    }, { expectedRevision, expectedActiveRevision });
  } catch (error) {
    if (error instanceof ProfileRevisionConflictError) {
      sendProfileRevisionConflict(ctx, error);
      return;
    }
    throw error;
  }
  if (!result.found) {
    sendJson(ctx.res, 404, { error: 'ไม่พบโปรไฟล์', code: 'PROFILE_NOT_FOUND' });
    return;
  }
  if (!result.activated) return;
  // M3: return the token the queued activation committed, never a reread after
  // the queue is released (another writer can select a different profile then).
  if (typeof result.activeRevision !== 'string') throw new Error('ACTIVE_REVISION_UNAVAILABLE');
  sendJson(ctx.res, 200, { ok: true, activeRevision: result.activeRevision });
}

async function handleWarnings(ctx: ApiRouteContext): Promise<void> {
  const body = await readJsonBody(ctx.req, DATA_BODY_LIMIT);
  // A warning body is client-supplied and may embed a raw bot/department
  // identifier in a provider, model or reason string; register it before the
  // outbound scrubber sees the interpolated message.
  registerProfileRawIdentifiers(body);
  const settings = await ctx.store.getSettings();
  let options: unknown = null;
  try {
    options = await ctx.store.options();
  } catch {
    sendJson(ctx.res, 200, {
      warnings: [requestLang(ctx) === 'en'
        ? WARNING_MESSAGES_EN['options-unreadable']
        : 'อ่านไฟล์รายการตัวเลือกไม่ได้ จึงตรวจคำเตือนไม่ได้'],
    });
    return;
  }
  // Register agent slugs and quota pool/group ids from the same sources as
  // `/api/state`, so a warning that interpolates `settings.globalBlocked[].reason`
  // cannot relay them. One helper covers every emitter (N5).
  await registerAllOutboundIdentifiers(ctx, { options });
  sendJson(ctx.res, 200, {
    warnings: warningMessages(body as Profile, settings, options, null, requestLang(ctx)),
  });
}

async function handleSettings(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  if (!body) {
    sendJson(ctx.res, 400, { error: 'การตั้งค่าไม่ถูกต้อง', code: 'INVALID_SETTINGS' });
    return;
  }
  if (!ctx.loopbackDirect
    && (body.auth !== undefined || body.remoteAccess !== undefined || body.server !== undefined || body.desktop !== undefined)) {
    sendJson(ctx.res, 403, { error: PC_ONLY_SETTINGS_ERROR, code: 'PC_ONLY_SETTINGS' });
    return;
  }
  if (ctx.loopbackDirect && body.auth !== undefined) {
    const current = await ctx.store.getSettings();
    const authInput = asRecord(body.auth);
    if (!authInput || (authInput.requirePasswordOnPc !== undefined && authInput.requirePasswordOnPc !== current.auth.requirePasswordOnPc)) {
      sendJson(ctx.res, 400, {
        error: 'กรุณาเปลี่ยนนโยบายรหัสผ่านบนเครื่องคอมหลักผ่าน POST /api/auth/pc-policy',
        code: 'PASSWORD_POLICY_PC_ONLY',
      });
      return;
    }
  }
  const patch: Partial<Settings> = {};
  const currentSettings = await ctx.store.getSettings();
  let coordinatorProviderPresent = false;
  let coordinatorProviderChange = false;
  if (typeof body.coordinatorProvider === 'string' && body.coordinatorProvider) {
    // R1/S1: the settings panel echoes the value it rendered. That may be the
    // opaque projection of the stored provider (keep it) or of another provider
    // in the catalog (map it back to the real key). A projected value is never
    // persisted; an unmatched/ambiguous projection is rejected before any write.
    const resolvedProvider = await resolveProjectedCoordinatorProvider(
      ctx,
      body.coordinatorProvider,
      currentSettings.coordinatorProvider,
    );
    if (resolvedProvider === null) {
      sendJson(ctx.res, 400, { error: 'การตั้งค่าไม่ถูกต้อง', code: 'INVALID_SETTINGS' });
      return;
    }
    body.coordinatorProvider = resolvedProvider;
    coordinatorProviderPresent = true;
    coordinatorProviderChange = body.coordinatorProvider !== currentSettings.coordinatorProvider;
    patch.coordinatorProvider = body.coordinatorProvider;
  }
  let sourcesPresent = false;
  let sourcesChange = false;
  if (!ctx.loopbackDirect) {
    if (SOURCE_PATH_FIELDS.some((field) => Object.hasOwn(body, field))) {
      // The quota/threshold source paths are quota-selection inputs; a remote
      // writer must never change them silently, even with a malformed type.
      sendJson(ctx.res, 403, { error: PC_ONLY_SETTINGS_ERROR, code: 'PC_ONLY_SETTINGS' });
      return;
    }
  } else {
    for (const field of SOURCE_PATH_FIELDS) {
      if (!Object.hasOwn(body, field)) continue;
      // Reject an explicit malformed source-path type instead of silently
      // keeping the previous valid value (the store re-checks this at commit).
      if (typeof body[field] !== 'string') {
        sendJson(ctx.res, 400, { error: 'การตั้งค่าไม่ถูกต้อง', code: 'INVALID_SETTINGS' });
        return;
      }
      sourcesPresent = true;
      // `sourcesChange` only decides whether to verify the proof up front.
      // Whether proof is actually required is re-decided under the settings
      // lock against the locked current settings (see below), so a stale
      // pre-lock read cannot skip the proof-checked write path.
      if (body[field] !== currentSettings[field]) sourcesChange = true;
      patch[field] = body[field];
    }
  }
  if (coordinatorProviderChange && !ctx.loopbackDirect) {
    // `coordinatorProvider` drives reserve-policy selection. Changing it is a
    // quota-affecting action, so it is PC-only like `POST /api/quota-policy`.
    sendJson(ctx.res, 403, { error: PC_ONLY_SETTINGS_ERROR, code: 'PC_ONLY_SETTINGS' });
    return;
  }
  const desktop = asRecord(body.desktop);
  if (desktop) {
    patch.desktop = {
      autoStart: desktop.autoStart === true,
      minimizeToTray: desktop.minimizeToTray === true,
      autoCheckUpdates: desktop.autoCheckUpdates === true,
    };
  }
  if (Array.isArray(body.globalBlocked)) {
    // R4: the Legacy editor echoes projected rules back. Learn the identifiers
    // first, then keep a stored reason whose projection is exactly what arrived
    // instead of persisting the projected text.
    await registerAllOutboundIdentifiers(ctx);
    restoreProjectedBlockReasons(body.globalBlocked, currentSettings.globalBlocked);
    patch.globalBlocked = body.globalBlocked as BlockedRule[];
  }
  const server = asRecord(body.server);
  if (server && Number.isInteger(server.port) && server.port >= 1 && server.port <= 65535) {
    patch.server = { port: server.port as number, bindHost: DEFAULT_BIND_HOST };
  }
  let ownerProof: OwnerCredentialProof | null = null;
  let remoteProofRequired = false;
  let hasRemoteAccessPatch = false;
  let serveUrlFieldPresent = false;
  if (body.remoteAccess !== undefined && ctx.loopbackDirect) {
    hasRemoteAccessPatch = true;
    const requestedRemote = asRecord(body.remoteAccess);
    const requestedMode = requestedRemote ? requestedRemote.mode : undefined;
    if (requestedMode !== undefined) {
      if (typeof requestedMode !== 'string' || !REMOTE_MODES.includes(requestedMode as RemoteAccessMode)) {
        sendJson(ctx.res, 400, { error: 'โหมดการเข้าถึงระยะไกลไม่ถูกต้อง', code: 'INVALID_REMOTE_MODE' });
        return;
      }
      // A generic settings write must never carry a public mode without fresh
      // owner proof. This check is unconditional on purpose: comparing with a
      // separately read current mode was a check-then-write race, because a
      // concurrent `off` switch could land between that read and the later
      // saveSettings call, letting this request reopen the door unproven.
      if (OWNER_REAUTH_REMOTE_MODES.has(requestedMode as RemoteAccessMode)) {
        remoteProofRequired = true;
      }
    }
    const requestedServe = requestedRemote ? asRecord(requestedRemote.tailscaleServe) : null;
    serveUrlFieldPresent = Boolean(
      requestedServe && Object.prototype.hasOwnProperty.call(requestedServe, 'url'),
    );
    const needsCurrent = requestedMode === undefined || serveUrlFieldPresent;
    if (needsCurrent) {
      const current = await ctx.store.getSettings();
      // L1: modifying the Tailscale Serve URL is a trust change even when the
      // remote mode is (and stays) `off`, because the address is what the host
      // allowlist will trust once Serve is used again. Non-string/migrated
      // values are normalized to '' exactly like `migrateSettings`, never
      // silently skipped. The final decision is re-evaluated under the store
      // lock below against the locked current settings.
      if (serveUrlFieldPresent && requestedServe) {
        const requestedUrl = normalizeServeUrlValue(requestedServe.url);
        const currentUrl = normalizeServeUrlValue(current.remoteAccess.tailscaleServe.url);
        if (requestedUrl !== currentUrl) {
          remoteProofRequired = true;
        }
      }
      // Updating connector trust/exposure settings (Cloudflare tunnel flags,
      // tailnet URLs, ...) while a public door is already active is itself a
      // trust change, even when no `mode` field is supplied. The write lock
      // re-checks the resulting mode in `saveSettingsWithOwnerProof`, so a
      // concurrent public switch cannot bypass this decision.
      if (requestedMode === undefined && OWNER_REAUTH_REMOTE_MODES.has(current.remoteAccess.mode)) {
        remoteProofRequired = true;
      }
    }
    if (remoteProofRequired) {
      ownerProof = await verifyOwnerReauth(ctx, body);
      if (!ownerProof) return;
    }
    patch.remoteAccess = body.remoteAccess as Settings['remoteAccess'];
  }

  if ((coordinatorProviderChange || sourcesChange) && !ownerProof) {
    // Model/quota selection changes need fresh owner proof, re-checked against
    // the locked settings below.
    ownerProof = await verifyOwnerReauth(ctx, body);
    if (!ownerProof) return;
  }

  // Any present sensitive field must go through the proof-checked save, even
  // when the pre-lock read says it is unchanged. `proofRequired` runs inside
  // the settings mutation lock against the locked current settings, so a
  // concurrent authorized write that changed `sources.*` or
  // `coordinatorProvider` between the pre-lock read and this commit cannot be
  // overwritten without owner proof (fail-closed with `OWNER_REAUTH_REQUIRED`).
  const needsProofSave = hasRemoteAccessPatch || coordinatorProviderPresent || sourcesPresent;
  const saved = needsProofSave
    ? await ctx.store.saveSettingsWithOwnerProof(
      patch,
      ownerProof,
      (next, current) => OWNER_REAUTH_REMOTE_MODES.has(next.remoteAccess.mode)
        || normalizeServeUrlValue(next.remoteAccess.tailscaleServe.url)
          !== normalizeServeUrlValue(current.remoteAccess.tailscaleServe.url)
        || next.coordinatorProvider !== current.coordinatorProvider
        || SOURCE_PATH_FIELDS.some((field) => next[field] !== current[field]),
    )
    : { ok: true as const, settings: await ctx.store.saveSettings(patch) };
  if (!saved.ok) {
    sendJson(ctx.res, saved.code === 'OWNER_REAUTH_STALE' ? 409 : 403, {
      error: saved.code === 'OWNER_REAUTH_STALE'
        ? 'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการบันทึกการตั้งค่า กรุณายืนยันใหม่'
        : 'ต้องยืนยันรหัสผ่านเจ้าของเครื่องสำหรับการเปลี่ยนแปลงนี้',
      code: saved.code,
    });
    return;
  }
  // M1/N5: settings can echo the owner's blocklist reason; learn agent/pool
  // identifiers from the same sources as `/api/state` before projection.
  await registerAllOutboundIdentifiers(ctx);
  sendJson(ctx.res, 200, { ok: true, settings: sanitizeSettings(saved.settings, ctx.loopbackDirect) });
}

async function handleDepartments(ctx: ApiRouteContext): Promise<void> {
  const state = await departmentsState(ctx, true);
  sendJson(ctx.res, 200, sanitizeDepartmentsState(state));
}

async function handleDepartmentsConfig(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  const raw = body?.config !== undefined ? body.config : body;
  const incoming = normalizeDepartmentsConfig(raw);
  // The UI edits the projected shape: opaque department keys and bot display
  // values. Resolve them back to the raw identifiers the sync adapter matches
  // against, otherwise hide/rename/rebind would silently miss every discovered
  // department.
  const current = await departmentsState(ctx, true);
  const projection = buildDepartmentsProjection(current);
  const hidden = Array.from(new Set(incoming.hidden.map((key) => projection.rawKey(key))));
  const overrides: DepartmentsConfig['overrides'] = {};
  for (const [key, value] of Object.entries(incoming.overrides)) {
    overrides[projection.rawKey(key)] = value;
  }
  const custom: DepartmentsConfig['custom'] = incoming.custom.map((entry) => {
    const bot = entry.bot ? projection.rawBot(entry.bot) : '';
    return {
      key: projection.rawKey(entry.key),
      label: entry.label,
      ...(bot ? { bot } : {}),
    };
  });
  // The bot cache is a raw server-side artifact with no UI editor. A projected
  // cache round-tripped from a GET must never overwrite the real IDs/bindings.
  const config: DepartmentsConfig = {
    version: 1,
    hidden,
    overrides,
    custom,
    discoveredBotsCache: current.config.discoveredBotsCache
      ?? (isProjectedBotCache(incoming.discoveredBotsCache) ? null : incoming.discoveredBotsCache),
  };
  const configPath = path.join(ctx.store.root, DEPARTMENTS_CONFIG_FILE);
  await saveDepartmentsConfig(configPath, config);
  const state = await departmentsState(ctx, true);
  sendJson(ctx.res, 200, { ok: true, ...sanitizeDepartmentsState(state) });
}

async function handleQuota(ctx: ApiRouteContext): Promise<void> {
  sendJson(ctx.res, 200, sanitizeQuotaSnapshotForResponse(await quotaSnapshot(ctx)));
}

async function handleQuotaPolicyGet(ctx: ApiRouteContext): Promise<void> {
  const runtime = await quotaPolicyRuntime(ctx);
  sendJson(ctx.res, 200, {
    exists: true,
    ...sanitizeQuotaRuntime(runtime),
  }, { 'cache-control': 'no-store' });
}

const QUOTA_POLICY_OPERATIONS = new Set(['edit', 'import', 'revert', 'default', 'migration']);
const RELATION_STATE_UNAVAILABLE_CODE = 'RELATION_STATE_UNAVAILABLE';

/**
 * Owner-PC quota-policy writer. The route is loopback-only, gated by the
 * `quotaPolicyWrite` OABC flag, requires the current owner password (re-auth)
 * and re-checks that proof before the revision-CAS write so a password rotation
 * invalidates a stale proof. It also requires the caller-confirmed relation /
 * `bot.json.agent` revision to match under the same guard before commit, so a
 * stale Orca relation state can never be written silently. All file
 * containment/quarantine rules live in `Store.writeQuotaPolicy`.
 */
async function handleQuotaPolicySave(ctx: ApiRouteContext): Promise<void> {
  if (!ctx.loopbackDirect) {
    sendJson(ctx.res, 403, { error: 'แก้ไขนโยบายโควตาได้เฉพาะบนเครื่องคอมหลักเท่านั้น', code: 'QUOTA_POLICY_PC_ONLY' });
    return;
  }
  if (!getOabcFeatureFlags().isEnabled('quotaPolicyWrite')) {
    sendJson(ctx.res, 403, {
      error: 'การเขียนนโยบายโควตาถูกปิดไว้ (quotaPolicyWrite flag OFF)',
      code: 'FEATURE_DISABLED',
    });
    return;
  }
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  if (!body) {
    sendJson(ctx.res, 400, { error: 'ข้อมูลนโยบายโควตาไม่ถูกต้อง', code: 'INVALID_QUOTA_POLICY' });
    return;
  }
  // Strict envelope: an unknown key is a caller error, not something to
  // silently ignore (a typo such as `expectedRevisions` must never write).
  for (const key of Object.keys(body)) {
    if (!QUOTA_POLICY_ENVELOPE_KEYS.has(key) && key !== 'expectedRelationRevision') {
      sendJson(ctx.res, 400, { error: 'unknown envelope field', code: 'UNKNOWN_FIELD', field: key });
      return;
    }
  }
  if (body.overwriteCorrupt !== undefined && typeof body.overwriteCorrupt !== 'boolean') {
    sendJson(ctx.res, 400, { error: 'overwriteCorrupt must be a boolean', code: 'INVALID_INPUT', field: 'overwriteCorrupt' });
    return;
  }
  if (body.operation !== undefined && typeof body.operation !== 'string') {
    sendJson(ctx.res, 400, { error: 'invalid operation', code: 'INVALID_INPUT', field: 'operation' });
    return;
  }
  const proof = await verifyOwnerReauth(ctx, body);
  if (!proof) return;
  const operation = typeof body.operation === 'string' && body.operation ? body.operation : 'edit';
  if (!QUOTA_POLICY_OPERATIONS.has(operation)) {
    sendJson(ctx.res, 400, { error: 'operation ไม่ถูกต้อง', code: 'INVALID_INPUT', field: 'operation' });
    return;
  }
  const expectedRevision = body.expectedRevision;
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) {
    sendJson(ctx.res, 400, { error: 'expectedRevision ต้องเป็นจำนวนเต็มตั้งแต่ 0', code: 'INVALID_INPUT', field: 'expectedRevision' });
    return;
  }
  const expectedRelationRevision = body.expectedRelationRevision;
  if (typeof expectedRelationRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRelationRevision)) {
    sendJson(ctx.res, 400, {
      error: 'expectedRelationRevision must be the 64-character hex revision returned by GET /api/quota-policy',
      code: 'INVALID_INPUT',
      field: 'expectedRelationRevision',
    });
    return;
  }
  // Hold the same settings mutation guard used by change-password/setup across
  // discovery and the quota write. A rotation that lands after the initial
  // proof check therefore either finishes before the guard is acquired (and is
  // detected here as stale) or waits until the quota write is committed.
  const outcome = await ctx.store.withSettingsMutationGuard(async (guard) => {
    const locked = await guard.read();
    if (locked.passwordHash !== proof.passwordHash || locked.passwordSalt !== proof.passwordSalt) {
      return {
        status: 409,
        body: {
          error: 'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการบันทึก กรุณายืนยันใหม่',
          code: 'OWNER_REAUTH_STALE',
        },
      };
    }
    let runtime: QuotaPolicyRuntime;
    try {
      runtime = await quotaPolicyRuntime(ctx, undefined, locked, { requireRelationInputs: true });
    } catch (error) {
      if (error instanceof QuotaRelationStateUnavailableError) {
        return {
          status: 503,
          body: {
            error: 'Orca relation or bot agent state could not be read; quota policy was not written',
            code: RELATION_STATE_UNAVAILABLE_CODE,
          },
        };
      }
      throw error;
    }
    if (runtime.relationRevision !== expectedRelationRevision) {
      return {
        status: 409,
        body: {
          error: 'สถานะความสัมพันธ์ Orca หรือ agent ของบอทเปลี่ยนไประหว่างการบันทึก กรุณาอ่านและยืนยันใหม่',
          code: 'REVISION_CONFLICT',
          currentRelationRevision: runtime.relationRevision,
          currentRevision: runtime.revision,
        },
      };
    }
    // The GET response exposes only opaque bot IDs; map them back so a save
    // that leaves the custom selection untouched writes the real IDs again.
    const reverseBotIds = quotaBotIdReverseMap(
      Object.keys(runtime.botProviders),
      runtime.policy.reserveFor.bots,
    );
    const policyForWrite = restoreQuotaPolicyBots(body.policy, reverseBotIds);
    const mainProvider = providerKeyForAgent(locked.coordinatorProvider);
    const departmentHeadProviders = uniqueProviders(runtime.liveCoordinators.map((bot) => bot.provider));
    const result = await ctx.store.writeQuotaPolicy({
      ownerPc: true,
      operation: operation as 'edit' | 'import' | 'revert' | 'default' | 'migration',
      expectedRevision: expectedRevision as number,
      policy: policyForWrite,
      sources: {
        mainCoordinatorProvider: mainProvider,
        departmentHeadProviders,
        customBotProviders: customBotProvidersFor(runtime.policy, runtime.botProviders),
      },
      botProviders: runtime.botProviders,
      overwriteCorrupt: body.overwriteCorrupt === true,
    });
    if (!result.ok) {
      const status = result.code === 'REVISION_CONFLICT' || result.code === 'CORRUPT_STORE' ? 409
        : result.code === 'WRITE_FAILED' || result.code === 'QUOTA_POLICY_LOCK_UNAVAILABLE' ? 500
          : 400;
      return {
        status,
        body: {
          error: result.message,
          code: result.code,
          ...(quotaPolicyErrorField(result.reason) ? { field: quotaPolicyErrorField(result.reason) } : {}),
          ...(result.currentRevision !== undefined ? { currentRevision: result.currentRevision } : {}),
        },
      };
    }
    const reserveProviders = resolveReserveProviders(result.policy, {
      mainCoordinatorProvider: mainProvider,
      departmentHeadProviders,
      customBotProviders: customBotProvidersFor(result.policy, runtime.botProviders),
    });
    return {
      status: 200,
      body: {
        ok: true,
        revision: result.revision,
        relationRevision: runtime.relationRevision,
        updatedAt: result.updatedAt,
        policy: sanitizeQuotaPolicyForResponse(result.policy),
        derived: sanitizeQuotaDerived(result.derived),
        reserveProviders: reserveProviders.map((provider) => publicProviderKey(provider)),
      },
    };
  });
  sendJson(ctx.res, outcome.status, outcome.body);
}

/**
 * M1: one projection for every free-text reason Auto-pick emits. The reason
 * strings are already server-authored, but they interpolate the owner's stored
 * blocklist text (which may embed an agent slug or quota pool id), so they run
 * through the same identifier registry as `/api/state`. The echoed choice rows
 * are not rebuilt here: they are the caller's own input.
 */
function projectAutopickResult<T extends {
  reasons?: string[];
  ineligibleItems?: Array<{ choice: unknown; status: string; reason: string }>;
  warnings?: Array<{ choice: unknown; code: string; message: string }>;
  reserveProviders?: string[];
}>(result: T): T {
  return {
    ...result,
    // T1: the preview resolves the coordinator to its real catalog key, so the
    // reserve set it reports can hold a raw non-vocabulary key. Project it
    // through the same public vocabulary `/api/state` uses; the real key stays
    // server-side only.
    ...(Array.isArray(result.reserveProviders)
      ? { reserveProviders: result.reserveProviders.map((provider) => publicCoordinatorProvider(provider)) }
      : {}),
    ...(Array.isArray(result.reasons) ? { reasons: result.reasons.map((reason) => scrubTextValue(reason)) } : {}),
    ...(Array.isArray(result.ineligibleItems)
      ? { ineligibleItems: result.ineligibleItems.map((item) => ({ ...item, reason: scrubTextValue(item.reason) })) }
      : {}),
    ...(Array.isArray(result.warnings)
      ? { warnings: result.warnings.map((warning) => ({ ...warning, message: scrubTextValue(warning.message) })) }
      : {}),
  };
}

async function handleAutopickPreview(ctx: ApiRouteContext): Promise<void> {
  const body = asRecord(await readJsonBody(ctx.req, DATA_BODY_LIMIT));
  if (!body) {
    sendJson(ctx.res, 400, { error: 'invalid auto-pick payload', code: 'INVALID_INPUT' });
    return;
  }
  if (body.choices !== undefined && !Array.isArray(body.choices)) {
    sendJson(ctx.res, 400, { error: 'choices must be an array', code: 'INVALID_INPUT' });
    return;
  }
  const rawChoices = Array.isArray(body.choices) ? body.choices : [];
  const choices: Choice[] = [];
  for (const entry of rawChoices) {
    const choice = asRecord(entry);
    if (!choice
      || typeof choice.provider !== 'string'
      || typeof choice.agent !== 'string'
      || typeof choice.model !== 'string'
      || typeof choice.effort !== 'string') {
      sendJson(ctx.res, 400, { error: 'invalid choice', code: 'INVALID_INPUT' });
      return;
    }
    choices.push({ provider: choice.provider, agent: choice.agent, model: choice.model, effort: choice.effort });
  }
  const settings = await ctx.store.getSettings();
  // The owner's central blocklist always applies. A caller may add preview-only
  // rules but must never replace (and thereby weaken) the central list.
  const blockedRules: BlockedRule[] = [...settings.globalBlocked];
  if (body.blockedRules !== undefined) {
    if (!Array.isArray(body.blockedRules)) {
      sendJson(ctx.res, 400, { error: 'blockedRules must be an array', code: 'INVALID_INPUT' });
      return;
    }
    for (const entry of body.blockedRules) {
      const rule = asRecord(entry);
      if (!rule
        || typeof rule.provider !== 'string'
        || typeof rule.model !== 'string'
        || typeof rule.effort !== 'string'
        || (rule.id !== undefined && typeof rule.id !== 'string')
        || (rule.reason !== undefined && typeof rule.reason !== 'string')) {
        sendJson(ctx.res, 400, { error: 'invalid blocked rule', code: 'INVALID_INPUT' });
        return;
      }
      blockedRules.push({
        id: typeof rule.id === 'string' ? rule.id : '',
        provider: rule.provider,
        model: rule.model,
        effort: rule.effort,
        ...(typeof rule.reason === 'string' ? { reason: rule.reason } : {}),
      });
    }
  }
  const quota = await quotaSnapshot(ctx);
  // M1/N5: the preview can surface the owner's stored blocklist reason. Learn
  // every agent/pool identifier `/api/state` learns before the result is emitted.
  await registerAllOutboundIdentifiers(ctx, { quota });
  // S2: the Legacy UI sends the projected coordinator it rendered. Resolve it
  // back (stored echo or a catalog provider) so the preview runs the
  // reserve/coordinator gates against the real provider. A preview never writes,
  // so an unmatched projection just falls back to the stored value.
  const requestedCoordinator = stringValue(body.coordinatorProvider, 60);
  const coordinatorProvider = requestedCoordinator
    ? ((await resolveProjectedCoordinatorProvider(ctx, requestedCoordinator, settings.coordinatorProvider))
      ?? settings.coordinatorProvider)
    : settings.coordinatorProvider;
  let policyRuntime: QuotaPolicyRuntime;
  try {
    policyRuntime = await quotaPolicyRuntime(ctx, coordinatorProvider);
  } catch (error) {
    // Never fall back to DEFAULT_QUOTA_POLICY: an unreadable runtime cannot
    // prove the stop/reserve gates, so Auto-pick refuses to order anything.
    sendJson(ctx.res, 503, {
      error: 'quota policy is unavailable — auto-pick preview is unavailable',
      code: 'QUOTA_POLICY_UNAVAILABLE',
      corrupt: true,
    });
    return;
  }
  const role: QuotaRole = body.role === 'coordinator' ? 'coordinator' : 'worker';
  const result = reorderByQuota(choices, quota, {
    coordinatorProvider,
    blockedRules,
    policy: policyRuntime.policy,
    reserveProviders: policyRuntime.reserveProviders,
    coordinatorProviders: policyRuntime.coordinatorProviders,
    role,
    dispatchBlocked: policyRuntime.derived.dispatchBlocked,
    policyCorrupt: policyRuntime.corrupt,
    policyError: policyRuntime.error,
    lang: requestLang(ctx),
  });
  const projectedResult = projectAutopickResult(result);
  sendJson(ctx.res, 200, {
    ...projectedResult,
    // `thresholdsUsed` is part of the external-data projection too: drop the
    // raw `antigravityPools` map just like `/api/quota`.
    thresholdsUsed: sanitizeQuotaThresholdsForResponse(result.thresholdsUsed),
    corrupt: policyRuntime.corrupt,
    ...(policyRuntime.corrupt && policyRuntime.error ? { policyError: policyRuntime.error } : {}),
  });
}

async function handleBackupExport(ctx: ApiRouteContext): Promise<void> {
  const backup = await ctx.store.exportBackup();
  const state = await departmentsState(ctx).catch(() => null);
  const backupProfileKeys = [
    ...backup.profiles.flatMap((profile: Profile) => Object.keys(profile.departments || {})),
    ...Object.keys((backup.activeProfile as ActiveProfile | null)?.departments || {}),
    ...Object.keys(normalizeDepartmentsConfig(backup.departmentsConfig).overrides || {}),
    ...normalizeDepartmentsConfig(backup.departmentsConfig).hidden,
    ...normalizeDepartmentsConfig(backup.departmentsConfig).custom.map((entry) => entry.key),
  ];
  const projection = buildDepartmentsProjection(state ?? {
    sync: {
      departments: [],
      warnings: [],
      warningCodes: [],
      usedCache: false,
      syncedAt: new Date().toISOString(),
    },
    config: emptyDepartmentsConfig(),
  }, backupProfileKeys);
  // Register the identifiers carried by the exported profiles and the live
  // catalog/quota data so the settings free text (coordinator provider,
  // blocklist reasons) is redacted through the same registry as `/api/state`.
  await registerAllOutboundIdentifiers(ctx, {
    profiles: backup.profiles,
    active: backup.activeProfile as ActiveProfile | null,
  });
  // L-5: the exported file is portable and may leave the PC, so profile names
  // are opaque for every request, the PC owner included. The owner's own
  // /api/state keeps the real editable names. Source paths and the active
  // profile's `sources` stay visible only to the direct PC request.
  // L-C: the portable artifact must not carry a raw profile UUID either. Both
  // the saved profiles and the active profile use the same deterministic
  // `prof_<sha8>` projection as every other read route, on PC and remote.
  // B1 fix 2: allocate the export department keys once from the raw identities
  // before building any export map, so the live projection cannot collapse two
  // stored departments before the backup is serialized. Export-only wrapper:
  // /api/state and the Legacy save path keep using `projection` above.
  const exportProjection = buildExportDepartmentsProjection(
    projection,
    collectBackupRawDepartmentKeys(
      backup.profiles,
      backup.activeProfile as ActiveProfile | null,
      backup.departmentsConfig,
    ),
  );
  // L2: only the portable artifact opts in to the hex-aware profile-UUID rule
  // and its `prof_<sha8>` marker. Live state routes keep the foundation's
  // unrestricted substring sanitizer via `scrubTextValue`.
  const uuidProjection = buildBackupUuidProjection(
    backup.profiles,
    backup.activeProfile as { id?: unknown } | null,
  );
  const scrubBackupReason = buildBackupReasonScrubber(uuidProjection);
  const backupProfileForExport = (profile: Profile): Profile => {
    const safe = sanitizeProfileForResponse(profile, exportProjection, false, scrubBackupReason);
    safe.id = opaqueDisplayId(profile.id, 'prof');
    return safe;
  };
  const activeProfile = sanitizeActiveProfile(
    backup.activeProfile as ActiveProfile | null,
    ctx.loopbackDirect,
    exportProjection,
    scrubBackupReason,
  );
  if (activeProfile && backup.activeProfile) {
    activeProfile.name = profileNameForResponse(backup.activeProfile, false);
    activeProfile.id = opaqueDisplayId(backup.activeProfile.id, 'prof');
  }
  const artifact = {
    ...backup,
    settings: sanitizeSettings(backup.settings, ctx.loopbackDirect, scrubBackupReason),
    profiles: backup.profiles.map(backupProfileForExport),
    activeProfile,
    ...(backup.departmentsConfig !== null && backup.departmentsConfig !== undefined
      ? { departmentsConfig: sanitizeDepartmentsConfigForRemote(backup.departmentsConfig, exportProjection) }
      : {}),
  };
  // Finding 5: structured fields (blocklist rule ids, PC-only source paths) and
  // free text are copied verbatim above, so apply the UUID projection to the
  // whole built artifact rather than to the fields that happen to be scrubbed.
  // B2: only the exported saved/active profile UUIDs are in scope, and
  // department keys use one collision-safe mapping for keys and references.
  sendJson(ctx.res, 200, projectBackupArtifact(artifact, uuidProjection));
}

async function handleBackupImport(ctx: ApiRouteContext): Promise<void> {
  // OABC restore capability is OFF for P2. Fail closed on every route and
  // perform zero store/file mutations: the body is never even parsed.
  sendJson(ctx.res, 409, {
    error: RESTORE_DISABLED_ERROR,
    code: 'RESTORE_DISABLED',
    disabled: true,
  });
}

// ---------------------------------------------------------------------------
// OABC read-only snapshot + live change feed
// ---------------------------------------------------------------------------

async function handleOabcSnapshot(ctx: ApiRouteContext): Promise<void> {
  // M-1: the live snapshot is an owner-PC-only read. Reject remote/proxied
  // sessions explicitly (the route is also loopbackOnly) even when they hold
  // a valid authenticated password session or paired-device pass.
  if (!ctx.loopbackDirect || ctx.isRemote) {
    sendJson(ctx.res, 403, {
      error: 'OABC live reads are available only on the owner PC (direct loopback)',
      code: 'PC_ONLY_ACTION',
    });
    return;
  }
  // P2: real bot/profile display names are shown only to the signed-in owner
  // on the PC. Remote/proxy views are rejected above. Learn the identifiers
  // first so an embedded slug/pool/path in a name is scrubbed by the shared
  // free-text projection.
  const ownerVisible = true;
  if (ownerVisible) await registerAllOutboundIdentifiers(ctx);
  const snapshot = await ctx.oabcLiveRead.readSnapshot({
    ownerVisible,
    // P3-11: pass the bot's own raw ID and the department keys it is bound to
    // (derived from its name, a Sunday/custom department, or a profile copy) so
    // a name that only equals its own key can still be shown to the PC owner.
    displayName: ownerVisible
      ? (rawName: unknown, _opaqueId: string, ownRawId: string, ownDerivedKey?: string, boundDeptKeys?: readonly string[]) =>
        ownerVisibleDisplayName(rawName, ownRawId, ownDerivedKey, boundDeptKeys)
      : undefined,
  });
  sendJson(ctx.res, 200, snapshot, { 'cache-control': 'no-store' });
}

/** Owner-PC guard shared by the bot-work routes (they are also loopbackOnly). */
function rejectRemoteBotWork(ctx: ApiRouteContext): boolean {
  if (ctx.loopbackDirect && !ctx.isRemote) return false;
  sendJson(ctx.res, 403, {
    error: 'OABC live reads are available only on the owner PC (direct loopback)',
    code: 'PC_ONLY_ACTION',
  });
  return true;
}

/** One runner for the server's life: these services outlive the request that made them. */
const ownerListRunner = (ctx: ApiRouteContext): CliRunner => ctx.localCliRunner ?? localBotsCliRunner(ctx);

/**
 * What every bot is doing and what it asks its owner. The titles and questions
 * are the bot's own words, so they are returned only to the signed-in owner on
 * the PC, are never stored, and carry `no-store`.
 */
async function handleOabcBotWork(ctx: ApiRouteContext): Promise<void> {
  if (rejectRemoteBotWork(ctx)) return;
  await registerAllOutboundIdentifiers(ctx);
  const snapshot = await oabcBotWork(ctx.store, ownerListRunner(ctx), ctx.now).readSnapshot({
    fresh: ctx.url.searchParams.get('fresh') === '1',
    now: ctx.url.searchParams.get('now') === '1',
    displayName: (bot) => ownerVisibleDisplayName(bot.name, bot.id, departmentKey(bot.name)),
  });
  sendJson(ctx.res, 200, snapshot, { 'cache-control': 'no-store' });
}

/**
 * The one bot-work read a phone may make: counts and states only. Bot names go
 * to a paired device (the owner paired it on this PC) and to the PC itself; any
 * other remote sign-in gets no names. Nothing a bot wrote leaves through here.
 */
async function handlePhoneSummary(ctx: ApiRouteContext): Promise<void> {
  const showNames = ctx.auth.method === 'device' || (ctx.loopbackDirect && !ctx.isRemote);
  if (showNames) await registerAllOutboundIdentifiers(ctx);
  const snapshot = await oabcBotWork(ctx.store, ownerListRunner(ctx), ctx.now).readSnapshot({
    now: true,
    ...(showNames ? { displayName: (bot) => ownerVisibleDisplayName(bot.name, bot.id, departmentKey(bot.name)) } : {}),
  });
  sendJson(ctx.res, 200, phoneSummary(snapshot, showNames), { 'cache-control': 'no-store' });
}

/** Shows one waiting chat in the Orca window. It answers nothing and writes no file. */
async function handleOabcBotWorkOpen(ctx: ApiRouteContext): Promise<void> {
  if (rejectRemoteBotWork(ctx)) return;
  const body = asRecord(await readJsonBody(ctx.req, AUTH_BODY_LIMIT));
  const key = stringValue(body?.key, 64);
  if (!/^ask_[a-f0-9]{16}$/.test(key)) {
    sendJson(ctx.res, 400, { ok: false, error: 'ข้อมูลที่ส่งมาไม่ถูกต้อง', code: 'INVALID_INPUT' });
    return;
  }
  const outcome = await oabcBotWork(ctx.store, ownerListRunner(ctx), ctx.now).openChat(key);
  if (outcome === 'opened') sendJson(ctx.res, 200, { ok: true });
  else if (outcome === 'not-found') sendJson(ctx.res, 404, { ok: false, error: 'ไม่พบเรื่องนี้แล้ว', code: 'NOT_FOUND' });
  else sendJson(ctx.res, 502, { ok: false, error: 'เปิดแชตใน Orca ไม่ได้', code: 'ORCA_UNAVAILABLE' });
}

/**
 * The real names behind the opaque ids of `/api/state`, for the signed-in owner
 * on the PC only: agent and model ids from the owner's own catalog verbatim
 * (they must go back unchanged in a save), bot and department names through the
 * owner display gate. Every other response keeps its opaque projection; the save
 * route still rejects display placeholders and checks the real catalog.
 */
async function handleOabcNames(ctx: ApiRouteContext): Promise<void> {
  if (rejectRemoteBotWork(ctx)) return;
  const [state, profiles, options] = await Promise.all([
    departmentsState(ctx),
    ctx.store.listProfiles(),
    ctx.store.options().catch(() => null),
  ]);
  const projection = buildDepartmentsProjection(state, profiles.flatMap((profile) => Object.keys(profile.departments || {})));
  await registerAllOutboundIdentifiers(ctx, { profiles });
  const names = buildOwnerNames({
    departments: state.sync.departments.map((entry) => ({
      key: entry.key,
      // A label the owner wrote (in Orca's department file or here) is shown as
      // written. A discovered department is only named after its bot, so that
      // name goes through the same gate as in the snapshot.
      label: state.config.overrides[entry.key]?.label
        || (entry.source === 'discovered' ? ownerVisibleDisplayName(entry.label, undefined, entry.key) : entry.label),
      bot: entry.bot ? ownerVisibleDisplayName(entry.bot, undefined, departmentKey(entry.bot), [entry.key]) : null,
    })),
    catalog: asRecord(options?.optionsByProvider),
    saved: profiles.flatMap((profile) => Object.values(profile.departments || {}).flatMap((dept) => [
      ...(Array.isArray(dept?.workers) ? dept.workers : []),
      ...(Array.isArray(dept?.reviewers) ? dept.reviewers : []),
      ...(Array.isArray(dept?.escalation?.escalationWorkers) ? dept.escalation.escalationWorkers : []),
    ])),
    project: {
      department: projection.safeKey,
      provider: safeOptionProviderKey,
      agent: safeAgentLabel,
      model: safeModelId,
    },
  });
  sendJson(ctx.res, 200, names, { 'cache-control': 'no-store' });
}

/** Projects registered in Orca: names only, never a folder path. */
async function handleOabcProjects(ctx: ApiRouteContext): Promise<void> {
  if (rejectRemoteBotWork(ctx)) return;
  const list = await oabcOwnerLists(ctx.store, ownerListRunner(ctx), ctx.now)
    .readProjects(ctx.url.searchParams.get('fresh') === '1');
  sendJson(ctx.res, 200, list, { 'cache-control': 'no-store' });
}

/** Work the bots closed as done, in their own words. */
async function handleOabcReports(ctx: ApiRouteContext): Promise<void> {
  if (rejectRemoteBotWork(ctx)) return;
  await registerAllOutboundIdentifiers(ctx);
  const list = await oabcOwnerLists(ctx.store, ownerListRunner(ctx), ctx.now).readReports(
    (bot) => ownerVisibleDisplayName(bot.name, bot.id, departmentKey(bot.name)),
    { fresh: ctx.url.searchParams.get('fresh') === '1', now: ctx.url.searchParams.get('now') === '1' },
  );
  sendJson(ctx.res, 200, list, { 'cache-control': 'no-store' });
}

/**
 * Authenticated Server-Sent Events feed. Emits `snapshot-changed` with the
 * monotonic revision whenever DATA_DIR changes, plus comment heartbeats. The
 * handler stays open for the life of the connection; `OabcLiveReadService`
 * ends the response on server shutdown so `server.close()` never hangs.
 */
export async function handleOabcEvents(ctx: ApiRouteContext): Promise<void> {
  const service = ctx.oabcLiveRead;
  const req = ctx.req;
  const res = ctx.res;

  // M-1: SSE is a direct-loopback-only live channel. Remote/proxied sessions
  // must never subscribe to the revision stream (the route is loopbackOnly).
  if (!ctx.loopbackDirect || ctx.isRemote) {
    sendJson(res, 403, {
      error: 'OABC live events are available only on the owner PC (direct loopback)',
      code: 'PC_ONLY_ACTION',
    });
    return;
  }

  // A response may already be gone before the handler runs (client aborted
  // during authentication/dispatch). Never open headers or resources for it.
  if (res.destroyed || res.writableEnded) return;

  // Associate the stream with the credential that opened it so logout/revoke
  // and the prune loop can end exactly the streams a credential owns.
  const auth = ctx.auth;
  const identity = auth?.method === 'password' && auth.token
    ? sessionStreamIdentity(auth.token)
    : auth?.method === 'device' && auth.deviceId
      ? deviceStreamIdentity(auth.deviceId)
      : auth?.method === 'loopback-bypass'
        ? LOOPBACK_BYPASS_STREAM_IDENTITY
        : 'unknown';

  // A request racing `stop()` must be rejected before it registers anything.
  if (typeof service.acceptingStreams === 'function' && !service.acceptingStreams()) {
    sendJson(res, 503, { error: 'เซิร์ฟเวอร์กำลังปิดระบบ', code: 'SERVER_STOPPING' });
    return;
  }

  // Capacity is checked before any SSE header is written so an over-limit
  // client receives a clean JSON error instead of a broken event stream.
  const detachStream = service.attachStream(res, identity);
  if (!detachStream) {
    sendJson(res, 503, { error: 'จำนวนสตรีมสดเต็ม กรุณาลองใหม่ภายหลัง', code: 'SSE_LIMIT' });
    return;
  }

  let heartbeat: NodeJS.Timeout | null = null;
  let detach: () => void = detachStream;
  let unsubscribe: () => void = () => {};
  let finished = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const writeFrame = (payload: string): boolean => {
    if (typeof service.writeStream === 'function') {
      const ok = service.writeStream(res, payload);
      if (!ok && (res.writableEnded || res.destroyed)) finish();
      return ok;
    }
    if (!res.writableEnded) return res.write(payload);
    return false;
  };

  // Cleanup is registered before the first `await` and is idempotent, so an
  // early disconnect/shutdown cannot leave a heartbeat or subscription behind.
  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    unsubscribe();
    detach();
    req.off('close', finish);
    req.off('aborted', finish);
    req.off('error', finish);
    res.off('close', finish);
    res.off('error', finish);
    resolveDone();
  };

  try {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    if (!writeFrame('retry: 3000\n\n')) {
      if (finished) return;
    }
  } catch {
    finish();
    return;
  }
  // SSE payload is an explicit allowlist: only the two documented change
  // fields ever leave the server, never a raw snapshot object.
  unsubscribe = service.subscribe((change) => {
    writeFrame(`event: snapshot-changed\ndata: ${JSON.stringify({
      revision: change.revision,
      observedAt: change.observedAt,
    })}\n\n`);
  });
  req.on('close', finish);
  req.on('aborted', finish);
  req.on('error', finish);
  res.on('close', finish);
  res.on('error', finish);

  // The response can close while the handler is dispatching (before this
  // function was entered) without the listeners above ever firing, so check
  // explicitly before awaiting anything.
  if (res.destroyed || res.writableEnded) {
    finish();
    return;
  }

  // Race the initial refresh against disconnect/shutdown. A stalled refresh
  // must never keep the handler (and therefore `server.close()`) pending after
  // the client is already gone. The `.catch()` is attached immediately so a
  // late rejection can never surface as an unhandled rejection.
  const refresh = service.refresh().catch(() => undefined);
  const closedDuringRefresh = await Promise.race([
    refresh.then(() => false),
    done.then(() => true),
  ]);
  if (closedDuringRefresh || finished) return;

  // Shutdown may have begun while the initial refresh was pending. Never
  // install a heartbeat for a stream that `stop()` has already invalidated.
  if (typeof service.acceptingStreams === 'function' && !service.acceptingStreams()) {
    finish();
    return;
  }

  if (!finished) {
    writeFrame(`event: snapshot-changed\ndata: ${JSON.stringify({
      revision: service.currentRevision(),
      observedAt: service.currentObservedAt(),
    })}\n\n`);
  }
  if (!finished) {
    heartbeat = setInterval(() => {
      writeFrame(': heartbeat\n\n');
    }, 25_000);
    heartbeat.unref?.();
  }

  await done;
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

async function oabcLiveProtectedRoots(
  ctx: ApiRouteContext, extraSharedRootsOverride?: readonly string[],
): Promise<BackupProtectedRoots | null> {
  let extraSharedRoots = extraSharedRootsOverride;
  if (extraSharedRoots === undefined) {
    try {
      const settings = await ctx.store.getSettings();
      if (!settings || !settings.backup || !Array.isArray(settings.backup.extraSharedRoots)) return null;
      extraSharedRoots = settings.backup.extraSharedRoots;
    } catch {
      return null;
    }
  }
  return resolveLiveBackupProtectedRoots({ extraSharedRoots });
}
const OABC_WRITE_RUNTIME: OabcWriteRuntime = {
  verifyOwnerReauth, sendJson, readJsonBody, isJsonContentType, unsupportedMediaType: () => new UnsupportedMediaTypeError(),
  protectedRoots: (ctx) => oabcLiveProtectedRoots(ctx),
};

type OabcBackupReply = { status: number; body: Record<string, unknown> };

function oabcBackupSettingsRequestFromBody(
  body: Record<string, any> | null,
): { ok: true; request: SettingsUpdateRequest } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be an object' };
  }
  const hasConfirmCreate = Object.prototype.hasOwnProperty.call(body, 'confirmCreate');
  if (Object.prototype.hasOwnProperty.call(body, 'settings')) {
    for (const key of Object.keys(body)) {
      if (key !== 'currentPassword' && key !== 'confirmCreate' && key !== 'settings') {
        return { ok: false, error: 'unknown field' };
      }
    }
    if (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings)) {
      return { ok: false, error: 'settings must be an object' };
    }
    return {
      ok: true,
      request: hasConfirmCreate
        ? { patch: body.settings, confirmCreate: body.confirmCreate }
        : { patch: body.settings },
    };
  }
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'currentPassword' || key === 'confirmCreate') continue;
    patch[key] = value;
  }
  return {
    ok: true,
    request: hasConfirmCreate ? { patch, confirmCreate: body.confirmCreate } : { patch },
  };
}

function oabcBackupRejectionReply(rejection: BackupSettingsRejection): OabcBackupReply {
  const body: Record<string, unknown> = { ok: false, code: rejection.code, error: rejection.error };
  if (rejection.reason !== undefined) body.reason = rejection.reason;
  if (rejection.warnings !== undefined) body.warnings = [...rejection.warnings];
  return { status: rejection.status, body };
}

function oabcStoredBackupInvalidReply(reason: string): OabcBackupReply {
  return {
    status: 409,
    body: {
      ok: false,
      code: 'backup-settings-invalid',
      error: 'stored backup settings are invalid',
      reason,
    },
  };
}

function bindBackupNotifyWindowsSwitch(enabled: boolean): void {
  setBackupWindowsNotificationsReader(() => enabled);
}

function bindBackupNotifyWindowsSetting(settings: unknown): boolean {
  const enabled = readBackupWindowsNotificationsSetting(settings);
  bindBackupNotifyWindowsSwitch(enabled);
  return enabled;
}

export async function handleOabcBackupSettingsGet(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    disabled: 'backup settings are disabled',
    reauth: { operation: 'oabc-backup-settings' },
    flag: (flags) => flags.isEnabled('schedulerBackup'),
    lock: false,
  }, async (): Promise<OabcBackupReply | null> => {
    let settings: Settings;
    try {
      settings = await ctx.store.getSettings();
    } catch (error) {
      if (error instanceof BackupSettingsMigrationError) return oabcStoredBackupInvalidReply(error.reason);
      return { status: 500, body: { ok: false, code: 'SETTINGS_UNAVAILABLE', error: 'settings could not be read' } };
    }
    bindBackupNotifyWindowsSetting(settings);
    let roots: BackupProtectedRoots | null = null;
    try {
      roots = await oabcLiveProtectedRoots(ctx);
    } catch {
      roots = null;
    }
    const folder = await backupFolderView(settings.backup.folder, roots, rt.sameDiskProbe);
    return { status: 200, body: { ok: true, settings: settings.backup, folder } };
  });
}

export async function handleOabcBackupSettingsPost(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, disabled: 'backup settings are disabled',
    flag: (flags) => flags.isEnabled('schedulerBackup'),
    validate: (body) => {
      const extracted = oabcBackupSettingsRequestFromBody(body);
      if (extracted.ok) return true;
      sendJson(ctx.res, 400, { ok: false, code: 'INVALID_INPUT', error: extracted.error });
      return false;
    },
  }, async (body): Promise<OabcBackupReply | null> => {
    const extracted = oabcBackupSettingsRequestFromBody(body);
    if (!extracted.ok) return null;
    if (typeof rt.verifyOwnerReauth !== 'function') {
      return { status: 403, body: { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner verification is unavailable' } };
    }
    let proof: OwnerCredentialProof | null;
    try {
      proof = await rt.verifyOwnerReauth(ctx, body);
    } catch (error) {
      if (error instanceof BackupSettingsMigrationError) return oabcStoredBackupInvalidReply(error.reason);
      throw error;
    }
    if (!proof) return null;
    const outcome = await ctx.store.updateBackupSettings(extracted.request, {
      proof, ...(rt.sameDiskProbe !== undefined ? { sameDiskProbe: rt.sameDiskProbe } : {}),
    });
    if (!outcome.ok) return oabcBackupRejectionReply(outcome);
    bindBackupNotifyWindowsSwitch(outcome.settings.notifyWindowsOnFailure === true);
    return { status: 200, body: { ok: true, settings: outcome.settings, folder: outcome.folder } };
  });
}
function oabcBackupRunReply(result: OabcBackupRunResult): OabcBackupReply {
  const common: Record<string, unknown> = {
    dueKey: result.dueKey,
    at: result.at,
    bots: result.bots,
    retention: result.retention,
    ...(result.unresolvedPublication !== undefined
      ? { unresolvedPublication: result.unresolvedPublication } : {}),
  };
  if (result.reason !== null) common.reason = result.reason;
  if (result.code === 'busy') {
    return {
      status: 409,
      body: { ok: false, code: 'busy', error: 'A backup or write is running. Please try again.', ...common },
    };
  }
  if (result.code === 'folder-required') {
    return {
      status: 409,
      body: {
        ok: false, code: 'folder-required', ...common,
        error: 'No valid backup folder is chosen, so the backup run stopped. Earlier steps in this run may already be complete.',
      },
    };
  }
  if (result.code === 'invalid-settings') {
    return {
      status: 409,
      body: { ok: false, code: 'backup-settings-invalid', error: 'stored backup settings are invalid', ...common },
    };
  }
  if (result.code === 'settings-unavailable') {
    return {
      status: 500,
      body: { ok: false, code: 'SETTINGS_UNAVAILABLE', error: 'settings could not be read', ...common },
    };
  }
  if (result.code === 'disabled') {
    return {
      status: 409,
      body: { ok: false, code: 'disabled', error: 'Backups are disabled.', ...common },
    };
  }
  if (result.code === 'skipped') {
    return {
      status: 409,
      body: { ok: false, code: 'skipped', error: 'The backup step was skipped.', ...common },
    };
  }
  if (result.code === 'ok') {
    return { status: 200, body: { ok: true, code: 'backup-ok', ...common } };
  }
  if (result.code === 'incomplete') {
    return {
      status: 409,
      body: { ok: false, code: 'backup-incomplete', error: 'A backup was only partly completed.', ...common },
    };
  }
  const failedCode = result.reason === 'write-dir-unavailable' ? 'write-dir-unavailable' : 'backup-failed';
  return { status: 409, body: { ok: false, code: failedCode, error: 'A backup failed.', ...common } };
}

export async function handleOabcBackupRetry(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, owner: true, disabled: 'manual backup retry is disabled',
    flag: (flags) => flags.isEnabled('backupRun'),
    validate: (body) => {
      const keys = Object.keys(body ?? {});
      if (keys.every((key) => key === 'currentPassword')) return true;
      sendJson(ctx.res, 400, { ok: false, code: 'INVALID_INPUT', error: 'invalid backup retry request' });
      return false;
    },
  }, async (_body, lease): Promise<OabcBackupReply | null> => {
    if (!lease) {
      return { status: 409, body: { ok: false, code: 'busy', error: 'A backup or write is running. Please try again.' } };
    }
    const nowMs = ctx.now();
    let result: OabcBackupRunResult;
    try {
      result = await runOabcBackupJob({
        store: ctx.store, trigger: 'manual', now: () => nowMs, cliRunner: localBotsCliRunner(ctx),
        ...(rt.approvedBotsRoot !== undefined ? { approvedBotsRoot: rt.approvedBotsRoot } : {}),
        ...(rt.sameDiskProbe !== undefined ? { sameDiskProbe: rt.sameDiskProbe } : {}),
        operationLock: lease,
      });
    } catch {
      const dueKey = await resolveOabcBackupDueKeyForFailure(ctx.store, nowMs);
      result = buildOabcBackupFailureResult(dueKey, nowMs);
    }
    return oabcBackupRunReply(result);
  });
}

export async function handleOabcBackupStatus(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    disabled: 'backup status is disabled',
    reauth: { operation: 'oabc-backup-status' },
    flag: (flags) => flags.isEnabled('schedulerBackup'),
    lock: false,
  }, async (): Promise<OabcBackupReply | null> => {
    let windowsNotificationsEnabled = false;
    try {
      windowsNotificationsEnabled = bindBackupNotifyWindowsSetting(await ctx.store.getSettings());
    } catch {
      bindBackupNotifyWindowsSwitch(false);
    }
    return {
      status: 200,
      body: { ok: true, status: getBackupStatus(), schedule: getOabcBackupScheduleStatus() },
    };
  });
}

// ---------------------------------------------------------------------------
// OABC local bot list and verified backup pack inventory
// ---------------------------------------------------------------------------

export interface OabcLocalBotListEntry {
  readonly botId: string | null;
  readonly name: string;
  readonly status: 'resolved' | 'unresolved';
  readonly reason?: string;
}

export interface OabcVerifiedBackupPack {
  readonly backupId: string;
  readonly botId: string | null;
  readonly category: BackupCategory;
  readonly createdAt: string;
  readonly complete: boolean;
  readonly partial: boolean;
  readonly manifestSha256: string;
}

export interface OabcSkippedBackupPack {
  readonly category: BackupCategory;
  readonly backupId: string | null;
  readonly reason: 'unverified' | 'unexpected-entry' | 'unreadable';
}

const OABC_PACK_BACKUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{7,63}$/;
const OABC_SAFE_REASON_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const OABC_WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;

function oabcSafeBotId(value: unknown): string | null {
  return isValidBackupBotId(value) ? value : null;
}

function oabcSafeBotName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  // A listed name used as a home segment must never expose a path-like value.
  if (/[\\/]/.test(cleaned) || OABC_WINDOWS_DRIVE_PREFIX_PATTERN.test(cleaned)) return '[masked]';
  return cleaned;
}

function oabcSafeReasonToken(value: unknown): string {
  return typeof value === 'string' && OABC_SAFE_REASON_PATTERN.test(value) ? value : 'unresolved';
}

function oabcBotsListEnabled(flags: Pick<{ isEnabled(id: unknown): boolean }, 'isEnabled'>): boolean {
  return flags.isEnabled('rulesApply') || flags.isEnabled('backupRestore')
    || flags.isEnabled('backupRun') || flags.isEnabled('schedulerBackup');
}

function oabcBackupPacksListEnabled(flags: Pick<{ isEnabled(id: unknown): boolean }, 'isEnabled'>): boolean {
  return flags.isEnabled('backupRestore') || flags.isEnabled('backupRun') || flags.isEnabled('schedulerBackup');
}

/**
 * Lists local bots from the explicit local CLI list with safe fields only.
 * Resolved entries use the actual returned local bot ID; unresolved entries
 * carry a stable reason token and never a filesystem path or raw message.
 */
export async function handleOabcBotsList(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    disabled: 'local bot list is disabled',
    reauth: { operation: 'oabc-bots' },
    flag: (flags) => oabcBotsListEnabled(flags),
    lock: false,
  }, async (): Promise<OabcBackupReply | null> => {
    let listed;
    try {
      listed = await listLocalBots(localBotsCliRunner(ctx));
    } catch {
      return { status: 502, body: { ok: false, code: 'BOT_LIST_FAILED', error: 'local bot list could not be read' } };
    }
    const approvedBotsRoot = rt.approvedBotsRoot ?? path.join(os.homedir(), '.orca', 'bots');
    const resolved = await resolveLocalBotTargets({
      approvedBotsRoot,
      bots: listed.bots.map((bot) => ({ id: bot.id, name: bot.name })),
    });
    const bots: OabcLocalBotListEntry[] = [];
    if (resolved.ok) {
      for (const target of resolved.targets) {
        bots.push({ botId: oabcSafeBotId(target.botId), name: oabcSafeBotName(target.botName), status: 'resolved' });
      }
      for (const entry of resolved.unresolved) {
        bots.push({
          botId: oabcSafeBotId(entry.botId), name: oabcSafeBotName(entry.botName),
          status: 'unresolved', reason: oabcSafeReasonToken(entry.reason),
        });
      }
    } else {
      const reason = oabcSafeReasonToken(resolved.reason);
      for (const bot of listed.bots) {
        bots.push({
          botId: oabcSafeBotId(bot.id), name: oabcSafeBotName(bot.name),
          status: 'unresolved', reason,
        });
      }
    }
    for (const entry of listed.unresolved) {
      // `missing-name` entries are also present in `listed.bots` and already
      // resolved above; avoiding the duplicate keeps one row per listed bot.
      if (entry.reason === 'missing-name') continue;
      bots.push({
        botId: oabcSafeBotId(entry.id), name: oabcSafeBotName(entry.name),
        status: 'unresolved', reason: oabcSafeReasonToken(entry.reason),
      });
    }
    return { status: 200, body: { ok: true, bots } };
  });
}

async function oabcRouteProtectedRoots(
  ctx: ApiRouteContext, rt: OabcWriteRuntime,
): Promise<BackupProtectedRoots | null> {
  const raw = rt.protectedRoots;
  if (raw === undefined) return oabcLiveProtectedRoots(ctx);
  try {
    return typeof raw === 'function' ? await raw(ctx) : await raw;
  } catch {
    return null;
  }
}

const OABC_PACK_ENTRY_PREFIX_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)--/;
const OABC_PACK_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

function oabcUtcStamp(createdAt: string): string {
  return createdAt.replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
}

/**
 * Best-effort ID for an unreadable/unverified directory: only report an ID
 * when the published name has one unambiguous slug/backupId boundary.
 */
function oabcUnverifiedBackupId(name: string): string | null {
  const match = OABC_PACK_ENTRY_PREFIX_PATTERN.exec(name);
  if (match === null) return null;
  const rest = name.slice(match[0].length);
  const parts = rest.split('--');
  if (parts.length !== 2) return null;
  const [slug, backupId] = parts;
  if (!OABC_PACK_SLUG_PATTERN.test(slug) || !OABC_PACK_BACKUP_ID_PATTERN.test(backupId)) return null;
  return backupId;
}

/**
 * Validates the full published directory name against the directly verified
 * manifest identity: `<utcStamp>--<slug>--<backupId>`. Any valid slug is
 * accepted, including slugs containing `--` or ending with `-`.
 */
function oabcPublishedPackNameMatchesManifest(
  name: string,
  category: BackupCategory,
  manifest: { readonly backupId: string; readonly category: BackupCategory; readonly createdAt: string },
): boolean {
  if (manifest.category !== category) return false;
  const prefix = `${oabcUtcStamp(manifest.createdAt)}--`;
  const suffix = `--${manifest.backupId}`;
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  if (name.length <= prefix.length + suffix.length) return false;
  const slug = name.slice(prefix.length, name.length - suffix.length);
  return OABC_PACK_SLUG_PATTERN.test(slug);
}

async function oabcListVerifiedBackupPacks(
  capability: BackupRootCapability,
  categories: readonly BackupCategory[],
  botIdFilter: string | null,
): Promise<{ packs: OabcVerifiedBackupPack[]; skipped: OabcSkippedBackupPack[] }> {
  const packs: OabcVerifiedBackupPack[] = [];
  const skipped: OabcSkippedBackupPack[] = [];
  for (const category of categories) {
    const categoryDirectory = path.join(capability.root, category);
    const guarded = checkContainedPath(categoryDirectory, {
      approvedRoots: [capability.root], allowMissingLeaf: true,
    });
    if (!guarded.ok) {
      skipped.push({ category, backupId: null, reason: 'unexpected-entry' });
      continue;
    }
    if (!guarded.exists) continue;
    if (!guarded.isDirectory) {
      skipped.push({ category, backupId: null, reason: 'unexpected-entry' });
      continue;
    }
    let names: string[];
    try {
      names = (await fs.readdir(guarded.realPath)).sort();
    } catch {
      skipped.push({ category, backupId: null, reason: 'unreadable' });
      continue;
    }
    for (const name of names) {
      if (OABC_PACK_ENTRY_PREFIX_PATTERN.exec(name) === null) {
        skipped.push({ category, backupId: null, reason: 'unexpected-entry' });
        continue;
      }
      const entryGuard = checkContainedPath(path.join(guarded.realPath, name), {
        approvedRoots: [capability.root],
      });
      if (!entryGuard.ok || !entryGuard.exists || !entryGuard.isDirectory) {
        skipped.push({ category, backupId: oabcUnverifiedBackupId(name), reason: 'unexpected-entry' });
        continue;
      }
      let verified: Awaited<ReturnType<typeof verifySnapshotDirectory>> | null = null;
      try {
        // Verify this exact published directory directly; suffix lookup across
        // the category would collide for IDs such as `a` and `long--a`.
        verified = await verifySnapshotDirectory(capability, entryGuard.realPath);
      } catch {
        // A corrupt/unreadable pack is skipped below, never thrown out of the route.
        verified = null;
      }
      if (verified === null || !oabcPublishedPackNameMatchesManifest(name, category, verified.manifest)) {
        skipped.push({ category, backupId: oabcUnverifiedBackupId(name), reason: 'unverified' });
        continue;
      }
      const manifest = verified.manifest;
      if (botIdFilter !== null && manifest.botId !== botIdFilter) continue;
      packs.push({
        backupId: manifest.backupId,
        botId: manifest.botId ?? null,
        category: manifest.category,
        createdAt: manifest.createdAt,
        complete: manifest.consistency === 'stable',
        partial: manifest.consistency === 'partial',
        manifestSha256: verified.manifestSha256,
      });
    }
  }
  packs.sort((left, right) => (
    left.createdAt === right.createdAt
      ? left.category === right.category
        ? (left.backupId < right.backupId ? -1 : left.backupId > right.backupId ? 1 : 0)
        : BACKUP_CATEGORIES.indexOf(left.category) - BACKUP_CATEGORIES.indexOf(right.category)
      : (left.createdAt < right.createdAt ? 1 : -1)
  ));
  return { packs, skipped };
}

function oabcBackupPackQuery(ctx: ApiRouteContext):
  | { ok: true; botId: string | null; category: BackupCategory | null }
  | { ok: false; error: string } {
  const params = ctx.url instanceof URL ? ctx.url.searchParams : new URLSearchParams();
  const botId = params.get('botId');
  const category = params.get('category');
  if (botId !== null && !isValidBackupBotId(botId)) {
    return { ok: false, error: 'invalid botId' };
  }
  if (category !== null && !(BACKUP_CATEGORIES as readonly string[]).includes(category)) {
    return { ok: false, error: 'invalid category' };
  }
  return { ok: true, botId, category: category as BackupCategory | null };
}

/**
 * Lists only fully verified backup packs with safe metadata. Missing,
 * unconfigured or refused (including Git-checkout) folders return a safe
 * error token and never a path; corrupt packs are reported in `skipped`.
 */
export async function handleOabcBackupPacks(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    disabled: 'backup pack listing is disabled',
    reauth: { operation: 'oabc-backup-packs' },
    flag: (flags) => oabcBackupPacksListEnabled(flags),
  }, async (): Promise<OabcBackupReply | null> => {
    const query = oabcBackupPackQuery(ctx);
    if (!query.ok) {
      return { status: 400, body: { ok: false, code: 'INVALID_INPUT', error: query.error } };
    }
    let settings: Settings;
    try {
      settings = await ctx.store.getSettings();
    } catch (error) {
      if (error instanceof BackupSettingsMigrationError) return oabcStoredBackupInvalidReply(error.reason);
      return { status: 500, body: { ok: false, code: 'SETTINGS_UNAVAILABLE', error: 'settings could not be read' } };
    }
    if (settings.backup.folder === null) {
      return { status: 409, body: { ok: false, code: 'folder-unset', error: 'no backup folder is configured' } };
    }
    const roots = await oabcRouteProtectedRoots(ctx, rt);
    if (!roots) {
      return { status: 409, body: { ok: false, code: 'folder-unavailable', error: 'backup folder validation is unavailable' } };
    }
    let validated;
    try {
      validated = await validateBackupFolder({
        folder: settings.backup.folder, protectedRoots: roots,
        ...(rt.sameDiskProbe !== undefined ? { sameDiskProbe: rt.sameDiskProbe } : {}),
      });
    } catch {
      return { status: 409, body: { ok: false, code: 'folder-invalid', error: 'backup folder is invalid' } };
    }
    if (!validated.ok) return oabcBackupRejectionReply(rejectBackupFolderFailure(validated));
    const categories: readonly BackupCategory[] = query.category === null ? BACKUP_CATEGORIES : [query.category];
    let listed: { packs: OabcVerifiedBackupPack[]; skipped: OabcSkippedBackupPack[] };
    try {
      listed = await oabcListVerifiedBackupPacks(validated.capability, categories, query.botId);
    } catch {
      return { status: 409, body: { ok: false, code: 'packs-unavailable', error: 'backup packs could not be read' } };
    }
    return { status: 200, body: { ok: true, packs: listed.packs, skipped: listed.skipped } };
  });
}

const oabcWriteRoute = (
  id: string, method: string, pattern: RegExp, handler: (c: ApiRouteContext, rt: OabcWriteRuntime) => Promise<void>,
): ApiRoute => ({
  id, method, pattern, access: 'auth', loopbackOnly: true,
  handler: (c) => handler(c, c.oabcBackupSameDiskProbe !== undefined
    ? { ...OABC_WRITE_RUNTIME, sameDiskProbe: c.oabcBackupSameDiskProbe }
    : OABC_WRITE_RUNTIME),
});

export const API_ROUTES: ApiRoute[] = [
  { id: 'health', method: 'GET', pattern: /^\/api\/health$/, access: 'health', loopbackOnly: false, handler: (c) => handleHealth(c) },
  { id: 'auth-state', method: 'GET', pattern: /^\/api\/auth-state$/, access: 'public', loopbackOnly: false, handler: (c) => handleAuthState(c) },
  { id: 'setup', method: 'POST', pattern: /^\/api\/setup$/, access: 'public', loopbackOnly: true, handler: (c) => handleSetup(c) },
  { id: 'auth-pc-policy', method: 'POST', pattern: /^\/api\/auth\/pc-policy$/, access: 'auth', loopbackOnly: true, handler: (c) => handleAuthPcPolicy(c) },
  { id: 'login', method: 'POST', pattern: /^\/api\/login$/, access: 'public', loopbackOnly: false, handler: (c) => handleLogin(c) },
  { id: 'pairing-redeem', method: 'POST', pattern: /^\/api\/pairing\/redeem$/, access: 'public', loopbackOnly: false, handler: (c) => handlePairingRedeem(c) },
  { id: 'pairing-create', method: 'POST', pattern: /^\/api\/pairing\/create$/, access: 'auth', loopbackOnly: true, handler: (c) => handlePairingCreate(c) },
  { id: 'pairing-pending', method: 'DELETE', pattern: /^\/api\/pairing\/pending$/, access: 'auth', loopbackOnly: true, handler: (c) => handlePairingPendingCancel(c) },
  { id: 'devices-revoke-all', method: 'POST', pattern: /^\/api\/devices\/revoke-all$/, access: 'auth', loopbackOnly: true, handler: (c) => handleDevicesRevokeAll(c) },
  { id: 'devices', method: 'GET', pattern: /^\/api\/devices$/, access: 'auth', loopbackOnly: false, handler: (c) => handleDevices(c) },
  { id: 'device-delete', method: 'DELETE', pattern: /^\/api\/devices\/([^/]+)$/, access: 'auth', loopbackOnly: false, handler: handleDeviceDelete },
  { id: 'remote-access', method: 'GET', pattern: /^\/api\/remote-access$/, access: 'auth', loopbackOnly: false, handler: (c) => handleRemoteAccess(c) },
  { id: 'remote-access-mode', method: 'POST', pattern: /^\/api\/remote-access\/mode$/, access: 'auth', loopbackOnly: true, handler: (c) => handleRemoteAccessMode(c) },
  { id: 'logout', method: 'POST', pattern: /^\/api\/logout$/, access: 'auth', loopbackOnly: false, handler: (c) => handleLogout(c) },
  { id: 'change-password', method: 'POST', pattern: /^\/api\/change-password$/, access: 'auth', loopbackOnly: false, handler: (c) => handleChangePassword(c) },
  { id: 'state', method: 'GET', pattern: /^\/api\/state$/, access: 'auth', loopbackOnly: false, handler: (c) => handleState(c) },
  { id: 'profiles-new', method: 'POST', pattern: /^\/api\/profiles\/new$/, access: 'auth', loopbackOnly: false, handler: (c) => handleProfileNew(c) },
  { id: 'profiles-save', method: 'POST', pattern: /^\/api\/profiles$/, access: 'auth', loopbackOnly: false, handler: (c) => handleProfileSave(c) },
  { id: 'profiles-delete', method: 'DELETE', pattern: /^\/api\/profiles\/([^/]+)$/, access: 'auth', loopbackOnly: false, handler: handleProfileDelete },
  { id: 'active', method: 'POST', pattern: /^\/api\/active$/, access: 'auth', loopbackOnly: false, handler: (c) => handleActive(c) },
  { id: 'warnings', method: 'POST', pattern: /^\/api\/warnings$/, access: 'auth', loopbackOnly: false, handler: (c) => handleWarnings(c) },
  { id: 'settings', method: 'POST', pattern: /^\/api\/settings$/, access: 'auth', loopbackOnly: false, handler: (c) => handleSettings(c) },
  { id: 'departments', method: 'GET', pattern: /^\/api\/departments$/, access: 'auth', loopbackOnly: false, handler: (c) => handleDepartments(c) },
  { id: 'departments-config', method: 'POST', pattern: /^\/api\/departments\/config$/, access: 'auth', loopbackOnly: false, handler: (c) => handleDepartmentsConfig(c) },
  { id: 'quota', method: 'GET', pattern: /^\/api\/quota$/, access: 'auth', loopbackOnly: false, handler: (c) => handleQuota(c) },
  { id: 'quota-policy', method: 'GET', pattern: /^\/api\/quota-policy$/, access: 'auth', loopbackOnly: false, handler: (c) => handleQuotaPolicyGet(c) },
  { id: 'quota-policy-save', method: 'POST', pattern: /^\/api\/quota-policy$/, access: 'auth', loopbackOnly: true, handler: (c) => handleQuotaPolicySave(c) },
  { id: 'autopick-preview', method: 'POST', pattern: /^\/api\/autopick\/preview$/, access: 'auth', loopbackOnly: false, handler: (c) => handleAutopickPreview(c) },
  { id: 'backup-export', method: 'GET', pattern: /^\/api\/backup\/export$/, access: 'auth', loopbackOnly: false, handler: (c) => handleBackupExport(c) },
  { id: 'backup-import', method: 'POST', pattern: /^\/api\/backup\/import$/, access: 'auth', loopbackOnly: false, handler: (c) => handleBackupImport(c) },
  { id: 'phone-summary', method: 'GET', pattern: /^\/api\/phone-summary$/, access: 'auth', loopbackOnly: false, handler: (c) => handlePhoneSummary(c) },
  { id: 'oabc-snapshot', method: 'GET', pattern: /^\/api\/oabc\/snapshot$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcSnapshot(c) },
  { id: 'oabc-events', method: 'GET', pattern: /^\/api\/oabc\/events$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcEvents(c) },
  { id: 'oabc-bot-work', method: 'GET', pattern: /^\/api\/oabc\/bot-work$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcBotWork(c) },
  { id: 'oabc-bot-work-open', method: 'POST', pattern: /^\/api\/oabc\/bot-work\/open$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcBotWorkOpen(c) },
  { id: 'oabc-names', method: 'GET', pattern: /^\/api\/oabc\/names$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcNames(c) },
  { id: 'oabc-projects', method: 'GET', pattern: /^\/api\/oabc\/projects$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcProjects(c) },
  { id: 'oabc-reports', method: 'GET', pattern: /^\/api\/oabc\/reports$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcReports(c) },
  { id: 'oabc-owner-reauth', method: 'POST', pattern: /^\/api\/oabc\/owner-reauth$/, access: 'auth', loopbackOnly: true, handler: (c) => handleOabcOwnerReauth(c) },
  oabcWriteRoute('oabc-write-preview', 'POST', /^\/api\/oabc\/write\/preview$/, handleOabcWritePreview),
  oabcWriteRoute('oabc-write-confirm', 'POST', /^\/api\/oabc\/write\/confirm$/, handleOabcWriteConfirm),
  oabcWriteRoute('oabc-write-interrupted', 'GET', /^\/api\/oabc\/write\/interrupted$/, handleOabcWriteInterrupted),
  oabcWriteRoute('oabc-recover-preview', 'POST', /^\/api\/oabc\/write\/recover\/preview$/, handleOabcRecoverPreview),
  oabcWriteRoute('oabc-recover-confirm', 'POST', /^\/api\/oabc\/write\/recover\/confirm$/, handleOabcRecoverConfirm),
  oabcWriteRoute('oabc-write-keep', 'POST', /^\/api\/oabc\/write\/keep$/, handleOabcWriteKeep),
  oabcWriteRoute('oabc-write-secret-approval', 'POST', /^\/api\/oabc\/write\/secret-approval$/, handleOabcWriteSecretApproval),
  oabcWriteRoute('oabc-backup-settings', 'GET', /^\/api\/oabc\/backup\/settings$/, handleOabcBackupSettingsGet),
  oabcWriteRoute('oabc-backup-settings-save', 'POST', /^\/api\/oabc\/backup\/settings$/, handleOabcBackupSettingsPost),
  oabcWriteRoute('oabc-backup-retry', 'POST', /^\/api\/oabc\/backup\/retry$/, handleOabcBackupRetry),
  oabcWriteRoute('oabc-backup-status', 'GET', /^\/api\/oabc\/backup\/status$/, handleOabcBackupStatus),
  oabcWriteRoute('oabc-bots', 'GET', /^\/api\/oabc\/bots$/, handleOabcBotsList),
  oabcWriteRoute('oabc-backup-packs', 'GET', /^\/api\/oabc\/backup\/packs$/, handleOabcBackupPacks),
];

export interface MatchedRoute {
  route: ApiRoute;
  params: string[];
}

export function matchApiRoute(method: string, pathname: string): MatchedRoute | null {
  for (const route of API_ROUTES) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    try {
      return { route, params: match.slice(1).map((value) => decodeURIComponent(value)) };
    } catch {
      // path param ที่ percent-encoding ผิด → ไม่ถือว่าแมตช์เส้นทาง (default-deny 401/404) ไม่ใช่ 500
      return null;
    }
  }
  return null;
}

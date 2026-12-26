// OABC P3 · real read-only snapshot service.
//
// Reads the live `DATA_DIR` (settings, profiles, project bindings, quota
// policy, departments config, paired devices and the discovered bot list)
// without ever mutating it. Remote-access data comes from `settings.json`
// only: this module never spawns Tailscale or Cloudflare, so a snapshot cannot
// change the host. The only optional CLI call is the read-only Orca bot list,
// and callers inject the same fake runner temporary data dirs already use.
//
// The service also owns the monotonic snapshot revision. A fingerprint of the
// watched DATA_DIR files is compared on every snapshot read, on a short poll
// and through `fs.watch`; any change bumps the revision and notifies SSE
// subscribers. A mobile or bot process writing into DATA_DIR therefore moves
// the revision without a server restart.

import { createHash } from 'node:crypto';
import { promises as fsp, watch, type FSWatcher } from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import {
  departmentKey,
  emptyDepartmentsConfig,
  normalizeDepartmentsConfig,
  syncDepartments,
  type DepartmentsConfig,
  type DepartmentsSyncResult,
  type DepartmentsWarningCode,
  type SundayDepartmentsFile,
} from './adapters/departments';
import { listBots, type CliRunner, type DiscoveredBot } from './adapters/orca-cli';
import { getQuotaSnapshot, type QuotaUnitSnapshot } from './adapters/quota';
import { getAllowedReadRoots, validateAllowedReadPath } from './policy';
import { isContainedPath, listContainedDirectory, openContainedFile, readContainedFile } from './path-containment';
import { invalidQuotaPolicyFallback, type QuotaPolicyV1 } from './quota-policy';
import type { Store } from './store';
import type { ActiveProfile, Profile, RemoteAccessMode, Settings } from './types';

export const OABC_SNAPSHOT_SCHEMA_VERSION = 1;
export const OABC_SNAPSHOT_SOURCE = 'live-read-only';
const DEPARTMENTS_CONFIG_FILE = 'departments-config.json';
const MAX_HISTORY_RECORDS = 50;
const DEFAULT_MAX_STREAMS = 256;
const DEFAULT_MAX_STREAMS_PER_IDENTITY = 8;
const DEFAULT_PRUNE_MS = 60_000;
/** A stream whose socket cannot drain within this window is closed. */
const STREAM_BACKPRESSURE_MS = 15_000;
/** Root entries whose changes are not snapshot state (locks, temp writes, backups). */
const IGNORED_ROOT_ENTRY = /(\.lock(\.guard)?$|\.tmp$|^backups$)/i;

/** SSE identity associated with a password session (hash only, never the token). */
export function sessionStreamIdentity(token: string): string {
  return `session:${createHash('sha256').update(token).digest('hex')}`;
}

/** SSE identity associated with a paired-device pass. */
export function deviceStreamIdentity(deviceId: string): string {
  return `device:${deviceId}`;
}

/** SSE identity for the PC auto-login (loopback-bypass) mode. */
export const LOOPBACK_BYPASS_STREAM_IDENTITY = 'loopback-bypass';

interface LiveStream {
  res: ServerResponse;
  identity: string;
  blocked: boolean;
  blockedTimer: NodeJS.Timeout | null;
  drainListener: (() => void) | null;
}

export interface OabcLiveReadOptions {
  /** Injected read-only bot list runner; defaults to the real Orca CLI. */
  cliRunner?: CliRunner;
  /** Clock for `observedAt`; tests inject a fixed/growing clock. */
  now?: () => number;
  /** Poll interval for detecting DATA_DIR changes (ms). `0` disables polling. */
  pollMs?: number;
  /** Hard cap on concurrent SSE streams for this server. */
  maxStreams?: number;
  /** Hard cap on concurrent SSE streams sharing one auth identity. */
  maxStreamsPerIdentity?: number;
  /** Interval for pruning streams whose session/device pass is no longer valid. */
  pruneMs?: number;
  /** Read-only identity check used by the prune loop. */
  identityValidator?: (identity: string, nowMs: number) => Promise<boolean>;
  /**
   * Synchronous identity check run before every SSE frame. A stream whose
   * session expired or whose device pass was revoked is ended immediately,
   * without waiting for the prune interval.
   */
  identityValidatorSync?: (identity: string, nowMs: number) => boolean;
  /**
   * Owner-only display-name resolver. When the caller asks for owner-visible
   * names, a value is shown only if this returns a non-empty string; `null`
   * keeps the fixed opaque label. The default (no resolver) is fail-closed.
   */
  displayName?: (rawName: unknown, opaqueId: string, rawId: string, derivedKey?: string, boundDeptKeys?: readonly string[]) => string | null;
}


export interface OabcSnapshotReadOptions {
  /** True only for the signed-in owner on the PC (direct loopback). */
  ownerVisible?: boolean;
  /** Runs an owner-visible name through the shared free-text projection. */
  displayName?: (rawName: unknown, opaqueId: string, rawId: string, derivedKey?: string, boundDeptKeys?: readonly string[]) => string | null;
}

export interface OabcSnapshotChange {
  revision: number;
  observedAt: string;
}

export interface OabcSnapshotRemoteAccessSummary {
  /** Configured mode from `settings.json` (kept for Chunk 1B consumers). */
  mode: RemoteAccessMode;
  /** Explicit alias of `mode`; the config value is not a runtime status. */
  configuredMode: RemoteAccessMode;
  /**
   * Runtime tunnel status. `false` only when the configured mode is `off`
   * (no tunnel is expected). A configured non-off mode is `null`/`unknown`
   * because this read-only service never verifies the running tunnel.
   */
  active: boolean | null;
  runtimeStatus: 'inactive' | 'unknown';
  url: string | null;
  hostname: string | null;
  pairedDevices: number;
  canManage: boolean;
}

export interface OabcSnapshotHome {
  state: 'ready' | 'degraded';
  source: { label: string; checkedAt: string; offline: boolean };
  activeProfile: { id: string; name: string } | null;
  counts: { profiles: number; projects: number; bots: number; departments: number; devices: number };
  bots: Array<{ id: string; name: string; status: 'working' | 'waiting' }>;
  needsYou: Array<{ id: string; title: string; detail: string }>;
  quota: Array<{
    provider: string;
    status: 'unknown';
    reserveFiveHour: number;
    reserveWeekly: number;
    stopFiveHour: number;
    stopWeekly: number;
    stopMonthly: number;
    highFiveHour: number;
    /** Freshness limit the UI must apply to any Sunday reading. */
    maxCacheAgeMinutes?: number;
    /**
     * Projected live Sunday usage (percent only; pools/accounts stay opaque).
     * These fields make a readings-only change visible in the snapshot/SSE
     * revision instead of moving only the legacy `/api/quota` value.
     */
    fiveHourUsedPercent?: number | null;
    weeklyUsedPercent?: number | null;
    monthlyUsedPercent?: number | null;
    usageStatus?: 'ready' | 'high' | 'reserve' | 'stop' | 'unreadable';
    progress?: { value: number; max: number };
    label?: string;
    detail?: string;
  }>;
  backup: { status: 'unknown'; detail: string };
  warnings: string[];
}

export interface OabcSnapshotProject {
  id: string;
  machineId: string;
  projectId: string;
  profileId: string | null;
  title: string;
  detail: string;
  hasPrivateRoot: boolean;
}

export interface OabcSnapshotBot {
  id: string;
  name: string;
  agent: string;
  status: 'working' | 'waiting';
  paused: boolean;
  specialty: string | null;
}

export interface OabcSnapshotHistoryRecord {
  id: string;
  revision: number;
  resource: string;
  title: string;
  at: string;
  month: string;
  before: string;
  after: string;
}

export interface OabcSnapshot {
  schemaVersion: 1;
  revision: number;
  observedAt: string;
  source: 'live-read-only';
  home: OabcSnapshotHome;
  projects: OabcSnapshotProject[];
  bots: OabcSnapshotBot[];
  history: OabcSnapshotHistoryRecord[];
  remoteAccessSummary: OabcSnapshotRemoteAccessSummary;
  /** Read-only quota-policy summary safe to show in the preview UI. */
  quotaPolicy: {
    reserveForMode: 'main' | 'allCoordinators' | 'custom';
    reserve: { fiveHour: number; weekly: number };
    stop: { fiveHour: number; weekly: number; monthly: number };
    highFiveHour: number;
    /** True when the stored file is missing/invalid; values are fail-closed. */
    corrupt?: boolean;
    /** Stable reason the file could not be used (`invalid-json`, `unreadable`, ...). */
    error?: string;
  };
}

function readJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function monthOf(iso: string): string {
  return /^\d{4}-\d{2}/.test(iso) ? iso.slice(0, 7) : 'unknown';
}

/**
 * Explicit allowlist of generic display words that carry no identity by
 * themselves. A character-set allowlist is deliberately NOT used: a bounded
 * string such as `internal-bot-123` or `my_secret_token_123456` still matches
 * an alphabet guard, so it would echo an internal identifier or a secret.
 * Only an exact (case-insensitive) match of one of these words is returned;
 * every other untrusted value must map to a fixed generic label.
 */
const APPROVED_DISPLAY_LABELS = new Map<string, string>([
  ['assistant', 'Assistant'],
  ['bot', 'Bot'],
  ['coding', 'Coding'],
  ['default', 'Default'],
  ['design', 'Design'],
  ['devops', 'DevOps'],
  ['docs', 'Docs'],
  ['documentation', 'Documentation'],
  ['general', 'General'],
  ['operations', 'Operations'],
  ['planning', 'Planning'],
  ['profile', 'Profile'],
  ['project', 'Project'],
  ['qa', 'QA'],
  ['research', 'Research'],
  ['review', 'Review'],
  ['specialist', 'Specialist'],
  ['support', 'Support'],
  ['testing', 'Testing'],
  ['writing', 'Writing'],
]);

/**
 * Returns an approved generic label for an untrusted display value, or `null`
 * when the value is not on the explicit allowlist. Callers must map `null` to
 * their own fixed label and must never fall back to the original value.
 */
export function approvedDisplayLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized) return null;
  return APPROVED_DISPLAY_LABELS.get(normalized) ?? null;
}

/**
 * Closed, server-owned display vocabulary for public provider keys. The same
 * map feeds quota override entries and the `/api/state` option rows, so a
 * catalog label (external free text) is never echoed verbatim: a non-public
 * key, an agent slug or arbitrary text cannot cross the remote boundary through
 * a public provider's label. Anything outside this vocabulary becomes the fixed
 * `Provider` label.
 */
export const PUBLIC_PROVIDER_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
  ['anthropic', 'Anthropic'],
  ['antigravity', 'Antigravity'],
  ['azure', 'Azure'],
  ['bedrock', 'Bedrock'],
  ['claude', 'Claude'],
  ['codex', 'OpenAI Codex'],
  ['deepseek', 'DeepSeek'],
  ['default', 'Default'],
  ['gemini', 'Gemini'],
  ['google', 'Google'],
  ['groq', 'Groq'],
  ['mistral', 'Mistral'],
  ['ollama', 'Ollama'],
  ['openai', 'OpenAI'],
  ['opencode', 'OpenCode'],
  ['opencodego', 'OpenCode Go'],
  ['openrouter', 'OpenRouter'],
  ['xai', 'xAI'],
]);

export function providerDisplayLabel(value: unknown): string {
  if (typeof value !== 'string') return 'Provider';
  const normalized = value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  return PUBLIC_PROVIDER_LABELS.get(normalized) ?? approvedDisplayLabel(normalized) ?? 'Provider';
}

export function botDisplayName(value: unknown, opaqueId: string): string {
  return approvedDisplayLabel(value) ?? `Bot (${opaqueId})`;
}

function profileDisplayName(value: unknown, opaqueId: string): string {
  return approvedDisplayLabel(value) ?? `Profile (${opaqueId})`;
}

/**
 * Candidate owner-visible display name. This is a fail-closed pre-filter, not
 * the leak guard: it only lets a human-looking label through and rejects every
 * path, token, opaque id or slug-like shape, so the caller can then run the
 * value through the shared free-text projection for embedded identifiers.
 *
 * `Friday`, `Monday`, `Research` and `Owner profile` pass. A name such as
 * `internal-bot-name-xyz789`, `my_secret_token_123456`, `bot_0f144981` or
 * `C:\\Users\\owner\\bot` does not and keeps the fixed opaque label.
 */
export function safeOwnerDisplayNameCandidate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized || normalized.length > 64) return null;
  // Paths, URLs, e-mail addresses and template/expansion syntax.
  if (/[\\/]/.test(normalized)) return null;
  if (/^[A-Za-z]:/.test(normalized)) return null;
  if (/@|:\/\/|\.ts\.net|~|\$|%|\{|\}|\[|\]|`|<|>/.test(normalized)) return null;
  // Secret-shaped tokens and opaque display ids.
  if (/\b(?:sk|pk|ghp|gho|ghs|glpat|xox[abprs])[-_][A-Za-z0-9_-]{8,}/i.test(normalized)) return null;
  if (/^(?:bot|dept|agent|pool|group|provider|prof|mach|proj)_[a-f0-9]{8}$/i.test(normalized)) return null;
  // Underscores, long hex strings and hyphenated digit slugs are identifiers,
  // not display names.
  if (normalized.includes('_')) return null;
  if (/[a-f0-9]{24,}/i.test(normalized)) return null;
  if (/\d/.test(normalized) && normalized.includes('-')) return null;
  return normalized;
}

/**
 * Fixed English labels for the known departments sync warning codes. The
 * original warning strings interpolate bot names, department labels and CLI
 * error text, so they are never serialized; an unknown code still becomes a
 * fixed advisory label instead of the raw warning.
 */
const DEPARTMENT_WARNING_LABELS: Record<DepartmentsWarningCode, string> = {
  'bot-list-error': 'Orca bot list is unavailable; the cached bot list is used',
  'bot-list-cache': 'The cached Orca bot list is in use',
  'bot-not-found': 'A department bot is not in the current Orca bot list',
  'duplicate-department-key': 'A custom department was skipped because its key already exists',
};
const FALLBACK_WARNING_LABEL = 'Advisory notice';

export function departmentWarningLabel(code: DepartmentsWarningCode | undefined): string {
  return code ? DEPARTMENT_WARNING_LABELS[code] ?? FALLBACK_WARNING_LABEL : FALLBACK_WARNING_LABEL;
}

/**
 * Deterministic opaque ID for `/api/oabc/snapshot`. The raw internal value is
 * never exposed: every ID is `<prefix>_<8-char sha256>`, so bot/project/
 * machine/profile identifiers cannot be recovered or guessed from the API.
 * The mapping is stable, which keeps UI selections (`View bot`, `Projects`)
 * consistent between snapshots.
 */
export function opaqueDisplayId(value: unknown, prefix: string): string {
  const safePrefix = /^[a-z][a-z0-9]{0,11}$/.test(prefix) ? prefix : 'id';
  const raw = typeof value === 'string' ? value : '';
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${safePrefix}_${digest}`;
}

/**
 * Agents are free-form internal strings. Only a small allowlist of public
 * product names is displayed; anything else is replaced with the bounded
 * fallback so internal slugs such as `private-agent` never serialize.
 */
const PUBLIC_AGENT_LABELS = new Set([
  'claude',
  'codex',
  'gemini',
  'opencode',
  'cursor',
  'copilot',
  'aider',
  'windsurf',
  'cline',
  'continue',
  'amp',
  'goose',
]);

export function safeAgentLabel(value: unknown): string {
  if (typeof value !== 'string') return 'agent';
  const normalized = value.trim().toLowerCase();
  return PUBLIC_AGENT_LABELS.has(normalized) ? normalized : 'agent';
}

/** Canonical, credential-free origin for a Tailscale/Cloudflare URL. */
export function sanitizeRemoteUrl(raw: string | null): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname) return null;
    // Drop userinfo, query and fragment entirely; only the origin is exposed.
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Fingerprints the mutable DATA_DIR state that a snapshot exposes. It never
 * creates, renames or deletes anything: every access is a read or a stat.
 */
async function statContainedFile(root: string, file: string): Promise<Awaited<ReturnType<typeof fsp.lstat>> | null> {
  // Fingerprinting only reads metadata, so it uses `lstat`/`stat` rather than
  // holding an open read handle: on Windows an open handle blocks a concurrent
  // atomic rename of the same file. Content reads always go through
  // `openContainedFile`; a link/reparse point is rejected here before its
  // metadata is used.
  if (!(await isContainedPath(root, file))) return null;
  let linkStats: Awaited<ReturnType<typeof fsp.lstat>>;
  try {
    linkStats = await fsp.lstat(file);
  } catch {
    return null;
  }
  if (linkStats.isSymbolicLink() || !linkStats.isFile()) return null;
  const stats = await fsp.stat(file).catch(() => null);
  if (!stats || !stats.isFile()) return null;
  return stats;
}

/**
 * Fingerprints the mutable DATA_DIR state that a snapshot exposes. It never
 * creates, renames or deletes anything: every directory is enumerated through
 * `opendir` (links/reparse points are skipped) and every file is lstat/stat'ed
 * only after a fresh containment check.
 */
async function fingerprintDataDir(root: string, extraParts: readonly string[] = []): Promise<string> {
  const parts: string[] = [];
  // Guard the root and each directory BEFORE enumerating it. A DATA_DIR or
  // profiles directory that is an alias/link to somewhere else is never
  // traversed.
  if (!(await isContainedPath(root, root))) {
    return createHash('sha256').update('').digest('hex');
  }
  const rootEntries = await listContainedDirectory(root, root);
  for (const name of rootEntries.sort()) {
    if (IGNORED_ROOT_ENTRY.test(name)) continue;
    const stats = await statContainedFile(root, path.join(root, name));
    if (!stats) continue;
    parts.push(`${name}:${stats.mtimeMs}:${stats.size}`);
  }
  const profilesDir = path.join(root, 'profiles');
  if (!(await isContainedPath(root, profilesDir))) {
    return createHash('sha256').update(parts.join('\n')).digest('hex');
  }
  const profileEntries = await listContainedDirectory(root, profilesDir);
  for (const name of profileEntries.sort()) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const stats = await statContainedFile(root, path.join(root, 'profiles', name));
    if (!stats) continue;
    parts.push(`profiles/${name}:${stats.mtimeMs}:${stats.size}`);
  }
  // Source files outside DATA_DIR (Sunday options/thresholds/readings) are part
  // of the snapshot state: a readings-only write by a bot must move the
  // revision exactly like a DATA_DIR file. Only metadata is read, and every
  // path was validated against the allowed read roots by the caller.
  for (const extra of extraParts) parts.push(extra);
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

function defaultRemoteSummary(settings: Settings, pairedDevices: number): OabcSnapshotRemoteAccessSummary {
  const remote = settings.remoteAccess;
  const rawUrl = remote.mode === 'tailscale-funnel'
    ? remote.tailscaleFunnel.url || null
    : remote.mode === 'tailscale-serve'
      ? remote.tailscaleServe.url || null
      : remote.mode === 'cloudflare-tunnel'
        ? (remote.cloudflareTunnel.hostname ? `https://${remote.cloudflareTunnel.hostname}` : null)
        : null;
  const url = sanitizeRemoteUrl(rawUrl);
  return {
    mode: remote.mode,
    configuredMode: remote.mode,
    // A configured non-off mode is not proof that a tunnel is running: this
    // read-only snapshot never spawns Tailscale/Cloudflare to verify it, so the
    // runtime status is reported as unknown instead of a false `true`.
    active: remote.mode === 'off' ? false : null,
    runtimeStatus: remote.mode === 'off' ? 'inactive' : 'unknown',
    url: url || null,
    hostname: remote.mode === 'cloudflare-tunnel' ? remote.cloudflareTunnel.hostname || null : null,
    pairedDevices,
    // The snapshot is read-only and never offers a remote-access action.
    canManage: false,
  };
}

function quotaUsageFields(
  unit: QuotaUnitSnapshot | undefined,
): Pick<OabcSnapshotHome['quota'][number], 'fiveHourUsedPercent' | 'weeklyUsedPercent' | 'monthlyUsedPercent' | 'usageStatus' | 'progress' | 'label' | 'detail'> {
  if (!unit) return {};
  const fiveHour = unit.fiveHour?.usedPercent ?? null;
  const weekly = unit.weekly?.usedPercent ?? null;
  const monthly = unit.monthly?.usedPercent ?? null;
  const firstFinite = [fiveHour, weekly, monthly].find((value) => typeof value === 'number' && Number.isFinite(value)) as number | undefined;
  const labels: Record<QuotaUnitSnapshot['status'], string> = {
    ready: 'Ready',
    high: 'High usage',
    reserve: 'Reserve reached',
    stop: 'Stop reached',
    unreadable: 'Unreadable',
  };
  const percent = (value: number | null): string => (typeof value === 'number' && Number.isFinite(value) ? `${value}%` : '—');
  const fields: ReturnType<typeof quotaUsageFields> = {
    fiveHourUsedPercent: fiveHour,
    weeklyUsedPercent: weekly,
    monthlyUsedPercent: monthly,
    usageStatus: unit.status,
    label: labels[unit.status],
    detail: `5h ${percent(fiveHour)} · 7d ${percent(weekly)} · 30d ${percent(monthly)}`,
  };
  if (firstFinite !== undefined) fields.progress = { value: firstFinite, max: 100 };
  return fields;
}

function worstUsageUnit(units: readonly QuotaUnitSnapshot[]): QuotaUnitSnapshot | undefined {
  const rank = (unit: QuotaUnitSnapshot): number => {
    const statusRank: Record<QuotaUnitSnapshot['status'], number> = {
      stop: 4, reserve: 3, unreadable: 2, high: 1, ready: 0,
    };
    const percent = Math.max(
      unit.fiveHour?.usedPercent ?? -1,
      unit.weekly?.usedPercent ?? -1,
      unit.monthly?.usedPercent ?? -1,
    );
    return statusRank[unit.status] * 1000 + percent;
  };
  let worst: QuotaUnitSnapshot | undefined;
  for (const unit of units) {
    if (!worst || rank(unit) > rank(worst)) worst = unit;
  }
  return worst;
}

function quotaEntries(policy: QuotaPolicyV1, units: readonly QuotaUnitSnapshot[] = []): OabcSnapshotHome['quota'] {
  const byProvider = new Map<string, QuotaUnitSnapshot>();
  for (const unit of units) {
    const key = unit.provider.toLowerCase();
    const existing = byProvider.get(key);
    if (!existing) byProvider.set(key, unit);
  }
  const entries: OabcSnapshotHome['quota'] = [{
    provider: 'default',
    status: 'unknown',
    reserveFiveHour: policy.defaults.reserve.fiveHour,
    reserveWeekly: policy.defaults.reserve.weekly,
    stopFiveHour: policy.defaults.stop.fiveHour,
    stopWeekly: policy.defaults.stop.weekly,
    stopMonthly: policy.defaults.stop.monthly,
    highFiveHour: policy.highFiveHour,
    maxCacheAgeMinutes: policy.maxCacheAgeMinutes,
    ...quotaUsageFields(worstUsageUnit(units)),
  }];
  for (const [provider, override] of Object.entries(policy.overrides).sort(([a], [b]) => a.localeCompare(b))) {
    entries.push({
      provider: providerDisplayLabel(provider),
      status: 'unknown',
      reserveFiveHour: override.reserve?.fiveHour ?? policy.defaults.reserve.fiveHour,
      reserveWeekly: override.reserve?.weekly ?? policy.defaults.reserve.weekly,
      stopFiveHour: override.stop?.fiveHour ?? policy.defaults.stop.fiveHour,
      stopWeekly: override.stop?.weekly ?? policy.defaults.stop.weekly,
      stopMonthly: override.stop?.monthly ?? policy.defaults.stop.monthly,
      highFiveHour: override.highFiveHour ?? policy.highFiveHour,
      maxCacheAgeMinutes: policy.maxCacheAgeMinutes,
      ...quotaUsageFields(byProvider.get(provider.normalize('NFKC').trim().toLowerCase())),
    });
  }
  return entries;
}

function activeProfileSummary(
  active: ActiveProfile | null,
  visibleName?: string | null,
): OabcSnapshotHome['activeProfile'] {
  if (!active) return null;
  const id = opaqueDisplayId(active.id, 'prof');
  const name = visibleName && visibleName !== active.id ? visibleName : profileDisplayName(active.name, id);
  return {
    id,
    name,
  };
}

/** The per-server live-read service; one instance owns one DATA_DIR revision. */
export class OabcLiveReadService {
  private readonly store: Store;
  private readonly cliRunner?: CliRunner;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly listeners = new Set<(change: OabcSnapshotChange) => void>();
  private readonly streams = new Map<ServerResponse, LiveStream>();
  private readonly maxStreams: number;
  private readonly maxStreamsPerIdentity: number;
  private readonly pruneMs: number;
  private readonly identityValidator?: (identity: string, nowMs: number) => Promise<boolean>;
  private readonly identityValidatorSync?: (identity: string, nowMs: number) => boolean;
  private readonly displayName?: (rawName: unknown, opaqueId: string, rawId: string, derivedKey?: string, boundDeptKeys?: readonly string[]) => string | null;
  private revision = 1;
  private observedAt: string;
  private fingerprint: string | null = null;
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private refreshing: Promise<boolean> | null = null;
  private started = false;
  /** True from `stop()` until the next `start()`; rejects racing registrations. */
  private stopping = false;
  /** Bumped by every `start()`/`stop()` so a stale initialization can bail. */
  private lifecycleEpoch = 0;

  constructor(store: Store, options: OabcLiveReadOptions = {}) {
    this.store = store;
    this.cliRunner = options.cliRunner;
    this.now = options.now ?? (() => Date.now());
    this.pollMs = options.pollMs ?? 1_000;
    this.maxStreams = options.maxStreams ?? DEFAULT_MAX_STREAMS;
    this.maxStreamsPerIdentity = options.maxStreamsPerIdentity ?? DEFAULT_MAX_STREAMS_PER_IDENTITY;
    this.pruneMs = options.pruneMs ?? DEFAULT_PRUNE_MS;
    this.identityValidator = options.identityValidator;
    this.identityValidatorSync = options.identityValidatorSync;
    this.displayName = options.displayName;
    this.observedAt = new Date(this.now()).toISOString();
  }

  /**
   * Metadata fingerprint of the external source files the snapshot reflects.
   * A Sunday readings-only update must move the revision, so these files are
   * hashed with the same `mtime+size` shape as the DATA_DIR files. A source
   * that is missing or outside the allowed read roots contributes nothing and
   * never widens the read surface.
   */
  private async sourceFingerprintParts(): Promise<string[]> {
    let settings: Settings;
    try {
      settings = await this.store.getSettings();
    } catch {
      return [];
    }
    const roots = getAllowedReadRoots(this.store.root);
    const candidates: Array<[string, string]> = [
      ['optionsPath', settings.optionsPath],
      ['sundayThresholdsPath', settings.sundayThresholdsPath],
      ['sundayLatestReadingPath', settings.sundayLatestReadingPath],
    ];
    const parts: string[] = [];
    for (const [name, candidate] of candidates) {
      if (!candidate) continue;
      try {
        const file = validateAllowedReadPath(candidate, roots);
        const linkStats = await fsp.lstat(file);
        if (linkStats.isSymbolicLink() || !linkStats.isFile()) continue;
        const stats = await fsp.stat(file);
        if (!stats.isFile()) continue;
        parts.push(`source/${name}:${stats.mtimeMs}:${stats.size}`);
      } catch {
        // An unreadable/missing source contributes no part.
      }
    }
    return parts;
  }

  private async currentFingerprint(): Promise<string> {
    return fingerprintDataDir(this.store.root, await this.sourceFingerprintParts());
  }

  /** Captures the baseline fingerprint and starts change watching. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    const epoch = ++this.lifecycleEpoch;
    const fingerprint = await this.currentFingerprint();
    // `stop()` (or a newer `start()`) may have run while the baseline fingerprint
    // was being read. Never install a watcher/timer for a superseded start.
    if (epoch !== this.lifecycleEpoch) return;
    // Alias/link roots are rejected: never install a recursive watcher that
    // would follow a reparse point outside DATA_DIR.
    if (!(await isContainedPath(this.store.root, this.store.root))) {
      this.started = false;
      return;
    }
    this.fingerprint = fingerprint;
    try {
      // The recursive watcher also covers `profiles`; never start it when that
      // directory is a link/junction (even one resolving inside the root).
      if (!(await isContainedPath(this.store.root, path.join(this.store.root, 'profiles')))) {
        this.watcher = null;
      } else {
        this.watcher = watch(this.store.root, { recursive: true }, () => {
          void this.refresh();
        });
        this.watcher.on('error', () => {
          this.watcher?.close();
          this.watcher = null;
        });
        // A watcher must never keep the process alive on its own.
        this.watcher.unref?.();
      }
    } catch {
      this.watcher = null;
    }
    if (this.pollMs > 0) {
      this.timer = setInterval(() => {
        void this.refresh();
      }, this.pollMs);
      this.timer.unref?.();
    }
    if (this.pruneMs > 0) {
      this.pruneTimer = setInterval(() => {
        void this.pruneStreams();
      }, this.pruneMs);
      this.pruneTimer.unref?.();
    }
  }

  /** Ends watchers, timers and every open SSE stream (server shutdown). */
  stop(): void {
    this.started = false;
    this.stopping = true;
    // Invalidate an in-flight `start()` so it cannot install resources after
    // shutdown has already begun.
    this.lifecycleEpoch += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // already closed
      }
      this.watcher = null;
    }
    for (const stream of [...this.streams.values()]) {
      this.dropStream(stream, false);
    }
    this.streams.clear();
    this.listeners.clear();
  }

  /**
   * Re-reads the DATA_DIR fingerprint and bumps the revision when it changed.
   * Concurrent callers share one scan. Returns true when the revision moved.
   */
  refresh(): Promise<boolean> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        const next = await this.currentFingerprint();
        if (this.fingerprint === null) {
          this.fingerprint = next;
          return false;
        }
        if (next === this.fingerprint) return false;
        this.fingerprint = next;
        this.revision += 1;
        this.observedAt = new Date(this.now()).toISOString();
        const change: OabcSnapshotChange = { revision: this.revision, observedAt: this.observedAt };
        for (const listener of [...this.listeners]) {
          try {
            listener(change);
          } catch {
            // a broken subscriber must not break the writer
          }
        }
        return true;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  currentRevision(): number {
    return this.revision;
  }

  currentObservedAt(): string {
    return this.observedAt;
  }

  subscribe(listener: (change: OabcSnapshotChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** True while the service can register a new SSE stream. */
  acceptingStreams(): boolean {
    return this.started && !this.stopping;
  }

  /**
   * Registers an SSE response under its auth identity. Returns `null` when the
   * service is stopping or either the global / per-identity cap is reached, so
   * the caller can answer 503 before writing SSE headers.
   */
  attachStream(res: ServerResponse, identity: string = 'unknown'): (() => void) | null {
    if (!this.acceptingStreams()) return null;
    if (this.streams.size >= this.maxStreams) return null;
    let sameIdentity = 0;
    for (const stream of this.streams.values()) {
      if (stream.identity === identity) sameIdentity += 1;
    }
    if (sameIdentity >= this.maxStreamsPerIdentity) return null;
    const stream: LiveStream = {
      res,
      identity,
      blocked: false,
      blockedTimer: null,
      drainListener: null,
    };
    this.streams.set(res, stream);
    return () => this.removeStream(res);
  }

  private removeStream(res: ServerResponse): void {
    const stream = this.streams.get(res);
    if (!stream) return;
    if (stream.blockedTimer) clearTimeout(stream.blockedTimer);
    if (stream.drainListener) res.off('drain', stream.drainListener);
    this.streams.delete(res);
  }

  private dropStream(stream: LiveStream, destroy: boolean): void {
    this.removeStream(stream.res);
    try {
      if (!stream.res.writableEnded) stream.res.end();
    } catch {
      // already gone
    }
    if (destroy) {
      try {
        stream.res.destroy?.();
      } catch {
        // already destroyed
      }
    }
  }

  /** Ends and removes every stream whose identity matches the predicate. */
  closeStreamsMatching(predicate: (identity: string) => boolean): number {
    let closed = 0;
    for (const stream of [...this.streams.values()]) {
      if (!predicate(stream.identity)) continue;
      this.dropStream(stream, true);
      closed += 1;
    }
    return closed;
  }

  /** Closes SSE streams for one password session, or every password session. */
  closeSessionStreams(token?: string): number {
    if (typeof token === 'string' && token) {
      const identity = sessionStreamIdentity(token);
      return this.closeStreamsMatching((value) => value === identity);
    }
    return this.closeStreamsMatching((value) => value.startsWith('session:'));
  }

  /** Closes every password-session stream except the caller's current token. */
  closeSessionStreamsExcept(token?: string): number {
    const keep = typeof token === 'string' && token ? sessionStreamIdentity(token) : null;
    return this.closeStreamsMatching((value) => value.startsWith('session:') && value !== keep);
  }

  /** Closes SSE streams for one paired device, or every paired device. */
  closeDeviceStreams(deviceId?: string): number {
    if (typeof deviceId === 'string' && deviceId) {
      const identity = deviceStreamIdentity(deviceId);
      return this.closeStreamsMatching((value) => value === identity);
    }
    return this.closeStreamsMatching((value) => value.startsWith('device:'));
  }

  /** Closes PC auto-login streams after the password requirement turns ON. */
  closeLoopbackBypassStreams(): number {
    return this.closeStreamsMatching((value) => value === LOOPBACK_BYPASS_STREAM_IDENTITY);
  }

  /**
   * Per-frame credential gate. Returns false (and fails closed) when a truthy
   * synchronous validator rejects the stream identity at the current clock.
   */
  private streamIdentityValid(stream: LiveStream): boolean {
    if (!this.identityValidatorSync) return true;
    try {
      return this.identityValidatorSync(stream.identity, this.now()) !== false;
    } catch {
      return false;
    }
  }

  /**
   * Writes one SSE frame, applying backpressure: a stalled consumer stops
   * receiving frames and is closed if its socket never drains. Before any byte
   * is written the stream's session/device credential is re-checked, so an
   * expired/revoked stream receives no further frame even before the prune
   * timer runs.
   */
  writeStream(res: ServerResponse, payload: string): boolean {
    const stream = this.streams.get(res);
    if (!stream) return false;
    if (!this.streamIdentityValid(stream)) {
      this.dropStream(stream, true);
      return false;
    }
    if (stream.blocked) return false;
    if (res.writableEnded || res.destroyed) {
      this.dropStream(stream, true);
      return false;
    }
    let writable = false;
    try {
      writable = res.write(payload);
    } catch {
      this.dropStream(stream, true);
      return false;
    }
    if (!writable) {
      stream.blocked = true;
      stream.drainListener = () => {
        stream.blocked = false;
        if (stream.blockedTimer) clearTimeout(stream.blockedTimer);
        stream.blockedTimer = null;
        stream.drainListener = null;
      };
      res.once('drain', stream.drainListener);
      stream.blockedTimer = setTimeout(() => {
        this.dropStream(stream, true);
      }, STREAM_BACKPRESSURE_MS);
      stream.blockedTimer.unref?.();
    }
    return true;
  }

  /** Ends streams whose session expired or whose device pass was revoked. */
  async pruneStreams(): Promise<number> {
    if (!this.identityValidator || this.stopping) return 0;
    const nowMs = this.now();
    let closed = 0;
    for (const stream of [...this.streams.values()]) {
      let valid = true;
      try {
        valid = await this.identityValidator(stream.identity, nowMs);
      } catch {
        // A broken validator must not kill live streams.
        valid = true;
      }
      if (valid) continue;
      this.dropStream(stream, true);
      closed += 1;
    }
    return closed;
  }

  /** Reads the full live snapshot; checks for a change first. */
  async readSnapshot(options: OabcSnapshotReadOptions = {}): Promise<OabcSnapshot> {
    await this.refresh();
    // A scan already in flight when the caller arrived may predate a write that
    // landed just before the request. A second serialized scan closes that
    // window without changing the revision when nothing moved.
    await this.refresh();
    const observedAt = this.observedAt;
    const settings = await this.store.getSettings();
    const [profiles, active, bindings, quotaPolicy, devices] = await Promise.all([
      this.store.listProfiles().catch(() => [] as Profile[]),
      this.store.activeProfile().catch(() => null),
      this.store.readProjectBindings(),
      this.store.readQuotaPolicy(),
      Promise.resolve(this.store.listPairedDevices()),
    ]);
    const departments = await this.readDepartments(settings);
    const bots = departments.bots;
    // P3-11/F1: the department keys each bot is bound to. A Sunday or custom
    // department and a profile-stored department both name their bot; a
    // discovered key is derived from the bot name. Only these own keys may
    // excuse a display name that equals its key.
    const ownDepartmentKeys = new Map<string, Set<string>>();
    const addBinding = (botName: unknown, key: string): void => {
      if (typeof botName !== 'string' || !botName.trim() || !key) return;
      const normalized = botName.normalize('NFKC').trim().toLowerCase();
      const keys = ownDepartmentKeys.get(normalized) ?? new Set<string>();
      keys.add(key);
      ownDepartmentKeys.set(normalized, keys);
    };
    for (const record of departments.sync.departments) addBinding(record.bot, record.key);
    for (const profile of [...profiles, active]) {
      for (const [key, department] of Object.entries(profile?.departments ?? {})) {
        const entry = department as unknown as Record<string, unknown> | null;
        addBinding(entry?.botName, key);
        addBinding(entry?.bot, key);
      }
    }
    const remoteAccessSummary = defaultRemoteSummary(settings, devices.length);
    const policy = quotaPolicy.policy ?? invalidQuotaPolicyFallback();
    // Projected live Sunday usage. This is the only reason the readings file is
    // part of the fingerprint: a readings-only write now moves the revision and
    // the new opaque percentages arrive with the next snapshot/SSE fetch.
    let quotaUnits: QuotaUnitSnapshot[] = [];
    try {
      const quota = await getQuotaSnapshot(settings, {
        cliRunner: this.cliRunner,
        pathValidator: (candidate) => validateAllowedReadPath(candidate, getAllowedReadRoots(this.store.root)),
        policy,
      });
      quotaUnits = quota.units;
    } catch {
      // An unreadable quota source never removes the snapshot.
    }
    const history = await this.readHistory(quotaPolicy.revision, quotaPolicy.updatedAt, bindings.revision);
    const needsYou: OabcSnapshotHome['needsYou'] = [];
    if (bindings.corrupt) {
      needsYou.push({ id: 'project-bindings-corrupt', title: 'project-bindings.json needs attention', detail: 'The project bindings file could not be read and was left untouched.' });
    }
    if (quotaPolicy.corrupt) {
      needsYou.push({ id: 'quota-policy-corrupt', title: 'quota-policy.json needs attention', detail: 'The quota policy file could not be read and was left untouched.' });
    }
    const warningCount = Math.max(departments.sync.warnings.length, departments.sync.warningCodes.length);
    const safeWarnings = Array.from({ length: warningCount }, (_unused, index) =>
      departmentWarningLabel(departments.sync.warningCodes[index]));
    safeWarnings.forEach((warning, index) => {
      needsYou.push({
        id: `departments-warning-${index + 1}`,
        title: 'Departments',
        detail: warning,
      });
    });
    const ownerVisible = options.ownerVisible === true;
    const resolveDisplayName = (
      rawName: unknown,
      id: string,
      rawId: string,
      derivedKey?: string,
      boundDeptKeys?: readonly string[],
    ): string | null => {
      if (!ownerVisible) return null;
      const resolver = options.displayName ?? this.displayName;
      if (!resolver) return null;
      try {
        const resolved = resolver(rawName, id, rawId, derivedKey, boundDeptKeys);
        return typeof resolved === 'string' && resolved ? resolved : null;
      } catch {
        return null;
      }
    };
    const safeBots = bots.map((bot) => {
      const id = opaqueDisplayId(bot.id, 'bot');
      // P3-11: a department key derived from the bot's own name, or the key of
      // the department it is bound to, is not a leak for the PC owner.
      const boundDeptKeys = Array.from(
        ownDepartmentKeys.get(bot.name.normalize('NFKC').trim().toLowerCase()) ?? [],
      );
      const visible = resolveDisplayName(bot.name, id, bot.id, departmentKey(bot.name), boundDeptKeys);
      return {
        id,
        name: visible && visible !== bot.id ? visible : botDisplayName(bot.name, id),
        agent: safeAgentLabel(bot.agent),
        status: (bot.paused ? 'waiting' : 'working') as 'working' | 'waiting',
        paused: bot.paused,
        specialty: bot.specialty ? (approvedDisplayLabel(bot.specialty) ?? 'Configured specialty') : null,
      };
    });

    return {
      schemaVersion: OABC_SNAPSHOT_SCHEMA_VERSION,
      revision: this.revision,
      observedAt,
      source: OABC_SNAPSHOT_SOURCE,
      home: {
        state: 'ready',
        source: { label: 'Orca Console', checkedAt: observedAt, offline: remoteAccessSummary.mode === 'off' },
        activeProfile: activeProfileSummary(active, active ? resolveDisplayName(active.name, opaqueDisplayId(active.id, 'prof'), active.id) : null),
        counts: {
          profiles: profiles.length,
          projects: bindings.bindings.length,
          bots: bots.length,
          departments: departments.sync.departments.length,
          devices: devices.length,
        },
        bots: safeBots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          status: bot.status,
        })),
        needsYou,
        quota: quotaEntries(policy, quotaUnits),
        backup: { status: 'unknown', detail: 'Local backup status is not exposed by the read-only snapshot.' },
        warnings: safeWarnings,
      },
      projects: bindings.bindings.map((binding) => {
        const machineId = opaqueDisplayId(binding.machineId, 'mach');
        const projectId = opaqueDisplayId(binding.projectId, 'proj');
        return {
          id: `${machineId}--${projectId}`,
          machineId,
          projectId,
          profileId: binding.profileId === null ? null : opaqueDisplayId(binding.profileId, 'prof'),
          title: `Project ${projectId}`,
          detail: `Orca project - ${machineId}`,
          hasPrivateRoot: binding.privateRoot !== undefined,
        };
      }),
      bots: safeBots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        agent: bot.agent,
        status: bot.status,
        paused: bot.paused,
        specialty: bot.specialty,
      })),
      history,
      remoteAccessSummary,
      quotaPolicy: {
        reserveForMode: policy.reserveFor.mode,
        reserve: {
          fiveHour: policy.defaults.reserve.fiveHour,
          weekly: policy.defaults.reserve.weekly,
        },
        stop: {
          fiveHour: policy.defaults.stop.fiveHour,
          weekly: policy.defaults.stop.weekly,
          monthly: policy.defaults.stop.monthly,
        },
        highFiveHour: policy.highFiveHour,
        ...(quotaPolicy.corrupt ? { corrupt: true, ...(quotaPolicy.error ? { error: quotaPolicy.error } : {}) } : {}),
      },
    };
  }

  private async loadDepartmentsConfigFile(): Promise<DepartmentsConfig> {
    try {
      const file = path.join(this.store.root, DEPARTMENTS_CONFIG_FILE);
      const text = await readContainedFile(this.store.root, file);
      return normalizeDepartmentsConfig(JSON.parse(text));
    } catch {
      return emptyDepartmentsConfig();
    }
  }

  private async readSundayDepartments(settings: Settings): Promise<SundayDepartmentsFile | null> {
    if (!settings.optionsPath) return null;
    try {
      const file = validateAllowedReadPath(settings.optionsPath, getAllowedReadRoots(this.store.root));
      const record = readJsonRecord(await fsp.readFile(file, 'utf8'));
      if (!record) return null;
      const departments = record.departments;
      if (!departments || typeof departments !== 'object' || Array.isArray(departments)) return null;
      return { departments: departments as SundayDepartmentsFile['departments'] };
    } catch {
      return null;
    }
  }

  private async readDepartments(
    settings: Settings,
  ): Promise<{ config: DepartmentsConfig; sync: DepartmentsSyncResult; bots: DiscoveredBot[] }> {
    const config = await this.loadDepartmentsConfigFile();
    const sunday = await this.readSundayDepartments(settings);
    let bots: DiscoveredBot[] = [];
    let botListError: string | undefined;
    try {
      bots = await listBots(this.cliRunner);
    } catch {
      botListError = 'orca bot list is unavailable; the cached discovery list is used';
      bots = config.discoveredBotsCache?.bots ?? [];
    }
    const sync = syncDepartments({ bots, sunday, config, botListError, nowMs: this.now() });
    return { config, sync, bots };
  }

  private async fileMtimeIso(file: string): Promise<string | null> {
    const handle = await openContainedFile(this.store.root, file).catch(() => null);
    if (!handle) return null;
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      return new Date(stats.mtimeMs).toISOString();
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async readHistory(
    quotaRevision: number,
    quotaUpdatedAt: string | null,
    bindingsRevision: number,
  ): Promise<OabcSnapshotHistoryRecord[]> {
    const records: OabcSnapshotHistoryRecord[] = [];
    const root = this.store.root;
    if (quotaRevision > 0) {
      const at = quotaUpdatedAt ?? (await this.fileMtimeIso(path.join(root, 'quota-policy.json'))) ?? this.observedAt;
      records.push({
        id: `quota-policy-${quotaRevision}`,
        revision: quotaRevision,
        resource: 'quota-policy.json',
        title: `Quota policy · revision ${quotaRevision}`,
        at,
        month: monthOf(at),
        before: 'previous quota policy',
        after: `revision ${quotaRevision}`,
      });
    }
    if (bindingsRevision > 0) {
      const at = (await this.fileMtimeIso(path.join(root, 'project-bindings.json'))) ?? this.observedAt;
      records.push({
        id: `project-bindings-${bindingsRevision}`,
        revision: bindingsRevision,
        resource: 'project-bindings.json',
        title: `Project bindings · revision ${bindingsRevision}`,
        at,
        month: monthOf(at),
        before: 'previous bindings',
        after: `revision ${bindingsRevision}`,
      });
    }
    const departmentsAt = await this.fileMtimeIso(path.join(root, DEPARTMENTS_CONFIG_FILE));
    if (departmentsAt) {
      records.push({
        id: 'departments-config',
        revision: 1,
        resource: DEPARTMENTS_CONFIG_FILE,
        title: 'Departments configuration saved',
        at: departmentsAt,
        month: monthOf(departmentsAt),
        before: 'previous departments',
        after: 'current departments',
      });
    }
    const activeAt = await this.fileMtimeIso(path.join(root, 'active-profile.json'));
    if (activeAt) {
      records.push({
        id: 'active-profile',
        revision: 1,
        resource: 'active-profile.json',
        title: 'Active profile changed',
        at: activeAt,
        month: monthOf(activeAt),
        before: 'previous active profile',
        after: 'current active profile',
      });
    }
    return records
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_HISTORY_RECORDS);
  }
}

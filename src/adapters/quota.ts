// W2 · Dynamic quota.
// Reads Sunday's `thresholds.json` and `readings/latest.json` read-only
// (through the allowed-root path guard) and evaluates each quota unit against
// those thresholds. No threshold number is hardcoded: the file is the only
// source of truth. When the latest reading is missing or stale the adapter
// falls back to `orca account list --json` (cached for 60s).

import { createHash } from 'node:crypto';
import { closeSync, openSync, promises as fs, readSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Settings, SundayThresholds } from '../types';
import { getAllowedReadRoots, validateAllowedReadPath } from '../policy';
import {
  DEFAULT_QUOTA_POLICY,
  type QuotaPolicyV1,
} from '../quota-policy';
import {
  defaultCliRunner,
  listAccountQuota,
  parseCliJson,
  type CliQuotaUnit,
  type CliQuotaWindow,
  type CliRunner,
} from './orca-cli';

export interface QuotaWindowReading {
  usedPercent: number;
  resetsAt: number | null;
  windowMinutes: number;
}

export type QuotaProvider = 'claude' | 'codex' | 'opencodeGo' | 'antigravity';

export interface QuotaUnitSnapshot {
  provider: QuotaProvider;
  pool: string | null;
  status: 'ready' | 'high' | 'reserve' | 'stop' | 'unreadable';
  critical: boolean;
  /** true when the coordinator provider reached the reserve gate. */
  workerBlockedByReserve: boolean;
  fiveHour: QuotaWindowReading | null;
  weekly: QuotaWindowReading | null;
  /** null when the provider has no monthly window (never treated as 0%). */
  monthly: QuotaWindowReading | null;
  /** True when the account that owns the reading could not be confirmed. */
  accountMismatch?: boolean;
  /** Stable policy warning flags surfaced to the UI/auto-pick (2.1–2.3). */
  warnings?: string[];
}

export interface QuotaSnapshot {
  source: 'sunday-file' | 'orca-cli' | 'unavailable';
  fetchedAt: string;
  stale: boolean;
  thresholdsLoaded: boolean;
  thresholds: SundayThresholds | null;
  error?: string;
  /** Stable code so a client can localize EN/TH without echoing Thai text. */
  errorCode?: 'thresholds-unreadable' | 'reading-stale';
  units: QuotaUnitSnapshot[];
  /** Age of Sunday's `latest.json` reading in minutes (null when unavailable). */
  cacheAgeMinutes?: number | null;
  /** Configured freshness limit; null when the thresholds file is unreadable. */
  maxCacheAgeMinutes?: number | null;
  /** True when a Sunday reading existed but was older than the limit. */
  latestReadingStale?: boolean;
}

export interface QuotaOptions {
  forceRefresh?: boolean;
  cliRunner?: CliRunner;
  pathValidator?: (path: string) => string;
  /** When supplied, units are annotated with policy warnings (2.1–2.3). */
  policy?: QuotaPolicyV1;
  /** Providers that keep coordinator reserve (2.3 avoidance). */
  reserveProviders?: readonly string[];
}

/** Default guard: W1's allowed-root validation rooted at `~/.orca` and DATA_DIR. */
function defaultPathValidator(value: string): string {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve('data');
  return validateAllowedReadPath(value, getAllowedReadRoots(dataDir));
}

export const SUPPORTED_PROVIDERS: QuotaProvider[] = ['claude', 'codex', 'opencodeGo', 'antigravity'];

/** A window at (or above) 100% is exhausted by definition. */
export const EXHAUSTED_PERCENT = 100;
export const CLI_QUOTA_CACHE_MS = 60_000;

let cliQuotaCache: { at: number; units: CliQuotaUnit[] } | null = null;

/** Clears the 60s `orca account list` cache (used by manual refresh and tests). */
export function resetQuotaCliCache(): void {
  cliQuotaCache = null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeThresholds(raw: unknown): SundayThresholds | null {
  const record = asRecord(raw);
  if (!record) return null;
  // Sunday's `thresholds.json` nests gates; `latest.json` flattens them under `thresholds`.
  const gatesRecord = asRecord(record.gates);
  const stop = asRecord(gatesRecord?.stop) ?? asRecord(record.stop);
  const reserve = asRecord(gatesRecord?.reserve) ?? asRecord(record.reserve);
  const highFiveHour = asNumber(gatesRecord?.highFiveHour) ?? asNumber(record.highFiveHour);
  const fiveHourStop = asNumber(stop?.fiveHour);
  const weeklyStop = asNumber(stop?.weekly);
  const monthlyStop = asNumber(stop?.monthly);
  const fiveHourReserve = asNumber(reserve?.fiveHour);
  const weeklyReserve = asNumber(reserve?.weekly);
  const reserveProvider = asString(record.reserveProvider).trim();
  const maxCacheAgeMinutes = asNumber(record.maxCacheAgeMinutes);
  if (
    fiveHourStop === null ||
    weeklyStop === null ||
    monthlyStop === null ||
    fiveHourReserve === null ||
    weeklyReserve === null ||
    highFiveHour === null ||
    !reserveProvider ||
    maxCacheAgeMinutes === null
  ) {
    return null;
  }
  const poolsRecord = asRecord(record.antigravityPools) ?? {};
  const antigravityPools: Record<string, string> = {};
  for (const [pool, group] of Object.entries(poolsRecord)) {
    if (typeof group === 'string' && group.trim()) antigravityPools[pool] = group;
  }
  const thresholds: SundayThresholds & { gates: SundayThresholds['gates'] & { stop: { exhausted?: number } } } = {
    version: asNumber(record.version) ?? 1,
    reserveProvider,
    gates: {
      stop: { fiveHour: fiveHourStop, weekly: weeklyStop, monthly: monthlyStop },
      reserve: { fiveHour: fiveHourReserve, weekly: weeklyReserve },
      highFiveHour,
    },
    maxCacheAgeMinutes,
    antigravityPools,
    zeroPercentWithoutResetIsUnknown: record.zeroPercentWithoutResetIsUnknown !== false,
  };
  // `gates.stop.exhausted` is present in Sunday's real file; keep it when valid.
  const exhausted = asNumber(stop?.exhausted);
  if (exhausted !== null) {
    (thresholds.gates.stop as { exhausted?: number }).exhausted = exhausted;
  }
  return thresholds;
}

/**
 * Hard ceiling for the two files Sunday writes for the quota adapter
 * (`thresholds.json` and `readings/latest.json`). Measured on the owner
 * machine, the real files are about 2,687 bytes (thresholds.json) and
 * 26,325 bytes (readings/latest.json), i.e. roughly 390x and 40x headroom
 * below 1 MiB; the shapes used by the test suite are synthetic and smaller
 * (about 0.4 KiB and 1.6 KiB). The cap keeps a hostile or accidentally huge
 * file from ever being loaded whole.
 */
export const SUNDAY_FILE_MAX_BYTES = 1024 * 1024;

/** Synchronous bounded read: at most `maxBytes` are decoded, null when larger. */
export function readBoundedSync(
  file: string,
  maxBytes: number = SUNDAY_FILE_MAX_BYTES,
  read: (
    fd: number,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ) => number = readSync,
): string | null {
  const fd = openSync(file, 'r');
  try {
    // One extra byte is the over-cap sentinel: it is read but never decoded.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const bytesRead = read(fd, buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total > maxBytes ? null : buffer.subarray(0, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Async bounded read: at most `maxBytes` are decoded, null when larger. Reading
 * through the handle (never `fs.readFile`) means a file that keeps growing
 * after `open` still cannot be loaded whole: the read stops at cap + 1 bytes.
 */
export async function readBounded(
  file: string,
  maxBytes: number = SUNDAY_FILE_MAX_BYTES,
  read: (
    handle: FileHandle,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ) => Promise<{ bytesRead: number }> = (handle, buffer, offset, length, position) =>
    handle.read(buffer, offset, length, position),
): Promise<string | null> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const { bytesRead } = await read(handle, buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return total > maxBytes ? null : buffer.subarray(0, total).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Reads `settings.sundayThresholdsPath` through the allowed-root guard.
 * Returns null when the file is missing, unreadable, malformed or larger than
 * `SUNDAY_FILE_MAX_BYTES` — callers must not substitute hardcoded fallback
 * values, and a partial file is never parsed.
 */
export function loadSundayThresholds(
  settings: Settings,
  pathValidator: (path: string) => string = defaultPathValidator,
): SundayThresholds | null {
  try {
    const file = pathValidator(settings.sundayThresholdsPath);
    const contents = readBoundedSync(file);
    return contents === null ? null : normalizeThresholds(JSON.parse(contents));
  } catch {
    return null;
  }
}


function toWindow(value: unknown): QuotaWindowReading | null {
  const record = asRecord(value);
  if (!record) return null;
  const usedPercent = asNumber(record.usedPercent);
  if (usedPercent === null) return null;
  const resetsAt = asNumber(record.resetsAt);
  return {
    usedPercent,
    resetsAt: resetsAt !== null && resetsAt > 0 ? resetsAt : null,
    windowMinutes: asNumber(record.windowMinutes) ?? 0,
  };
}

interface RawUnit {
  provider: QuotaProvider;
  pool: string | null;
  fiveHour: QuotaWindowReading | null;
  weekly: QuotaWindowReading | null;
  monthly: QuotaWindowReading | null;
  error: string | null;
  /** The reading belongs to an account that does not match the active one. */
  accountMismatch?: boolean;
}

function exhaustedValue(thresholds: SundayThresholds): number {
  const value = asNumber((thresholds.gates.stop as { exhausted?: number }).exhausted);
  return value === null ? EXHAUSTED_PERCENT : Math.min(value, EXHAUSTED_PERCENT);
}

/**
 * Classifies one unit exactly per the design: stop for any provider,
 * reserve only for the reserve provider, high/ready otherwise, unreadable
 * when the reading is missing or a 0% window has no reset time.
 */
export function evaluateQuotaUnit(
  unit: RawUnit,
  thresholds: SundayThresholds,
  reserveProviders?: readonly string[],
): QuotaUnitSnapshot {
  const windows = [unit.fiveHour, unit.weekly, unit.monthly].filter(
    (window): window is QuotaWindowReading => window !== null,
  );
  const base = {
    provider: unit.provider,
    pool: unit.pool,
    fiveHour: unit.fiveHour,
    weekly: unit.weekly,
    monthly: unit.monthly,
  };
  // Account mismatch (2.2) is an unreadable reading: the numbers exist but do
  // not belong to the account the console is using, so they must never decide
  // a quota gate.
  if (unit.accountMismatch) {
    return {
      ...base,
      status: 'unreadable',
      critical: false,
      workerBlockedByReserve: false,
      accountMismatch: true,
    };
  }
  if (unit.error || windows.length === 0) {
    return { ...base, status: 'unreadable', critical: false, workerBlockedByReserve: false };
  }
  // The mandatory stop gate runs on every usable window first: a known
  // exhausted window must stop all use even if another window looks unknown.
  const stop = thresholds.gates.stop;
  const exhausted = exhaustedValue(thresholds);
  const atStop =
    (unit.fiveHour !== null && unit.fiveHour.usedPercent >= stop.fiveHour) ||
    (unit.weekly !== null && unit.weekly.usedPercent >= stop.weekly) ||
    (unit.monthly !== null && unit.monthly.usedPercent >= stop.monthly) ||
    windows.some((window) => window.usedPercent >= exhausted) ||
    windows.some((window) => window.usedPercent >= EXHAUSTED_PERCENT);
  if (atStop) {
    return { ...base, status: 'stop', critical: true, workerBlockedByReserve: false };
  }
  // Only after the stop gate: a 0% window without a reset time is an unknown
  // reading, not a real 0%.
  const suspiciousZero =
    thresholds.zeroPercentWithoutResetIsUnknown &&
    windows.some((window) => window.usedPercent === 0 && window.resetsAt === null);
  if (suspiciousZero) {
    return { ...base, status: 'unreadable', critical: false, workerBlockedByReserve: false };
  }
  const reserve = thresholds.gates.reserve;
  // An explicitly supplied set (even an intentionally empty custom selection)
  // is authoritative. Only a caller that omits the set at all falls back to the
  // legacy single `reserveProvider` value.
  const reserveSet = reserveProviders === undefined
    ? new Set([thresholds.reserveProvider])
    : new Set(reserveProviders);
  const atReserve =
    reserveSet.has(unit.provider) &&
    ((unit.fiveHour !== null && unit.fiveHour.usedPercent >= reserve.fiveHour) ||
      (unit.weekly !== null && unit.weekly.usedPercent >= reserve.weekly));
  if (atReserve) {
    return { ...base, status: 'reserve', critical: false, workerBlockedByReserve: true };
  }
  const high = unit.fiveHour !== null && unit.fiveHour.usedPercent >= thresholds.gates.highFiveHour;
  return { ...base, status: high ? 'high' : 'ready', critical: false, workerBlockedByReserve: false };
}

function supportedProvider(value: unknown): QuotaProvider | null {
  const key = asString(value);
  if (key === 'opencodeGo' || key === 'opencode-go') return 'opencodeGo';
  return key === 'claude' || key === 'codex' || key === 'antigravity' ? key : null;
}

interface LatestFile {
  units: RawUnit[];
  runAt: number | null;
}

function parseLatestFile(payload: unknown, thresholds: SundayThresholds): LatestFile | null {
  const record = asRecord(payload);
  if (!record) return null;
  const providers = Array.isArray(record.providers) ? record.providers : [];
  const units: RawUnit[] = [];
  for (const rawProvider of providers) {
    const provider = asRecord(rawProvider);
    if (!provider) continue;
    const providerId = supportedProvider(provider.key ?? provider.provider);
    if (!providerId) continue;
    const errorText = asString(provider.errorRaw);
    // Sunday records the result of its own accounts.json identity comparison.
    // A negative result is real production evidence, not a caller hint.
    const matchRecord = asRecord(provider.accountMatch);
    const accountMismatch = matchRecord !== null && matchRecord.ok === false;
    if (providerId === 'antigravity') {
      const rawUnits = Array.isArray(provider.units) ? provider.units : [];
      const named = rawUnits
        .map((rawUnit) => asRecord(rawUnit))
        .filter((unit): unit is Record<string, unknown> => unit !== null);
      if (named.length > 0) {
        for (const unit of named) {
          const windows = asRecord(unit.windows) ?? {};
          units.push({
            provider: providerId,
            pool: asString(unit.pool) || null,
            fiveHour: toWindow(windows.fiveHour),
            weekly: toWindow(windows.weekly),
            monthly: toWindow(windows.monthly),
            error: errorText || null,
            accountMismatch,
          });
        }
      } else {
        // Older readings only carry `buckets`; group them by the pool mapping.
        const buckets = Array.isArray(provider.buckets) ? provider.buckets : [];
        for (const [pool, groupName] of Object.entries(thresholds?.antigravityPools ?? {})) {
          let fiveHour: QuotaWindowReading | null = null;
          let weekly: QuotaWindowReading | null = null;
          for (const rawBucket of buckets) {
            const bucket = asRecord(rawBucket);
            if (!bucket || asString(bucket.group) !== groupName) continue;
            const window = toWindow(bucket);
            if (!window) continue;
            if (window.windowMinutes >= 28 * 24 * 60) continue;
            if (window.windowMinutes >= 24 * 60) weekly = weekly ?? window;
            else fiveHour = fiveHour ?? window;
          }
          units.push({ provider: providerId, pool, fiveHour, weekly, monthly: null, error: errorText || null, accountMismatch });
        }
      }
      continue;
    }
    const rawUnits = Array.isArray(provider.units) ? provider.units : [];
    const firstUnit = rawUnits.length > 0 ? asRecord(rawUnits[0]) : null;
    const windows = asRecord(firstUnit?.windows) ?? asRecord(provider.windows) ?? {};
    units.push({
      provider: providerId,
      pool: null,
      fiveHour: toWindow(windows.fiveHour),
      weekly: toWindow(windows.weekly),
      monthly: toWindow(windows.monthly),
      error: errorText || null,
      accountMismatch,
    });
  }
  const runAtRaw = asString(record.runAtUtc);
  const runAt = runAtRaw ? Date.parse(runAtRaw) : NaN;
  return { units, runAt: Number.isFinite(runAt) ? runAt : null };
}

function isStale(runAt: number | null, thresholds: SundayThresholds, nowMs: number): boolean {
  if (runAt === null) return true;
  const ageMinutes = (nowMs - runAt) / 60_000;
  return !Number.isFinite(ageMinutes) || ageMinutes < 0 || ageMinutes > thresholds.maxCacheAgeMinutes;
}

async function readLatestFile(
  settings: Settings,
  pathValidator: (path: string) => string,
  thresholds: SundayThresholds,
): Promise<LatestFile | null> {
  try {
    const file = pathValidator(settings.sundayLatestReadingPath);
    const contents = await readBounded(file);
    return contents === null ? null : parseLatestFile(JSON.parse(contents), thresholds);
  } catch {
    return null;
  }
}

async function readCliUnits(
  options: QuotaOptions,
  thresholds: SundayThresholds,
  nowMs: number,
): Promise<CliQuotaUnit[] | null> {
  if (!options.forceRefresh && cliQuotaCache && nowMs - cliQuotaCache.at < CLI_QUOTA_CACHE_MS) {
    return cliQuotaCache.units;
  }
  try {
    const runner = options.cliRunner ?? defaultCliRunner;
    const units = await listAccountQuota(runner, { antigravityPools: thresholds.antigravityPools });
    cliQuotaCache = { at: nowMs, units };
    return units;
  } catch {
    return null;
  }
}

function cliUnitsToRaw(units: CliQuotaUnit[]): RawUnit[] {
  const result: RawUnit[] = [];
  for (const unit of units) {
    const provider = supportedProvider(unit.provider);
    if (!provider) continue;
    result.push({
      provider,
      pool: unit.pool,
      fiveHour: unit.fiveHour,
      weekly: unit.weekly,
      monthly: unit.monthly,
      error: unit.error,
      accountMismatch: unit.accountMismatch === true,
    });
  }
  return result;
}

function sortUnits(units: RawUnit[]): RawUnit[] {
  const order: QuotaProvider[] = ['claude', 'codex', 'opencodeGo', 'antigravity'];
  return units.slice().sort((a, b) => {
    const providerDelta = order.indexOf(a.provider) - order.indexOf(b.provider);
    if (providerDelta !== 0) return providerDelta;
    return (a.pool ?? '').localeCompare(b.pool ?? '');
  });
}

/**
 * Annotates snapshot units with policy warnings so the UI/auto-pick can show
 * Grill Me 2.1–2.3 badges. Sunday's `accountMatch` and the CLI's
 * attempted/reading account IDs are the production mismatch evidence;
 * `accountMismatch` is carried through from `evaluateQuotaUnit`.
 */
export function annotateQuotaUnitsWithPolicy(
  units: QuotaUnitSnapshot[],
  policy: QuotaPolicyV1,
  reserveProviders: readonly string[],
): QuotaUnitSnapshot[] {
  return units.map((unit) => {
    if (unit.status !== 'unreadable' && unit.accountMismatch !== true) return unit;
    const warnings = new Set(unit.warnings ?? []);
    if (unit.accountMismatch === true) {
      warnings.add('account-mismatch');
      warnings.add(policy.unknown.allowMismatch ? 'account-mismatch-usable' : 'account-mismatch-blocked');
    } else {
      warnings.add('quota-unreadable');
      warnings.add(policy.unknown.allowActive ? 'unreadable-usable' : 'unreadable-blocked');
      if (reserveProviders.includes(unit.provider)) warnings.add('coordinator-provider-unreadable');
    }
    return { ...unit, warnings: [...warnings] };
  });
}

function readingAgeMinutes(runAt: number | null, nowMs: number): number | null {
  if (runAt === null) return null;
  const age = (nowMs - runAt) / 60_000;
  return Number.isFinite(age) && age >= 0 ? age : null;
}

/**
 * The owner-editable `quota-policy.json` becomes the source of truth for
 * thresholds and cache freshness. Per-provider overrides stay in the policy
 * evaluator (`quota-policy.ts`); this adapter applies the shared defaults.
 */
function applyPolicyThresholds(thresholds: SundayThresholds, policy: QuotaPolicyV1): SundayThresholds {
  return {
    ...thresholds,
    maxCacheAgeMinutes: policy.maxCacheAgeMinutes,
    gates: {
      stop: { ...policy.defaults.stop },
      reserve: { ...policy.defaults.reserve },
      highFiveHour: policy.highFiveHour,
    },
  };
}

/**
 * Returns the quota snapshot for the UI and Auto-pick. Reads Sunday's files
 * first; falls back to `orca account list --json` when the reading is stale
 * or missing; never invents threshold numbers.
 */
export async function getQuotaSnapshot(settings: Settings, options: QuotaOptions = {}): Promise<QuotaSnapshot> {
  const nowMs = Date.now();
  const fetchedAt = new Date(nowMs).toISOString();
  const pathValidator = options.pathValidator ?? defaultPathValidator;
  const policy = options.policy ?? DEFAULT_QUOTA_POLICY;
  // Keep `undefined` distinct from an intentionally empty custom selection.
  const reserveProviders = options.reserveProviders;
  const finish = (units: QuotaUnitSnapshot[]): QuotaUnitSnapshot[] =>
    annotateQuotaUnitsWithPolicy(units, policy, reserveProviders ?? []);
  // Thresholds must come from the standalone Sunday file; the embedded copy
  // inside latest.json is not used (see docs/design 03 §3.5 W2 step 4). When a
  // quota policy is supplied it becomes the owner-editable source of truth.
  const sundayThresholds = loadSundayThresholds(settings, pathValidator);

  if (!sundayThresholds) {
    return {
      source: 'unavailable',
      fetchedAt,
      stale: false,
      thresholdsLoaded: false,
      thresholds: null,
      error: 'อ่านไฟล์เกณฑ์โควตาของซันเดย์ไม่ได้ — Auto-pick จะคงลำดับที่ตั้งไว้เดิม',
      errorCode: 'thresholds-unreadable',
      units: [],
      cacheAgeMinutes: null,
      maxCacheAgeMinutes: null,
      latestReadingStale: false,
    };
  }
  const thresholds = options.policy ? applyPolicyThresholds(sundayThresholds, options.policy) : sundayThresholds;

  const latest = await readLatestFile(settings, pathValidator, thresholds);
  const ageMinutes = latest ? readingAgeMinutes(latest.runAt, nowMs) : null;
  const stale = latest === null || isStale(latest.runAt, thresholds, nowMs);
  const freshness = {
    cacheAgeMinutes: ageMinutes,
    maxCacheAgeMinutes: thresholds.maxCacheAgeMinutes,
    latestReadingStale: latest !== null && stale,
  };
  if (latest && !stale && latest.units.length > 0) {
    return {
      source: 'sunday-file',
      fetchedAt,
      stale: false,
      thresholdsLoaded: true,
      thresholds,
      units: finish(sortUnits(latest.units).map((unit) => evaluateQuotaUnit(unit, thresholds, reserveProviders))),
      ...freshness,
    };
  }

  const cliUnits = await readCliUnits(options, thresholds, nowMs);
  if (cliUnits && cliUnits.length > 0) {
    return {
      source: 'orca-cli',
      fetchedAt,
      stale: false,
      thresholdsLoaded: true,
      thresholds,
      units: finish(sortUnits(cliUnitsToRaw(cliUnits)).map((unit) => evaluateQuotaUnit(unit, thresholds, reserveProviders))),
      ...freshness,
    };
  }

  // A stale reading that the CLI cannot replace is not usable: report
  // `unavailable` so Auto-pick keeps the owner's order.
  return {
    source: 'unavailable',
    fetchedAt,
    stale: true,
    thresholdsLoaded: true,
    thresholds,
    error: 'ผลอ่านโควตาของซันเดย์เก่าเกินกำหนด และเรียก orca account list ไม่สำเร็จ — Auto-pick จะคงลำดับเดิม',
    errorCode: 'reading-stale',
    units: [],
    ...freshness,
  };
}

/**
 * Public projection of a quota threshold block. Sunday's `antigravityPools`
 * map (raw pool ids to account-group names) is not part of any client contract,
 * so it is dropped entirely instead of echoed. Every other field is rebuilt
 * from the documented shape.
 */
export type PublicQuotaThresholds = Omit<SundayThresholds, 'antigravityPools'>;

const PUBLIC_QUOTA_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  'claude', 'codex', 'opencodeGo', 'antigravity',
]);

function publicQuotaProvider(value: unknown): string {
  return typeof value === 'string' && PUBLIC_QUOTA_PROVIDER_KEYS.has(value) ? value : 'Provider';
}

function opaqueQuotaId(value: string, prefix: string): string {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 8)}`;
}

/** Public, name-free pool id used by `/api/quota` and Auto-pick reasons. */
export function publicQuotaPoolId(pool: string | null | undefined): string | null {
  return typeof pool === 'string' && pool ? opaqueQuotaId(pool, 'pool') : null;
}

function publicQuotaWindow(window: QuotaWindowReading | null): QuotaWindowReading | null {
  if (!window) return null;
  return {
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    windowMinutes: window.windowMinutes,
  };
}

export function sanitizeQuotaThresholdsForResponse(
  thresholds: SundayThresholds | null,
): PublicQuotaThresholds | null {
  if (!thresholds) return null;
  const stop = thresholds.gates.stop as { fiveHour: number; weekly: number; monthly: number; exhausted?: number };
  return {
    version: thresholds.version,
    reserveProvider: publicQuotaProvider(thresholds.reserveProvider),
    gates: {
      stop: {
        fiveHour: stop.fiveHour,
        weekly: stop.weekly,
        monthly: stop.monthly,
        ...(typeof stop.exhausted === 'number' ? { exhausted: stop.exhausted } : {}),
      },
      reserve: {
        fiveHour: thresholds.gates.reserve.fiveHour,
        weekly: thresholds.gates.reserve.weekly,
      },
      highFiveHour: thresholds.gates.highFiveHour,
    },
    maxCacheAgeMinutes: thresholds.maxCacheAgeMinutes,
    zeroPercentWithoutResetIsUnknown: thresholds.zeroPercentWithoutResetIsUnknown,
  };
}

export interface PublicQuotaUnit extends Omit<QuotaUnitSnapshot, 'provider' | 'pool'> {
  provider: string;
  /** Opaque pool id: the raw Sunday pool key never leaves the server. */
  pool: string | null;
}

export interface PublicQuotaSnapshot extends Omit<QuotaSnapshot, 'thresholds' | 'units'> {
  thresholds: PublicQuotaThresholds | null;
  units: PublicQuotaUnit[];
}

/**
 * Explicit allowlist projection for `GET /api/quota` and `state.quota`.
 * Raw pool ids, the `antigravityPools` mapping keys and any unknown provider
 * key are replaced; error text is kept as already-localized by the caller.
 */
export function sanitizeQuotaSnapshotForResponse(snapshot: QuotaSnapshot): PublicQuotaSnapshot {
  const units: PublicQuotaUnit[] = snapshot.units.map((unit) => ({
    provider: publicQuotaProvider(unit.provider),
    pool: unit.pool ? opaqueQuotaId(unit.pool, 'pool') : null,
    fiveHour: publicQuotaWindow(unit.fiveHour),
    weekly: publicQuotaWindow(unit.weekly),
    monthly: publicQuotaWindow(unit.monthly),
    status: unit.status,
    critical: unit.critical,
    workerBlockedByReserve: unit.workerBlockedByReserve,
    ...(unit.accountMismatch === true ? { accountMismatch: true } : {}),
    ...(Array.isArray(unit.warnings) ? { warnings: unit.warnings.slice() } : {}),
  }));
  return {
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
    stale: snapshot.stale,
    thresholdsLoaded: snapshot.thresholdsLoaded,
    thresholds: sanitizeQuotaThresholdsForResponse(snapshot.thresholds),
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    ...(snapshot.errorCode !== undefined ? { errorCode: snapshot.errorCode } : {}),
    units,
    ...(snapshot.cacheAgeMinutes !== undefined ? { cacheAgeMinutes: snapshot.cacheAgeMinutes } : {}),
    ...(snapshot.maxCacheAgeMinutes !== undefined ? { maxCacheAgeMinutes: snapshot.maxCacheAgeMinutes } : {}),
    ...(snapshot.latestReadingStale !== undefined ? { latestReadingStale: snapshot.latestReadingStale } : {}),
  };
}


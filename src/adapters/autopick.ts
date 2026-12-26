// W2 · Auto-pick ordering.
// A pure function that orders the owner's choices by quota, using only the
// thresholds read from Sunday's file (`quota.thresholds`). No threshold number
// is hardcoded here: reserveProvider / reserve / stop / high all come from the
// snapshot. When thresholds or a fresh reading are unavailable the owner's
// order is returned untouched.

import type { BlockedRule, Choice, SundayThresholds } from '../types';
import {
  DEFAULT_QUOTA_POLICY,
  resolveReserveProviders,
  type QuotaPolicyV1,
  type QuotaRole,
} from '../quota-policy';
import type { QuotaProvider, QuotaSnapshot, QuotaUnitSnapshot } from './quota';
import { publicQuotaPoolId } from './quota';

export interface AutoPickWarning {
  choice: Choice;
  code: 'quota-unreadable' | 'account-mismatch' | 'coordinator-provider-unreadable';
  message: string;
}

export interface AutoPickResult {
  ordered: Choice[];
  eligibleCount: number;
  ineligibleItems: Array<{ choice: Choice; status: 'reserve' | 'stop' | 'blocked'; reason: string }>;
  changed: boolean;
  reasons: string[];
  /**
   * Thresholds used for ordering (architecture §1.4.2 step 6). Added
   * additively: §3.4.2 lists five fields, this is a sixth read-only field.
   */
  thresholdsUsed: SundayThresholds | null;
  /** Grill Me 2.1/2.2 warning badges kept on the candidate. */
  warnings: AutoPickWarning[];
  /** Providers that keep coordinator reserve (from quota-policy.ts). */
  reserveProviders: string[];
  /** True when the stored quota policy was corrupt/unreadable and no pick may pass. */
  policyCorrupt?: boolean;
}

export interface ReorderOptions {
  /** Main coordinator provider key; used only to resolve `reserveFor.mode = 'main'`. */
  coordinatorProvider?: string;
  blockedRules: BlockedRule[];
  /**
   * Providers that keep reserve, resolved by the caller from `quota-policy.ts`
   * against the live coordinator set. When omitted, `policy` is used (defaults
   * to schema-1 defaults) so a single `thresholds.reserveProvider` is never the
   * source of truth.
   */
  reserveProviders?: readonly string[];
  /**
   * Actual live coordinator providers (main + department heads), independent
   * of the reserve selection. Rule 2.3 must protect the coordinator's provider
   * even when `reserveFor.mode` only reserves the main coordinator.
   */
  coordinatorProviders?: readonly string[];
  /** Quota policy (thresholds + Grill Me 2.1–2.3 switches). */
  policy?: QuotaPolicyV1;
  /** Auto-pick target role; workers/reviewers are subject to 2.3. */
  role?: QuotaRole;
  /**
   * When true the caller's custom reserve selection cannot be resolved, so no
   * choice may be dispatched. This is honoured even while quota is stale or
   * unavailable, where ordering falls back to the owner's original order.
   */
  dispatchBlocked?: boolean;
  /**
   * When the stored `quota-policy.json` is corrupt/unreadable the caller must
   * pass this flag. Auto-pick fails closed: no choice is eligible, even when
   * quota is readable, because the real stop/reserve thresholds are unknown.
   */
  policyCorrupt?: boolean;
  /** Why the policy is unusable (surfaced next to the corrupt status). */
  policyError?: string;
  /** Language for server-authored reason/warning text (default Thai). */
  lang?: 'en' | 'th';
}

function tr(lang: 'en' | 'th' | undefined, en: string, th: string): string {
  return lang === 'en' ? en : th;
}

type Tier = 1 | 2 | 3 | 4;

interface RankedChoice {
  choice: Choice;
  index: number;
  tier: Tier;
  urgency: number;
  /** Unreadable/mismatch candidates keep their profile order (2.1/2.2). */
  pinned?: boolean;
  warning?: AutoPickWarning['code'];
  ineligible?: { status: 'reserve' | 'stop' | 'blocked'; reason: string };
}

/** Windows with less remaining than this are not considered "close to reset". */
const MIN_BURN_REMAINING_PERCENT = 20;
/** Urgencies closer than this keep the owner's original order. */
const URGENCY_TOLERANCE = 1;
const MIN_HOURS_TO_RESET = 0.25;

function ruleMatches(rule: BlockedRule, choice: Choice): boolean {
  const wildcard = (value: string | undefined): boolean => !value || value === '*';
  if (!wildcard(rule.provider) && rule.provider !== choice.provider) return false;
  if (!wildcard(rule.model) && rule.model !== choice.model) return false;
  if (!wildcard(rule.effort) && rule.effort !== choice.effort) return false;
  return true;
}

function poolForChoice(choice: Choice): string | null {
  if (choice.provider !== 'antigravity') return null;
  const model = choice.model.toLocaleLowerCase();
  if (model.startsWith('gemini')) return 'flash';
  if (model.startsWith('claude') || model.startsWith('gpt')) return 'argon';
  return null;
}

function findUnit(quota: QuotaSnapshot, choice: Choice): QuotaUnitSnapshot | null {
  const providers: QuotaProvider[] = ['claude', 'codex', 'opencodeGo', 'antigravity'];
  if (!providers.includes(choice.provider as QuotaProvider)) return null;
  const pool = poolForChoice(choice);
  return (
    quota.units.find(
      (unit) => unit.provider === choice.provider && (unit.provider === 'antigravity' ? unit.pool === pool : true),
    ) ?? null
  );
}

function burnUrgency(unit: QuotaUnitSnapshot, nowMs: number): number {
  let best = 0;
  for (const window of [unit.fiveHour, unit.weekly, unit.monthly]) {
    if (!window || window.resetsAt === null || window.resetsAt <= nowMs) continue;
    const remaining = 100 - window.usedPercent;
    if (remaining < MIN_BURN_REMAINING_PERCENT) continue;
    const hoursToReset = Math.max(MIN_HOURS_TO_RESET, (window.resetsAt - nowMs) / 3_600_000);
    best = Math.max(best, remaining / hoursToReset);
  }
  return best;
}

function quotaReason(
  unit: QuotaUnitSnapshot,
  thresholds: NonNullable<QuotaSnapshot['thresholds']>,
  lang: 'en' | 'th' | undefined,
): string {
  const poolId = publicQuotaPoolId(unit.pool);
  const label = poolId ? `${unit.provider} (${poolId})` : unit.provider;
  if (unit.status === 'stop') {
    return tr(lang,
      `Provider ${label} reached the stop threshold (waiting for reset) — nobody may use it.`,
      `ค่าย ${label} ถึงเกณฑ์หยุดแล้ว (รอรีเซ็ต) — ห้ามใช้ทุกคน`);
  }
  return tr(lang,
    `Provider ${label} reached the coordinator reserve threshold ` +
      `(5h ${thresholds.gates.reserve.fiveHour}% / week ${thresholds.gates.reserve.weekly}%) ` +
      '— workers and reviewers may not use it; the coordinator may continue.',
    `ค่าย ${label} ถึงเกณฑ์สำรองผู้ประสาน ` +
      `(5 ชม. ${thresholds.gates.reserve.fiveHour}% / สัปดาห์ ${thresholds.gates.reserve.weekly}%) ` +
      '— คนทำและคนตรวจห้ามใช้ แต่ผู้ประสานยังทำงานต่อได้');
}

/**
 * Orders choices by quota readiness. Tier order is fixed:
 * 1 ready/high providers and unreadable/mismatch providers kept in profile
 *   order with a warning (Grill Me 2.1/2.2), 2 reserve providers below the
 *   reserve gate, 3 unreadable coordinator provider avoided for workers and
 *   reviewers when another eligible provider exists (2.3), 4 ineligible.
 */
export function reorderByQuota(choices: Choice[], quota: QuotaSnapshot, opts: ReorderOptions): AutoPickResult {
  // Fail closed before any default threshold can be applied. A corrupt policy
  // means the real stop/reserve numbers are unknown; passing a pick against
  // DEFAULT_QUOTA_POLICY would silently widen permission.
  if (opts.policyCorrupt === true) {
    const reason = tr(opts.lang,
      'quota policy is corrupt or unreadable — auto-pick is disabled until it is recovered',
      'นโยบายโควตาเสียหายหรืออ่านไม่ได้ — Auto-pick ถูกปิดจนกว่าจะกู้คืน');
    return {
      ordered: [],
      eligibleCount: 0,
      ineligibleItems: choices.map((choice) => ({ choice, status: 'reserve' as const, reason })),
      changed: false,
      reasons: [opts.policyError ? `${reason} (${opts.policyError})` : reason],
      thresholdsUsed: quota.thresholds ?? null,
      warnings: [],
      reserveProviders: [],
      policyCorrupt: true,
    };
  }
  const policy = opts.policy ?? DEFAULT_QUOTA_POLICY;
  const reserveProviders = opts.reserveProviders
    ? [...opts.reserveProviders]
    : resolveReserveProviders(policy, { mainCoordinatorProvider: opts.coordinatorProvider });
  const coordinatorProviders = opts.coordinatorProviders
    ? [...opts.coordinatorProviders]
    : reserveProviders;
  const unchanged = (reasons: string[]): AutoPickResult => {
    // Degraded mode (stale/unavailable quota): keep the owner's order, but do
    // not report a blocked or unresolvable choice as eligible. The blocklist,
    // `dispatchBlocked` and the Grill Me 2.1/2.2 unknown-quota switches are
    // admission decisions, not quota ordering, so they still apply even when
    // quota data cannot be trusted.
    const ineligibleItems: AutoPickResult['ineligibleItems'] = [];
    const blocked = new Set<Choice>();
    for (const choice of choices) {
      const rule = opts.blockedRules.find((candidate) => ruleMatches(candidate, choice));
      if (!rule) continue;
      blocked.add(choice);
      const reason = rule.reason?.trim()
        ? tr(opts.lang,
          `blocked by owner blocklist: ${rule.reason.trim()}`,
          `อยู่ในรายการห้ามใช้ของเจ้าของ: ${rule.reason.trim()}`)
        : tr(opts.lang, 'blocked by the owner blocklist', 'อยู่ในรายการห้ามใช้ของเจ้าของ');
      ineligibleItems.push({ choice, status: 'blocked', reason });
    }
    if (opts.dispatchBlocked === true) {
      for (const choice of choices) {
        if (blocked.has(choice)) continue;
        ineligibleItems.push({
          choice,
          status: 'reserve',
          reason: tr(opts.lang,
            'dispatch blocked: the custom reserve selection cannot be resolved',
            'ระงับการส่งงาน: ไม่สามารถระบุรายการสำรองที่เลือกเองได้'),
        });
      }
    } else {
      for (const choice of choices) {
        if (blocked.has(choice)) continue;
        const unit = findUnit(quota, choice);
        const accountMismatch = unit?.accountMismatch === true;
        if (unit && unit.status !== 'unreadable' && !accountMismatch) continue;
        // 2.1/2.2 are evaluated even in degraded mode: a disabled allow switch
        // makes an unreadable/mismatched candidate ineligible everywhere.
        const allowed = accountMismatch ? policy.unknown.allowMismatch : policy.unknown.allowActive;
        if (allowed) continue;
        ineligibleItems.push({
          choice,
          status: 'reserve',
          reason: accountMismatch
            ? tr(opts.lang,
              'The quota reading belongs to a different account (rule 2.2 is off)',
              'บัญชีที่อ่านโควตาไม่ตรงกับบัญชีที่ใช้งาน (ปิดกฎ 2.2 ไว้)')
            : tr(opts.lang,
              'The quota for this provider could not be read (rule 2.1 is off)',
              'อ่านโควตาของค่ายนี้ไม่ได้ (ปิดกฎ 2.1 ไว้)'),
        });
      }
    }
    for (const item of ineligibleItems) {
      if (!reasons.includes(item.reason)) reasons.push(item.reason);
    }
    return {
      ordered: choices.slice(),
      eligibleCount: choices.length - ineligibleItems.length,
      ineligibleItems,
      changed: false,
      reasons,
      thresholdsUsed: quota.thresholds ?? null,
      warnings: [],
      reserveProviders,
    };
  };

  // A custom reserve selection that cannot be resolved blocks every dispatch,
  // regardless of quota freshness (Grill Me 2.x admission rule).
  if (opts.dispatchBlocked === true) {
    return unchanged([tr(opts.lang,
      'dispatch blocked: the custom reserve selection cannot be resolved',
      'ระงับการส่งงาน: ไม่สามารถระบุรายการสำรองที่เลือกเองได้')]);
  }
  if (!quota.thresholdsLoaded || quota.source === 'unavailable' || quota.thresholds === null) {
    return unchanged([quota.error ?? tr(opts.lang,
      'The Sunday quota-thresholds file could not be read — Auto-pick keeps the existing order.',
      'อ่านไฟล์เกณฑ์โควตาของซันเดย์ไม่ได้ — Auto-pick จะคงลำดับที่ตั้งไว้เดิม')]);
  }
  if (quota.stale) {
    return unchanged([tr(opts.lang,
      'The latest quota reading is stale or unusable — Auto-pick keeps the existing order.',
      'ข้อมูลโควตาล่าสุดเก่าหรือใช้ไม่ได้ — Auto-pick จะคงลำดับที่ตั้งไว้เดิม')]);
  }

  const thresholds = quota.thresholds;
  const role: QuotaRole = opts.role ?? 'worker';
  const nowMs = Date.now();
  const reasons: string[] = [];
  const warnings: AutoPickWarning[] = [];

  const ranked: RankedChoice[] = choices.map((choice, index) => {
    const blockedRule = opts.blockedRules.find((rule) => ruleMatches(rule, choice));
    if (blockedRule) {
      const reason = blockedRule.reason?.trim()
        ? tr(opts.lang,
          `in the blocklist: ${blockedRule.reason.trim()}`,
          `อยู่ในรายการห้ามใช้: ${blockedRule.reason.trim()}`)
        : tr(opts.lang, 'in the owner blocklist', 'อยู่ในรายการห้ามใช้ของเจ้าของ');
      return { choice, index, tier: 4, urgency: 0, ineligible: { status: 'blocked', reason } };
    }
    const unit = findUnit(quota, choice);
    const isReserveProvider = reserveProviders.includes(choice.provider);
    const isCoordinatorProvider = coordinatorProviders.includes(choice.provider);
    const accountMismatch = unit?.accountMismatch === true;
    if (!unit || unit.status === 'unreadable' || accountMismatch) {
      // 2.1/2.2 are evaluated first: a disabled allow switch makes this
      // candidate ineligible no matter which provider it belongs to.
      const allowed = accountMismatch ? policy.unknown.allowMismatch : policy.unknown.allowActive;
      if (!allowed) {
        const reason = accountMismatch
          ? tr(opts.lang,
            'The quota reading belongs to a different account (rule 2.2 is off)',
            'บัญชีที่อ่านโควตาไม่ตรงกับบัญชีที่ใช้งาน (ปิดกฎ 2.2 ไว้)')
          : tr(opts.lang,
            'The quota for this provider could not be read (rule 2.1 is off)',
            'อ่านโควตาของค่ายนี้ไม่ได้ (ปิดกฎ 2.1 ไว้)');
        return { choice, index, tier: 4, urgency: 0, ineligible: { status: 'reserve', reason } };
      }
      // 2.3: a worker/reviewer must avoid an unreadable *coordinator* provider
      // first when the allow switch is off and another provider exists. This
      // uses the live coordinator set, not the narrower reserve selection.
      if (!accountMismatch && isCoordinatorProvider && role !== 'coordinator' && !policy.unknown.allowCoordinatorForWorkers) {
        return {
          choice,
          index,
          tier: 3,
          urgency: 0,
          warning: 'coordinator-provider-unreadable',
        };
      }
      // Keep the candidate in profile order and attach a warning.
      return {
        choice,
        index,
        tier: 1,
        urgency: 0,
        pinned: true,
        warning: accountMismatch ? 'account-mismatch' : 'quota-unreadable',
      };
    }
    if (unit.status === 'stop') {
      return { choice, index, tier: 4, urgency: 0, ineligible: { status: 'stop', reason: quotaReason(unit, thresholds, opts.lang) } };
    }
    if (unit.status === 'reserve' || (unit.workerBlockedByReserve && isReserveProvider)) {
      return { choice, index, tier: 4, urgency: 0, ineligible: { status: 'reserve', reason: quotaReason(unit, thresholds, opts.lang) } };
    }
    const tier: Tier = isReserveProvider ? 2 : 1;
    return { choice, index, tier, urgency: burnUrgency(unit, nowMs) };
  });

  const compare = (a: RankedChoice, b: RankedChoice): number => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier !== 1) return a.index - b.index;
    // 2.1/2.2 candidates never move behind ready providers: keep profile order.
    if (a.pinned || b.pinned) return a.index - b.index;
    // Tier 1: "close to reset but plenty left" first; ties keep owner order.
    if (a.choice.provider === b.choice.provider) return a.index - b.index;
    if (Math.abs(a.urgency - b.urgency) < URGENCY_TOLERANCE) return a.index - b.index;
    return b.urgency - a.urgency;
  };

  const orderedRanked = ranked.slice().sort(compare);
  const ineligibleItems = orderedRanked
    .filter((entry) => entry.ineligible)
    .map((entry) => ({ choice: entry.choice, ...entry.ineligible! }));
  for (const item of ineligibleItems) {
    if (!reasons.includes(item.reason)) reasons.push(item.reason);
  }
  for (const entry of orderedRanked) {
    if (!entry.warning) continue;
    const warning = warningFor(entry.choice, entry.warning, opts.lang);
    warnings.push(warning);
    if (!reasons.includes(warning.message)) reasons.push(warning.message);
  }

  const ordered = orderedRanked.map((entry) => entry.choice);
  const changed = ordered.some((choice, index) => choice !== choices[index]);
  if (changed) {
    reasons.push(tr(opts.lang,
      'Auto-pick reordered the choices by the quota read from Sunday’s file.',
      'Auto-pick จัดลำดับใหม่ตามโควตาที่อ่านจากไฟล์ของซันเดย์'));
  }
  return {
    ordered,
    eligibleCount: choices.length - ineligibleItems.length,
    ineligibleItems,
    changed,
    reasons,
    thresholdsUsed: thresholds,
    warnings,
    reserveProviders,
  };
}

function warningFor(
  choice: Choice,
  code: AutoPickWarning['code'],
  lang: 'en' | 'th' | undefined,
): AutoPickWarning {
  if (code === 'account-mismatch') {
    return {
      choice,
      code,
      message: tr(lang,
        `Provider ${choice.provider}: the quota reading belongs to a different account — usable in profile order with a warning (rule 2.2)`,
        `ค่าย ${choice.provider}: บัญชีที่อ่านโควตาไม่ตรงกับบัญชีที่ใช้งาน — ใช้ได้ตามลำดับเดิมแต่มีป้ายเตือน (กฎ 2.2)`),
    };
  }
  if (code === 'coordinator-provider-unreadable') {
    return {
      choice,
      code,
      message: tr(lang,
        `Provider ${choice.provider}: the coordinator quota is unreadable — workers/reviewers avoid it first when another option exists (rule 2.3)`,
        `ค่าย ${choice.provider}: ผู้ประสานอ่านโควตาไม่ได้ — คนทำ/คนตรวจเลี่ยงไปค่ายอื่นก่อนเมื่อมีตัวเลือก (กฎ 2.3)`),
    };
  }
  return {
    choice,
    code,
    message: tr(lang,
      `Provider ${choice.provider}: quota is unreadable — keep profile order and show a warning badge (rule 2.1)`,
      `ค่าย ${choice.provider}: อ่านโควตาไม่ได้ — คงลำดับเดิมและแสดงป้ายเตือน (กฎ 2.1)`),
  };
}

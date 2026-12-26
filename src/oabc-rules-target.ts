// OABC P1 rules center — local bot target resolution (all local bots).
//
// The old single-pilot binding (`saturday` + `rules/pilot-binding.json` +
// always-refusing native inspector) is replaced by server-side lookup of a
// local bot ID in the explicit `orca bot list --environment local --json` list.
// The listed name is used as exactly one validated home segment under the
// approved local bots root (`.../.orca/bots`). No request-supplied home path
// is accepted. When the listed name does not resolve, the owner may bind an
// existing direct child folder by bot ID from a server-listed folder and the
// same checks apply.
//
// The existing canonical path guard is the only filesystem authority here:
// traversal, UNC/device paths, ADS, reserved names, symlinks/junctions/
// reparse points on ancestors or target, hard links and case/Unicode aliases
// all fail closed. A resolved target carries the canonical home path and the
// home's volume/file identity so a confirm can require the same identity.
//
// This module is deliberately unwired: it imports no routes, server, broker,
// scheduler, Tauri or Orca CLI adapter.

import fs from 'node:fs';
import path from 'node:path';
import {
  checkContainedPath,
  inspectLocalPathSpelling,
  resolveLocalRoot,
  type PathGuardReason,
} from './oabc-path-guard';

export const HOME_UNVERIFIED = 'HOME_UNVERIFIED' as const;
export const TARGET_VERIFIED = 'TARGET_VERIFIED' as const;
export const LOCAL_BOT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
export const LOCAL_BOT_MAX_NAME_LENGTH = 255;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function pathKey(value: string): string {
  const normalized = path.normalize(value).normalize('NFC');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export type LocalBotFailureReason =
  | 'invalid-request'
  | 'invalid-bots-root'
  | 'unapproved-bots-root'
  | 'missing-bots-root'
  | 'bots-root-not-directory'
  | 'unsafe-bots-root'
  | 'invalid-bot-id'
  | 'invalid-bot-name'
  | 'bot-not-listed'
  | 'duplicate-bot-id'
  | 'invalid-binding'
  | 'duplicate-binding'
  | 'missing-home'
  | 'not-directory'
  | 'link-or-reparse'
  | 'alias-collision'
  | 'unsafe-home-path'
  | 'duplicate-home'
  | 'home-identity-unavailable'
  | 'identity-mismatch';

export interface LocalBotListEntry {
  /** The actual ID returned by the local bot list; required for writes. */
  readonly id: string;
  /** The listed name, used as one validated direct-child home segment. */
  readonly name: string;
}

export interface LocalBotHomeBinding {
  /** Local bot ID the owner bound to an existing direct child folder. */
  readonly botId: string;
  /** Direct child folder name under the approved local bots root. */
  readonly homeName: string;
}

export interface LocalBotHomeIdentity {
  readonly volumeSerial: string;
  readonly fileId: string;
}

export interface LocalBotTarget {
  readonly botId: string;
  readonly botName: string;
  readonly approvedBotsRoot: string;
  /** Actual direct child folder name under `approvedBotsRoot` (listed or bound). */
  readonly homeName: string;
  /** Canonical physical home path: a direct canonical child of the root. */
  readonly physicalHome: string;
  readonly homeIdentity: LocalBotHomeIdentity;
  /** True when the target came from an owner-bound folder instead of the listed name. */
  readonly bound: boolean;
}

export interface LocalBotTargetSuccess {
  readonly ok: true;
  readonly code: typeof TARGET_VERIFIED;
  readonly target: LocalBotTarget;
}

export interface LocalBotTargetFailure {
  readonly ok: false;
  readonly code: typeof HOME_UNVERIFIED;
  readonly reason: LocalBotFailureReason;
  readonly message: string;
}

export type LocalBotTargetResult = LocalBotTargetSuccess | LocalBotTargetFailure;

export interface UnresolvedLocalBot {
  /** The actual returned ID when present, otherwise null. */
  readonly botId: string | null;
  readonly botName: string;
  readonly reason: LocalBotFailureReason;
  readonly message: string;
}

function targetFailure(reason: LocalBotFailureReason, message: string): LocalBotTargetFailure {
  return { ok: false, code: HOME_UNVERIFIED, reason, message };
}

// ---------------------------------------------------------------------------
// Approved local bots root
// ---------------------------------------------------------------------------

export type ApprovedLocalBotsRootSuccess = {
  readonly ok: true;
  readonly approvedBotsRoot: string;
  readonly volumeRoot: string;
};

export type ApprovedLocalBotsRootFailure = {
  readonly ok: false;
  readonly code: typeof HOME_UNVERIFIED;
  readonly reason: LocalBotFailureReason;
  readonly message: string;
};

export type ApprovedLocalBotsRootResult = ApprovedLocalBotsRootSuccess | ApprovedLocalBotsRootFailure;

/**
 * Validates the trusted approved local bots root: one canonical absolute local
 * path ending in `/.orca/bots`, an existing plain directory with no link or
 * reparse point on any ancestor or the root itself.
 */
export function validateApprovedLocalBotsRoot(input: unknown): ApprovedLocalBotsRootResult {
  if (typeof input !== 'string') {
    return targetFailure('invalid-request', 'approved local bots root must be a path string');
  }
  const inspected = inspectLocalPathSpelling(input);
  if (!inspected.ok) {
    return targetFailure('invalid-bots-root', 'approved local bots root is not a safe local path');
  }
  if (inspected.value.absolutePath !== input) {
    return targetFailure('invalid-bots-root', 'approved local bots root must use one canonical spelling');
  }
  const segments = inspected.value.segments;
  if (
    segments.length < 2
    || pathKey(segments[segments.length - 2]) !== pathKey('.orca')
    || pathKey(segments[segments.length - 1]) !== pathKey('bots')
  ) {
    return targetFailure('unapproved-bots-root', 'approved local bots root must follow the .orca/bots convention');
  }
  const resolved = resolveLocalRoot(input, { mustExist: true, rejectLinkInAncestors: true });
  if (!resolved.ok) {
    if (resolved.reason === 'root-missing' || resolved.reason === 'not-found') {
      return targetFailure('missing-bots-root', 'approved local bots root does not exist');
    }
    if (resolved.reason === 'root-not-directory' || resolved.reason === 'not-directory') {
      return targetFailure('bots-root-not-directory', 'approved local bots root must be a directory');
    }
    if (resolved.reason === 'link' || resolved.reason === 'reparse-point') {
      return targetFailure('unsafe-bots-root', 'approved local bots root or its ancestors contain links');
    }
    return targetFailure('invalid-bots-root', 'approved local bots root could not be verified');
  }
  if (!resolved.isDirectory) {
    return targetFailure('bots-root-not-directory', 'approved local bots root must be a directory');
  }
  let nativeRealPath: string;
  try {
    nativeRealPath = fs.realpathSync.native(resolved.absolutePath);
  } catch {
    return targetFailure('invalid-bots-root', 'approved local bots root could not be verified canonically');
  }
  if (resolved.realPath !== resolved.absolutePath || nativeRealPath !== resolved.absolutePath) {
    return targetFailure('alias-collision', 'approved local bots root spelling does not match the on-disk name');
  }
  return {
    ok: true,
    approvedBotsRoot: nativeRealPath,
    volumeRoot: path.parse(nativeRealPath).root,
  };
}

// ---------------------------------------------------------------------------
// One validated home segment under the approved root
// ---------------------------------------------------------------------------

interface ValidatedSegment {
  readonly ok: true;
  readonly name: string;
}

interface SegmentFailure {
  readonly ok: false;
  readonly reason: 'invalid-bot-name' | 'invalid-binding';
  readonly message: string;
}

function validateHomeSegment(
  input: unknown,
  approvedBotsRoot: string,
  invalidReason: 'invalid-bot-name' | 'invalid-binding',
): ValidatedSegment | SegmentFailure {
  const failure = (message: string): SegmentFailure => ({ ok: false, reason: invalidReason, message });
  if (typeof input !== 'string' || input.length === 0 || input.length > LOCAL_BOT_MAX_NAME_LENGTH) {
    return failure('home folder name must be one non-empty segment');
  }
  if (input !== input.trim()) return failure('home folder name must not have surrounding whitespace');
  if (/[. ]$/.test(input)) return failure('home folder name must not end with a dot or space');
  if (/~\d/.test(input)) return failure('home folder name must not be an 8.3 short name');
  if (input === '.' || input === '..' || input.includes('/') || input.includes('\\')) {
    return failure('home folder name must be one direct child segment');
  }
  const candidate = path.join(approvedBotsRoot, input);
  const inspected = inspectLocalPathSpelling(candidate);
  if (!inspected.ok) return failure('home folder name is not a safe local path segment');
  if (path.dirname(inspected.value.absolutePath) !== approvedBotsRoot) {
    return failure('home folder name must be a direct child of the approved root');
  }
  const segments = inspected.value.segments;
  if (segments.length === 0 || segments[segments.length - 1] !== input) {
    return failure('home folder name spelling is not canonical');
  }
  return { ok: true, name: input };
}

// ---------------------------------------------------------------------------
// Direct canonical child home resolution
// ---------------------------------------------------------------------------

interface ResolvedHome {
  readonly ok: true;
  readonly homeName: string;
  readonly physicalHome: string;
  readonly homeIdentity: LocalBotHomeIdentity;
}

interface HomeFailure {
  readonly ok: false;
  readonly reason: LocalBotFailureReason;
  readonly message: string;
}

function mapGuardFailure(reason: PathGuardReason): HomeFailure {
  if (reason === 'not-found') return { ok: false, reason: 'missing-home', message: 'local bot home does not exist' };
  if (reason === 'not-directory') return { ok: false, reason: 'not-directory', message: 'local bot home is not a directory' };
  if (reason === 'link' || reason === 'reparse-point' || reason === 'hardlink') {
    return { ok: false, reason: 'link-or-reparse', message: 'local bot home or an ancestor is a link or reparse point' };
  }
  if (reason === 'alias-collision') {
    return { ok: false, reason: 'alias-collision', message: 'local bot home spelling does not match the on-disk name' };
  }
  return { ok: false, reason: 'unsafe-home-path', message: 'local bot home path could not be verified' };
}

function captureHomeIdentity(physicalHome: string): LocalBotHomeIdentity | null {
  try {
    const stats = fs.statSync(physicalHome, { bigint: true });
    if (!stats.isDirectory()) return null;
    return {
      volumeSerial: stats.dev.toString(10),
      fileId: stats.ino.toString(10),
    };
  } catch {
    return null;
  }
}

function resolveHomeCandidate(approvedBotsRoot: string, homeName: string): ResolvedHome | HomeFailure {
  const candidate = path.join(approvedBotsRoot, homeName);
  const contained = checkContainedPath(candidate, { approvedRoots: [approvedBotsRoot] });
  if (!contained.ok) return mapGuardFailure(contained.reason);
  if (contained.relativePath !== homeName || contained.realPath !== candidate) {
    return { ok: false, reason: 'unsafe-home-path', message: 'local bot home is not a direct canonical child' };
  }
  if (!contained.exists) {
    return { ok: false, reason: 'missing-home', message: 'local bot home does not exist' };
  }
  if (!contained.isDirectory) {
    return { ok: false, reason: 'not-directory', message: 'local bot home is not a directory' };
  }
  const homeIdentity = captureHomeIdentity(contained.realPath);
  if (!homeIdentity) {
    return { ok: false, reason: 'home-identity-unavailable', message: 'local bot home identity could not be captured' };
  }
  return {
    ok: true,
    homeName,
    physicalHome: contained.realPath,
    homeIdentity,
  };
}

/**
 * Resolves the exact listed name as one direct child under the approved root.
 * A failure here does not prevent an explicit owner binding from supplying the
 * bot home.
 */
function resolveExactListedHome(approvedBotsRoot: string, rawName: unknown): ResolvedHome | HomeFailure {
  const segment = validateHomeSegment(rawName, approvedBotsRoot, 'invalid-bot-name');
  if (!segment.ok) {
    return { ok: false, reason: 'invalid-bot-name', message: segment.message };
  }
  return resolveHomeCandidate(approvedBotsRoot, segment.name);
}

/**
 * Resolves Orca's on-disk lowercase folder spelling after exact resolution
 * failed and no explicit owner binding applies. Only exactly
 * `name.toLowerCase()` is accepted; any other spelling (mixed-case on-disk
 * names, aliases or ambiguous collisions) stays refused.
 */
function resolveLowercaseListedHome(
  approvedBotsRoot: string,
  rawName: unknown,
  exactFailure: HomeFailure,
): ResolvedHome | HomeFailure {
  const segment = validateHomeSegment(rawName, approvedBotsRoot, 'invalid-bot-name');
  if (!segment.ok) {
    return { ok: false, reason: 'invalid-bot-name', message: segment.message };
  }
  const lowerName = segment.name.toLowerCase();
  let fallbackFailure: HomeFailure = exactFailure;
  if (lowerName !== segment.name) {
    const lowerSegment = validateHomeSegment(lowerName, approvedBotsRoot, 'invalid-bot-name');
    if (!lowerSegment.ok) {
      return { ok: false, reason: 'invalid-bot-name', message: lowerSegment.message };
    }
    const lower = resolveHomeCandidate(approvedBotsRoot, lowerSegment.name);
    if (lower.ok) return lower;
    if (lower.reason !== 'missing-home' && lower.reason !== 'alias-collision') return lower;
    fallbackFailure = lower;
  }

  // Refuse an on-disk entry whose spelling is neither the exact listed name nor
  // its exact lowercase form (for example `sAtUrDaY` for `Saturday`), even on
  // case-sensitive platforms where the guard would only see a missing path.
  let entryNames: string[];
  try {
    entryNames = fs.readdirSync(approvedBotsRoot);
  } catch {
    return { ok: false, reason: 'unsafe-home-path', message: 'local bot homes could not be inspected' };
  }
  const ambiguous = entryNames.some((entry) => {
    if (entry === segment.name || entry === lowerName) return false;
    return entry.toLowerCase() === lowerName;
  });
  if (ambiguous) {
    return { ok: false, reason: 'alias-collision', message: 'local bot home spelling does not match the on-disk name' };
  }
  if (exactFailure.reason === 'alias-collision' || fallbackFailure.reason === 'alias-collision') {
    return { ok: false, reason: 'alias-collision', message: 'local bot home spelling does not match the on-disk name' };
  }
  return fallbackFailure;
}

// ---------------------------------------------------------------------------
// Bindings for bots whose listed name does not resolve
// ---------------------------------------------------------------------------

type BindingLookup =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly homeName: string }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'duplicate'; readonly message: string }
  | { readonly kind: 'invalid-row'; readonly message: string };

function buildBindingMap(rawBindings: unknown): Map<string, BindingLookup> | LocalBotTargetFailure {
  const map = new Map<string, BindingLookup>();
  if (rawBindings === undefined) return map;
  if (!Array.isArray(rawBindings)) {
    return targetFailure('invalid-request', 'bot home bindings must be an array');
  }
  for (const raw of rawBindings) {
    if (!isPlainObject(raw)) {
      return targetFailure('invalid-binding', 'bot home bindings contain an invalid entry');
    }
    const { botId, homeName } = raw;
    if (typeof botId !== 'string' || !LOCAL_BOT_ID_PATTERN.test(botId)) {
      return targetFailure('invalid-binding', 'bot home bindings contain an invalid bot ID');
    }
    if (typeof homeName !== 'string') {
      return targetFailure('invalid-binding', 'bot home bindings contain an invalid home name');
    }
    const existing = map.get(botId);
    if (existing) {
      map.set(botId, { kind: 'duplicate', message: 'more than one home binding exists for this local bot ID' });
    } else {
      map.set(botId, { kind: 'ok', homeName });
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Per-bot resolution
// ---------------------------------------------------------------------------

type BotOutcome =
  | { readonly kind: 'target'; readonly target: LocalBotTarget }
  | { readonly kind: 'unresolved'; readonly unresolved: UnresolvedLocalBot };

function unresolvedBot(botId: string | null, botName: string, reason: LocalBotFailureReason, message: string): BotOutcome {
  return { kind: 'unresolved', unresolved: { botId, botName, reason, message } };
}

function resolveOneBot(
  approvedBotsRoot: string,
  rawBot: unknown,
  bindings: Map<string, BindingLookup>,
): BotOutcome {
  const bot = isPlainObject(rawBot) ? rawBot : null;
  const rawId = bot && typeof bot.id === 'string' ? bot.id : '';
  const rawName = bot && typeof bot.name === 'string' ? bot.name : '';
  if (!rawId || !LOCAL_BOT_ID_PATTERN.test(rawId)) {
    return unresolvedBot(rawId || null, rawName, 'invalid-bot-id', 'local bot entry has no actual valid returned ID');
  }
  const exact = resolveExactListedHome(approvedBotsRoot, bot?.name);
  if (exact.ok) {
    return {
      kind: 'target',
      target: {
        botId: rawId,
        botName: rawName,
        approvedBotsRoot,
        homeName: exact.homeName,
        physicalHome: exact.physicalHome,
        homeIdentity: exact.homeIdentity,
        bound: false,
      },
    };
  }

  // Exact resolution did not match. An existing explicit owner binding to an
  // existing direct child by bot ID takes precedence over the lowercase
  // convention fallback so an upgrade cannot silently change an owner-chosen
  // home. The binding passes the same canonical-child and link/alias checks.
  const binding = bindings.get(rawId) ?? { kind: 'none' as const };
  if (binding.kind === 'duplicate') {
    return unresolvedBot(rawId, rawName, 'duplicate-binding', binding.message);
  }
  if (binding.kind === 'invalid' || binding.kind === 'invalid-row') {
    return unresolvedBot(rawId, rawName, 'invalid-binding', binding.message);
  }
  if (binding.kind === 'ok') {
    const boundSegment = validateHomeSegment(binding.homeName, approvedBotsRoot, 'invalid-binding');
    if (!boundSegment.ok) {
      return unresolvedBot(rawId, rawName, 'invalid-binding', boundSegment.message);
    }
    const bound = resolveHomeCandidate(approvedBotsRoot, boundSegment.name);
    if (!bound.ok) {
      return unresolvedBot(rawId, rawName, bound.reason, bound.message);
    }
    return {
      kind: 'target',
      target: {
        botId: rawId,
        botName: rawName,
        approvedBotsRoot,
        homeName: bound.homeName,
        physicalHome: bound.physicalHome,
        homeIdentity: bound.homeIdentity,
        bound: true,
      },
    };
  }

  // No explicit binding applies. Only now may Orca's exact lowercase on-disk
  // spelling resolve the listed bot.
  if (exact.reason === 'missing-home' || exact.reason === 'alias-collision') {
    const lower = resolveLowercaseListedHome(approvedBotsRoot, bot?.name, exact);
    if (lower.ok) {
      return {
        kind: 'target',
        target: {
          botId: rawId,
          botName: rawName,
          approvedBotsRoot,
          homeName: lower.homeName,
          physicalHome: lower.physicalHome,
          homeIdentity: lower.homeIdentity,
          bound: false,
        },
      };
    }
    return unresolvedBot(rawId, rawName, lower.reason, lower.message);
  }
  return unresolvedBot(rawId, rawName, exact.reason, exact.message);
}

export interface ResolveLocalBotTargetsRequest {
  readonly approvedBotsRoot: string;
  readonly bots: readonly LocalBotListEntry[];
  readonly bindings?: readonly LocalBotHomeBinding[];
}

export type ResolveLocalBotTargetsResult =
  | {
    readonly ok: true;
    readonly approvedBotsRoot: string;
    readonly targets: readonly LocalBotTarget[];
    readonly unresolved: readonly UnresolvedLocalBot[];
  }
  | LocalBotTargetFailure;

/**
 * Finds listed bots whose names differ only by case and therefore map to the
 * same lowercase home folder. Identical names keep the duplicate-home path.
 */
function lowercaseCollisionIndexes(bots: readonly unknown[], approvedBotsRoot: string): Set<number> {
  const groups = new Map<string, number[]>();
  const namesByIndex = new Map<number, string>();
  for (let index = 0; index < bots.length; index += 1) {
    const rawBot = bots[index];
    if (!isPlainObject(rawBot)) continue;
    if (typeof rawBot.id !== 'string' || !LOCAL_BOT_ID_PATTERN.test(rawBot.id)) continue;
    const segment = validateHomeSegment(rawBot.name, approvedBotsRoot, 'invalid-bot-name');
    if (!segment.ok) continue;
    const key = segment.name.toLowerCase();
    namesByIndex.set(index, segment.name);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }
  const collisions = new Set<number>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const distinctNames = new Set(group.map((index) => namesByIndex.get(index)));
    if (distinctNames.size < 2) continue;
    for (const index of group) collisions.add(index);
  }
  return collisions;
}

/**
 * Resolves every listed local bot by its actual returned ID. Resolved bots
 * carry canonical direct-child homes; unresolvable bots are listed separately
 * with a reason so backup and rules flows can skip them while continuing with
 * the rest.
 */
export async function resolveLocalBotTargets(
  request: ResolveLocalBotTargetsRequest,
): Promise<ResolveLocalBotTargetsResult> {
  if (!isPlainObject(request)) {
    return targetFailure('invalid-request', 'local bot target request is invalid');
  }
  const root = validateApprovedLocalBotsRoot(request.approvedBotsRoot);
  if (!root.ok) return root;
  if (!Array.isArray(request.bots)) {
    return targetFailure('invalid-request', 'local bot list must be an array');
  }
  const bindingMap = buildBindingMap(request.bindings);
  if (!(bindingMap instanceof Map)) return bindingMap;

  const idCounts = new Map<string, number>();
  for (const rawBot of request.bots) {
    if (isPlainObject(rawBot) && typeof rawBot.id === 'string' && LOCAL_BOT_ID_PATTERN.test(rawBot.id)) {
      idCounts.set(rawBot.id, (idCounts.get(rawBot.id) ?? 0) + 1);
    }
  }
  const aliasCollisionIndexes = lowercaseCollisionIndexes(request.bots, root.approvedBotsRoot);

  const outcomes: BotOutcome[] = [];
  for (let index = 0; index < request.bots.length; index += 1) {
    const rawBot = request.bots[index];
    const bot = isPlainObject(rawBot) ? rawBot : null;
    const rawId = bot && typeof bot.id === 'string' ? bot.id : '';
    const rawName = bot && typeof bot.name === 'string' ? bot.name : '';
    if (rawId && LOCAL_BOT_ID_PATTERN.test(rawId) && (idCounts.get(rawId) ?? 0) > 1) {
      outcomes.push(unresolvedBot(rawId, rawName, 'duplicate-bot-id', 'local bot list contains the same ID more than once'));
      continue;
    }
    if (aliasCollisionIndexes.has(index)) {
      outcomes.push(unresolvedBot(
        rawId,
        rawName,
        'alias-collision',
        'more than one local bot name maps to the same lowercase home folder',
      ));
      continue;
    }
    outcomes.push(resolveOneBot(root.approvedBotsRoot, rawBot, bindingMap));
  }

  // Two different bot IDs must never resolve to the same home folder.
  const homeGroups = new Map<string, number[]>();
  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index];
    if (outcome.kind !== 'target') continue;
    const key = `${outcome.target.homeIdentity.volumeSerial}\u0000${outcome.target.homeIdentity.fileId}\u0000${outcome.target.physicalHome}`;
    const group = homeGroups.get(key);
    if (group) group.push(index);
    else homeGroups.set(key, [index]);
  }
  const duplicateHomeIndexes = new Set<number>();
  for (const group of homeGroups.values()) {
    if (group.length > 1) {
      for (const index of group) duplicateHomeIndexes.add(index);
    }
  }

  const targets: LocalBotTarget[] = [];
  const unresolved: UnresolvedLocalBot[] = [];
  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index];
    if (outcome.kind === 'unresolved') {
      unresolved.push(outcome.unresolved);
      continue;
    }
    if (duplicateHomeIndexes.has(index)) {
      unresolved.push({
        botId: outcome.target.botId,
        botName: outcome.target.botName,
        reason: 'duplicate-home',
        message: 'more than one local bot resolves to the same home folder',
      });
      continue;
    }
    targets.push(outcome.target);
  }
  return { ok: true, approvedBotsRoot: root.approvedBotsRoot, targets, unresolved };
}

export interface ResolveLocalBotTargetRequest {
  readonly approvedBotsRoot: string;
  readonly bots: readonly LocalBotListEntry[];
  readonly localBotId: string;
  readonly bindings?: readonly LocalBotHomeBinding[];
}

/**
 * Server lookup of one local bot by its actual returned local ID (never by
 * name or a name-derived fallback ID).
 */
export async function resolveLocalBotTarget(
  request: ResolveLocalBotTargetRequest,
): Promise<LocalBotTargetResult> {
  if (!isPlainObject(request)) {
    return targetFailure('invalid-request', 'local bot target request is invalid');
  }
  if (typeof request.localBotId !== 'string' || !LOCAL_BOT_ID_PATTERN.test(request.localBotId)) {
    return targetFailure('invalid-bot-id', 'local bot ID is missing or invalid');
  }
  if (!Array.isArray(request.bots)) {
    return targetFailure('invalid-request', 'local bot list must be an array');
  }
  const matches = request.bots.filter(
    (entry) => isPlainObject(entry) && entry.id === request.localBotId,
  );
  if (matches.length === 0) {
    return targetFailure('bot-not-listed', 'local bot ID is not in the local bot list');
  }
  if (matches.length > 1) {
    return targetFailure('duplicate-bot-id', 'local bot list contains the same ID more than once');
  }
  const listed = await resolveLocalBotTargets({
    approvedBotsRoot: request.approvedBotsRoot,
    bots: request.bots,
    ...(request.bindings === undefined ? {} : { bindings: request.bindings }),
  });
  if (!listed.ok) return listed;
  const target = listed.targets.find((entry) => entry.botId === request.localBotId);
  if (target) return { ok: true, code: TARGET_VERIFIED, target };
  const unresolved = listed.unresolved.find((entry) => entry.botId === request.localBotId);
  return targetFailure(
    unresolved?.reason ?? 'missing-home',
    unresolved?.message ?? 'local bot home could not be resolved',
  );
}

export interface ConfirmLocalBotTargetExpected {
  readonly botId: string;
  readonly homeName: string;
  readonly physicalHome: string;
  readonly homeIdentity: LocalBotHomeIdentity;
}

export interface ConfirmLocalBotTargetRequest extends ResolveLocalBotTargetRequest {
  /** Target path and home identity shown in the preview the owner confirmed. */
  readonly expected: ConfirmLocalBotTargetExpected;
}

/**
 * Re-resolves by local ID under the approved root and requires the same home
 * name, canonical path and home identity that the preview displayed. A changed,
 * replaced, linked or aliased home is refused as `identity-mismatch` or its
 * resolution failure reason.
 */
export async function confirmLocalBotTarget(
  request: ConfirmLocalBotTargetRequest,
): Promise<LocalBotTargetResult> {
  if (!isPlainObject(request) || !isPlainObject(request.expected)) {
    return targetFailure('invalid-request', 'local bot confirm request is invalid');
  }
  const expected = request.expected;
  if (
    typeof expected.botId !== 'string'
    || typeof expected.homeName !== 'string'
    || typeof expected.physicalHome !== 'string'
    || !isPlainObject(expected.homeIdentity)
    || typeof expected.homeIdentity.volumeSerial !== 'string'
    || typeof expected.homeIdentity.fileId !== 'string'
  ) {
    return targetFailure('invalid-request', 'confirmed bot home identity is incomplete');
  }
  const resolved = await resolveLocalBotTarget(request);
  if (!resolved.ok) return resolved;
  const target = resolved.target;
  if (
    target.botId !== expected.botId
    || target.homeName !== expected.homeName
    || target.physicalHome !== expected.physicalHome
    || target.homeIdentity.volumeSerial !== expected.homeIdentity.volumeSerial
    || target.homeIdentity.fileId !== expected.homeIdentity.fileId
  ) {
    return targetFailure('identity-mismatch', 'local bot home identity does not match the confirmed preview');
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Server-listed folders for owner binding
// ---------------------------------------------------------------------------

export interface LocalBotHomeFolderCandidate {
  readonly homeName: string;
  readonly physicalHome: string;
  readonly homeIdentity: LocalBotHomeIdentity;
}

export interface UnresolvedBotHomeFolder {
  readonly name: string;
  readonly reason: LocalBotFailureReason;
  readonly message: string;
}

export type ListBotHomeFoldersResult =
  | {
    readonly ok: true;
    readonly approvedBotsRoot: string;
    readonly folders: readonly LocalBotHomeFolderCandidate[];
    readonly skipped: readonly UnresolvedBotHomeFolder[];
  }
  | LocalBotTargetFailure;

/**
 * Lists existing direct child folders under the approved root that pass the
 * same canonical-child and link/alias checks, for the owner to choose when
 * binding a bot whose listed name does not resolve. Files, links and unsafe
 * names are reported in `skipped`, never offered as bindable folders.
 */
export async function listBindableBotHomeFolders(approvedBotsRootInput: unknown): Promise<ListBotHomeFoldersResult> {
  const root = validateApprovedLocalBotsRoot(approvedBotsRootInput);
  if (!root.ok) return root;
  let names: string[];
  try {
    names = fs.readdirSync(root.approvedBotsRoot);
  } catch {
    return targetFailure('unsafe-bots-root', 'approved local bots root could not be listed');
  }
  names.sort((left, right) => left.localeCompare(right, 'en'));
  const folders: LocalBotHomeFolderCandidate[] = [];
  const skipped: UnresolvedBotHomeFolder[] = [];
  for (const name of names) {
    const safeName = /[\u0000-\u001f\u007f]/.test(name) ? '<unsafe-name>' : name;
    const segment = validateHomeSegment(name, root.approvedBotsRoot, 'invalid-bot-name');
    if (!segment.ok) {
      skipped.push({ name: safeName, reason: segment.reason, message: segment.message });
      continue;
    }
    const resolved = resolveHomeCandidate(root.approvedBotsRoot, segment.name);
    if (!resolved.ok) {
      skipped.push({ name: safeName, reason: resolved.reason, message: resolved.message });
      continue;
    }
    folders.push({
      homeName: resolved.homeName,
      physicalHome: resolved.physicalHome,
      homeIdentity: resolved.homeIdentity,
    });
  }
  return { ok: true, approvedBotsRoot: root.approvedBotsRoot, folders, skipped };
}

// ---------------------------------------------------------------------------
// Restore matching to the same bot ID (with explicit removed-bot preview)
// ---------------------------------------------------------------------------

export interface RestoreBotPreview {
  readonly packBotId: string;
  readonly localBotId: string;
  readonly packBotName: string;
  readonly localBotName: string;
  /** Identity of the verified destination folder shown during preview. */
  readonly destinationHomeIdentity: string;
}

export type RestoreBotMatchFailureReason =
  | 'invalid-request'
  | 'local-bot-not-listed'
  | 'pack-bot-not-removed'
  | 'removed-bot-confirmation-required';

export type RestoreBotMatchResult =
  | { readonly ok: true; readonly sameBotId: true; readonly preview: null }
  | { readonly ok: true; readonly sameBotId: false; readonly preview: RestoreBotPreview }
  | {
    readonly ok: false;
    readonly code: typeof HOME_UNVERIFIED;
    readonly reason: RestoreBotMatchFailureReason;
    readonly message: string;
    readonly preview: RestoreBotPreview | null;
  };

export interface MatchRestoreBotRequest {
  readonly packBotId: string;
  readonly packBotName: string;
  readonly localBotId: string;
  readonly localBotName: string;
  /** Actual current local bot IDs from the explicit local list, proving removal. */
  readonly currentLocalBotIds: readonly string[];
  /** Identity returned by resolving the selected local bot's destination folder. */
  readonly destinationHomeIdentity: string;
  /** The names shown in the preview the owner confirmed, when the ID differs. */
  readonly confirmedPreview?: RestoreBotPreview;
}

/**
 * Matches a backup pack to a local bot by the same bot ID. A different local
 * bot ID is accepted only when the actual current local bot list proves the
 * pack bot ID is removed and the confirmed preview names equal both names.
 */
export function matchRestoreBotTarget(request: MatchRestoreBotRequest): RestoreBotMatchResult {
  const invalid = (): RestoreBotMatchResult => ({
    ok: false,
    code: HOME_UNVERIFIED,
    reason: 'invalid-request',
    message: 'restore bot match request is invalid',
    preview: null,
  });
  if (!isPlainObject(request)) return invalid();
  const validName = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
  if (
    typeof request.packBotId !== 'string'
    || !LOCAL_BOT_ID_PATTERN.test(request.packBotId)
    || typeof request.localBotId !== 'string'
    || !LOCAL_BOT_ID_PATTERN.test(request.localBotId)
    || !validName(request.packBotName)
    || !validName(request.localBotName)
    || typeof request.destinationHomeIdentity !== 'string'
    || request.destinationHomeIdentity.length === 0
    || request.destinationHomeIdentity.length > 512
    || !Array.isArray(request.currentLocalBotIds)
    || !request.currentLocalBotIds.every(
      (entry) => typeof entry === 'string' && LOCAL_BOT_ID_PATTERN.test(entry),
    )
  ) {
    return invalid();
  }
  const currentLocalBotIds = request.currentLocalBotIds;
  if (!currentLocalBotIds.includes(request.localBotId)) {
    return {
      ok: false,
      code: HOME_UNVERIFIED,
      reason: 'local-bot-not-listed',
      message: 'local bot ID is not in the current local bot list',
      preview: null,
    };
  }
  if (request.packBotId === request.localBotId) {
    return { ok: true, sameBotId: true, preview: null };
  }
  if (currentLocalBotIds.includes(request.packBotId)) {
    return {
      ok: false,
      code: HOME_UNVERIFIED,
      reason: 'pack-bot-not-removed',
      message: 'the pack bot ID is still in the local bot list; restore to the same bot ID',
      preview: null,
    };
  }
  const preview: RestoreBotPreview = {
    packBotId: request.packBotId,
    localBotId: request.localBotId,
    packBotName: request.packBotName,
    localBotName: request.localBotName,
    destinationHomeIdentity: request.destinationHomeIdentity,
  };
  const confirmed = request.confirmedPreview;
  if (
    !isPlainObject(confirmed)
    || confirmed.packBotId !== preview.packBotId
    || confirmed.localBotId !== preview.localBotId
    || confirmed.packBotName !== preview.packBotName
    || confirmed.localBotName !== preview.localBotName
    || confirmed.destinationHomeIdentity !== preview.destinationHomeIdentity
  ) {
    return {
      ok: false,
      code: HOME_UNVERIFIED,
      reason: 'removed-bot-confirmation-required',
      message: 'a removed bot pack can restore into this new local bot only after both names are previewed and confirmed',
      preview,
    };
  }
  return { ok: true, sameBotId: false, preview };
}

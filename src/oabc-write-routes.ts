// OABC B2 write, recovery, keep and approval route handlers.
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defaultCliRunner, listLocalBots, type CliRunner } from './adapters/orca-cli';
import type { LockLease } from './oabc-locks';
import { loadRulesStore } from './oabc-rules-store';
import { renderRulesSoulSafe } from './oabc-rules-render';
import {
  confirmLocalBotTarget, matchRestoreBotTarget, resolveLocalBotTarget, resolveLocalBotTargets,
  type ConfirmLocalBotTargetExpected, type LocalBotTarget, type LocalBotTargetResult,
  type RestoreBotPreview,
} from './oabc-rules-target';
import { isFakeRemoteAccessRunner } from './remote-access';
import {
  planVerifiedRestore, type RestoreBotBinding, type RestoreMapping, type RestorePlanBotBinding,
} from './oabc-backup-restore';
import {
  isSecretFindingApproved, openVerifiedBackupReader, readStableTextFile, readVerifiedBackupFile,
  scanSecretPathLabel, scanSecretText, verifyBackupSnapshot,
  type BackupCategory, type BackupManifest, type BackupOmission, type BackupRootCapability,
} from './oabc-backup';
import {
  resolveBackupFolderForUse, type BackupFolderOkResult, type BackupFolderUseResult, type BackupProtectedRoots,
  type BackupSameDiskProbe,
} from './oabc-backup-folder';
import {
  createOabcFreshCheckpoint, executeOabcRecovery, verifyOabcCheckpointUnderLock,
  verifyOabcPackUnderLock, type OabcFreshCheckpointOptions, type OabcFreshCheckpointResult,
  type OabcVerifiedCheckpoint,
} from './oabc-bot-recovery';
import {
  OABC_WRITE_CONFLICT_TEXT, OABC_WRITE_FOLDER_REQUIRED_TEXT, OABC_WRITE_HELPER_UNAVAILABLE_TEXT,
  OABC_WRITE_INTERRUPTED_TEXT,
  OABC_WRITE_PATH_UNSUPPORTED_TEXT, OABC_WRITE_UNTOUCHED_TEXT, executeOabcWriteTransaction,
  keepOabcInterruptedWrite, listOabcMarkers, oabcManifestKeyForPath, parseOabcKeptRelativePath,
  preflightOabcSwapHelper, preflightOabcWritePaths, readOabcMarker, readState, resolveOabcKeptPath,
  runOabcSwapHelper, writeOutcome,
  type OabcCheckpointInfo, type OabcExpectedLeaf, type OabcObservedLeaf, type OabcSwapHelperRunner,
  type OabcTransactionChange, type OabcWriteOutcome,
} from './oabc-bot-write';
import { checkContainedPath } from './oabc-path-guard';
import { OABC_BUSY_TEXT, withOabcJobLock, type OabcJobLockResult } from './oabc-write';
import { handleOabcSecretApprovalRoute, loadOabcSecretApprovals } from './oabc-secret-approvals';
import {
  getOabcFeatureFlags, isOabcSecretApprovalEnabled, isOabcWriteKindEnabled, type FeatureFlags,
} from './oabc-feature-flags';
import type { OwnerCredentialProof } from './types';
import type { ApiRouteContext } from './routes';

export interface OabcWriteRuntime {
  flags?: Pick<FeatureFlags, 'isEnabled'>; approvedBotsRoot?: string;
  protectedRoots?: BackupProtectedRoots | null | Promise<BackupProtectedRoots | null>
    | ((ctx: ApiRouteContext) => BackupProtectedRoots | null | Promise<BackupProtectedRoots | null>);
  /** Test-only separate-disk override; production leaves this undefined so the probe fails closed. */
  sameDiskProbe?: BackupSameDiskProbe;
  runner?: OabcSwapHelperRunner;
  createCheckpoint?: (options: OabcFreshCheckpointOptions) => Promise<OabcFreshCheckpointResult>;
  verifyOwnerReauth?: (ctx: ApiRouteContext, body: Record<string, any> | null) => Promise<OwnerCredentialProof | null>;
  sendJson: (res: ServerResponse, status: number, data: unknown) => void;
  readJsonBody: (req: IncomingMessage, limitBytes: number) => Promise<unknown>;
  isJsonContentType: (req: IncomingMessage) => boolean;
  unsupportedMediaType: () => Error;
}
type OabcFlagSet = Pick<FeatureFlags, 'isEnabled'>;
type OabcPlanFile = {
  path: string; sourcePath: string; bytes: Buffer; sha256: string;
  status: 'create' | 'replace' | 'unchanged'; expected: OabcExpectedLeaf;
};
type OabcPlanDiffEntry = {
  path: string; status: string; bytes: number; sha256: string | null;
  before: OabcExpectedLeaf; lineDiff: OabcPreviewDiff;
};
interface OabcPlan {
  kind: 'rules' | 'restore'; target: LocalBotTarget; capability: BackupRootCapability; files: OabcPlanFile[];
  removable: { path: string; expected: OabcExpectedLeaf }[]; binding: Record<string, unknown>;
  diff: OabcPlanDiffEntry[]; diffTruncated: boolean; newer: string[]; manifest?: BackupManifest;
  sourceRef?: { category: BackupCategory; backupId: string; manifestSha256: string };
  executionMappings: RestoreMapping[];
}
type OabcCtxOk = { ok: true; target: LocalBotTarget; folder: BackupFolderOkResult; botIds: readonly string[] };
type OabcCtxFailure = { ok: false; status: number; code: string; error: string };
type OabcPackFile = { path: string; bytes: Buffer; sha256: string };
type OabcRequestBody = Record<string, any> | null;
type OabcReply = { status: number; body: unknown };
type OabcRouteTask = (body: OabcRequestBody, lease: LockLease | null, flags: OabcFlagSet) => Promise<OabcReply | null>;
type OabcFlagCheck = (flags: OabcFlagSet, body: OabcRequestBody) => boolean;
type OabcSensitiveReauth = {
  operation: OabcOwnerReauthOperation;
  /** The preview POST also accepts a fresh owner password via verifyOwnerReauth. */
  allowPassword?: boolean;
};
type OabcRouteSpec = {
  body?: boolean; owner?: boolean; lock?: boolean; disabled: string;
  flag: OabcFlagCheck; validate?: (body: OabcRequestBody) => boolean;
  /** Sensitive reads/previews require a short-lived session+operation owner grant. */
  reauth?: OabcSensitiveReauth;
};
const OABC_BODY_LIMIT = 16 * 1024;

/**
 * OABC sensitive read/preview operations that need short-lived owner proof.
 * Values are the registered route IDs so the grant endpoint and each route
 * share one closed operation vocabulary.
 */
export const OABC_OWNER_REAUTH_OPERATIONS = Object.freeze([
  'oabc-write-preview',
  'oabc-write-interrupted',
  'oabc-backup-settings',
  'oabc-backup-status',
  'oabc-bots',
  'oabc-backup-packs',
] as const);
export type OabcOwnerReauthOperation = (typeof OABC_OWNER_REAUTH_OPERATIONS)[number];
export const OABC_OWNER_REAUTH_HEADER = 'x-oabc-reauth';
export const OABC_OWNER_REAUTH_TTL_MS = 30_000;
const OABC_OWNER_REAUTH_MAX_GRANTS = 256;
const OABC_OWNER_REAUTH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type OabcOwnerReauthGrantRecord = {
  operation: OabcOwnerReauthOperation;
  sessionKey: string;
  credentialKey: string;
  issuedAt: number;
  expiresAt: number;
};
// Grants are per Store (so test servers and real servers stay isolated) and
// keyed by the SHA-256 of the opaque token: raw tokens are never stored.
const oabcOwnerReauthGrants = new WeakMap<object, Map<string, OabcOwnerReauthGrantRecord>>();

export function isOabcOwnerReauthOperation(value: unknown): value is OabcOwnerReauthOperation {
  return typeof value === 'string' && (OABC_OWNER_REAUTH_OPERATIONS as readonly string[]).includes(value);
}

function oabcOwnerReauthStore(ctx: ApiRouteContext): Map<string, OabcOwnerReauthGrantRecord> {
  let grants = oabcOwnerReauthGrants.get(ctx.store as unknown as object);
  if (!grants) {
    grants = new Map();
    oabcOwnerReauthGrants.set(ctx.store as unknown as object, grants);
  }
  return grants;
}

function oabcOwnerReauthNow(ctx: ApiRouteContext): number {
  return typeof ctx.now === 'function' ? ctx.now() : Date.now();
}

function oabcOwnerReauthSessionKey(ctx: ApiRouteContext): string | null {
  const auth = ctx.auth;
  if (!auth || auth.authenticated !== true) return null;
  // Passwordless loopback-bypass has no per-caller session or device identity,
  // so it is rejected for grants rather than collapsing every caller to one
  // shared constant. A password or paired-device session must exist.
  let material: string;
  if (auth.method === 'password' && typeof auth.token === 'string' && auth.token) {
    material = `session:${auth.token}`;
  } else if (auth.method === 'device' && typeof auth.deviceId === 'string' && auth.deviceId) {
    material = `device:${auth.deviceId}`;
  } else {
    return null;
  }
  return createHash('sha256').update(material, 'utf8').digest('hex');
}

function oabcOwnerReauthCredentialKey(proof: OwnerCredentialProof): string {
  return createHash('sha256')
    .update(`${proof.passwordHash}\u0000${proof.passwordSalt}`, 'utf8')
    .digest('hex');
}

function oabcOwnerReauthTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Timing-safe equality for fixed-length SHA-256-binding digests (64 hex chars). */
function oabcOwnerReauthDigestEquals(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
  const leftBytes = Buffer.from(left, 'hex');
  const rightBytes = Buffer.from(right, 'hex');
  if (leftBytes.length !== rightBytes.length || leftBytes.length !== 32) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

function pruneOabcOwnerReauthGrants(
  grants: Map<string, OabcOwnerReauthGrantRecord>, nowMs: number,
): void {
  const expired: string[] = [];
  for (const [hash, record] of grants) {
    if (nowMs >= record.expiresAt) expired.push(hash);
  }
  for (const hash of expired) grants.delete(hash);
  while (grants.size >= OABC_OWNER_REAUTH_MAX_GRANTS) {
    const oldest = grants.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    grants.delete(oldest);
  }
}

/** Mints a short-lived owner grant bound to the current session and operation. */
export function mintOabcOwnerReauthGrant(
  ctx: ApiRouteContext, operation: OabcOwnerReauthOperation, proof: OwnerCredentialProof,
): { grant: string; operation: OabcOwnerReauthOperation; expiresAt: string; expiresAtMs: number } | null {
  if (!ctx.loopbackDirect || ctx.isRemote === true) return null;
  const sessionKey = oabcOwnerReauthSessionKey(ctx);
  if (!sessionKey) return null;
  const nowMs = oabcOwnerReauthNow(ctx);
  const grants = oabcOwnerReauthStore(ctx);
  pruneOabcOwnerReauthGrants(grants, nowMs);
  const grant = randomBytes(32).toString('base64url');
  const expiresAtMs = nowMs + OABC_OWNER_REAUTH_TTL_MS;
  grants.set(oabcOwnerReauthTokenHash(grant), {
    operation,
    sessionKey,
    credentialKey: oabcOwnerReauthCredentialKey(proof),
    issuedAt: nowMs,
    expiresAt: expiresAtMs,
  });
  return { grant, operation, expiresAt: new Date(expiresAtMs).toISOString(), expiresAtMs };
}

/** Extracts a grant from the dedicated header or a preview request body. */
export function extractOabcOwnerReauthGrant(
  ctx: ApiRouteContext, body: OabcRequestBody,
): string | null {
  const rawHeader = ctx.req?.headers?.[OABC_OWNER_REAUTH_HEADER];
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof headerValue === 'string' && headerValue.trim()) return headerValue.trim();
  if (body) {
    for (const key of ['reauthGrant', 'grant'] as const) {
      const value = body[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return null;
}

export type OabcOwnerReauthVerification =
  | { ok: true; proof: OwnerCredentialProof }
  | { ok: false; code: 'OWNER_REAUTH_INVALID'; error: string };

/**
 * Verifies and consumes a single-use grant on direct loopback: the record
 * must exist, be unexpired, match this exact operation, belong to the current
 * session and still match the current owner credential (a password rotation
 * invalidates it). Successful verification deletes the record so a grant can
 * never be replayed within its TTL.
 */
export async function verifyOabcOwnerReauthGrant(
  ctx: ApiRouteContext, operation: OabcOwnerReauthOperation, grant: string,
): Promise<OabcOwnerReauthVerification> {
  const invalid = (error = 'owner re-authentication proof is invalid or expired'): OabcOwnerReauthVerification => ({
    ok: false, code: 'OWNER_REAUTH_INVALID', error,
  });
  if (!ctx.loopbackDirect || ctx.isRemote === true) return invalid();
  if (typeof grant !== 'string' || !OABC_OWNER_REAUTH_TOKEN_PATTERN.test(grant)) return invalid();
  const sessionKey = oabcOwnerReauthSessionKey(ctx);
  if (!sessionKey) return invalid();
  const grants = oabcOwnerReauthGrants.get(ctx.store as unknown as object);
  if (!grants) return invalid();
  const hash = oabcOwnerReauthTokenHash(grant);
  const record = grants.get(hash);
  if (!record) return invalid();
  const nowMs = oabcOwnerReauthNow(ctx);
  if (nowMs >= record.expiresAt) {
    grants.delete(hash);
    return invalid();
  }
  if (record.operation !== operation || !oabcOwnerReauthDigestEquals(record.sessionKey, sessionKey)) {
    return invalid();
  }
  let current: { passwordHash?: string; passwordSalt?: string };
  try {
    current = await ctx.store.getOwnerCredentialProof();
  } catch {
    return invalid();
  }
  // Re-check ownership and expiry after the await so overlapping verifiers
  // cannot both consume the same grant. The check and delete below have no
  // intervening await and are therefore atomic in this event loop.
  if (grants.get(hash) !== record) return invalid();
  const afterAwaitMs = oabcOwnerReauthNow(ctx);
  if (afterAwaitMs >= record.expiresAt) {
    if (grants.get(hash) === record) grants.delete(hash);
    return invalid();
  }
  if (!current.passwordHash || !current.passwordSalt) return invalid();
  const proof: OwnerCredentialProof = {
    passwordHash: current.passwordHash,
    passwordSalt: current.passwordSalt,
  };
  if (!oabcOwnerReauthDigestEquals(oabcOwnerReauthCredentialKey(proof), record.credentialKey)) {
    if (grants.get(hash) === record) grants.delete(hash);
    return invalid('owner credential changed; owner re-authentication proof is stale');
  }
  // Single-use: consume only after every binding check succeeds.
  if (grants.get(hash) !== record) return invalid();
  grants.delete(hash);
  return { ok: true, proof };
}

function asRecord(value: unknown): OabcRequestBody {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : null;
}
function oabcFailReply(status: number, code: string, error: string, extra: object = {}): OabcReply {
  return { status, body: { ok: false, code, error, ...extra } };
}
function oabcFail(ctx: ApiRouteContext, rt: OabcWriteRuntime, status: number, code: string, error: string, extra: object = {}): void {
  const reply = oabcFailReply(status, code, error, extra);
  rt.sendJson(ctx.res, reply.status, reply.body);
}
function oabcSendReply(ctx: ApiRouteContext, rt: OabcWriteRuntime, reply: OabcReply | null): void {
  if (reply) rt.sendJson(ctx.res, reply.status, reply.body);
}
function oabcOutcomeReply(outcome: OabcWriteOutcome): OabcReply {
  const normalized = outcome.code === 'busy' ? writeOutcome('busy', [], null, OABC_BUSY_TEXT) : outcome;
  if (normalized.code === 'helper-unavailable') {
    return {
      status: 409,
      body: {
        ...normalized,
        ok: false,
        code: 'SWAP_HELPER_UNAVAILABLE',
        outcomeCode: 'helper-unavailable',
        error: normalized.text,
      },
    };
  }
  const status = normalized.code === 'done' || normalized.code === 'untouched' ? 200 : 409;
  return { status, body: normalized };
}
function oabcValid(ctx: ApiRouteContext, rt: OabcWriteRuntime, ok: boolean, error: string): boolean {
  if (ok) return true;
  oabcFail(ctx, rt, 400, 'INVALID_INPUT', error);
  return false;
}
function oabcStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}
function oabcPack(value: unknown): { category: BackupCategory; backupId: string } | null {
  const pack = asRecord(value);
  if (!pack || typeof pack.category !== 'string' || typeof pack.backupId !== 'string') return null;
  return { category: pack.category as BackupCategory, backupId: pack.backupId };
}
export async function runOabcRoute(
  ctx: ApiRouteContext, rt: OabcWriteRuntime, spec: OabcRouteSpec, task: OabcRouteTask,
): Promise<void> {
  const directLoopback = ctx.loopbackDirect && ctx.isRemote !== true;
  if (!directLoopback) {
    if (spec.reauth && extractOabcOwnerReauthGrant(ctx, null) !== null) {
      return oabcFail(ctx, rt, 403, 'OWNER_REAUTH_INVALID', 'owner re-authentication proof is not valid on this request');
    }
    return oabcFail(ctx, rt, 403, 'PC_ONLY_ACTION', 'available only on the owner PC');
  }
  let body: OabcRequestBody = null;
  if (spec.body) {
    if (!rt.isJsonContentType(ctx.req)) throw rt.unsupportedMediaType();
    body = asRecord(await rt.readJsonBody(ctx.req, OABC_BODY_LIMIT));
    if (!body) return oabcFail(ctx, rt, 400, 'INVALID_INPUT', 'request body must be an object');
  }
  const flags = rt.flags ?? getOabcFeatureFlags();
  if (!spec.flag(flags, body)) return oabcFail(ctx, rt, 403, 'FEATURE_DISABLED', spec.disabled);
  if (spec.validate && !spec.validate(body)) return;
  let proof: OwnerCredentialProof | null = null;
  let proofFromGrant = false;
  if (spec.owner) {
    if (typeof rt.verifyOwnerReauth !== 'function') {
      return oabcFail(ctx, rt, 403, 'OWNER_REAUTH_REQUIRED', 'owner verification is unavailable');
    }
    proof = await rt.verifyOwnerReauth(ctx, body);
    if (!proof) return;
  }
  if (spec.reauth) {
    const grant = extractOabcOwnerReauthGrant(ctx, body);
    if (grant !== null) {
      const verified = await verifyOabcOwnerReauthGrant(ctx, spec.reauth.operation, grant);
      if (!verified.ok) return oabcFail(ctx, rt, 403, verified.code, verified.error);
      proof = verified.proof;
      proofFromGrant = true;
    } else if (spec.reauth.allowPassword === true) {
      if (!body || typeof body.currentPassword !== 'string' || body.currentPassword.length === 0) {
        return oabcFail(ctx, rt, 403, 'OWNER_REAUTH_REQUIRED', 'owner re-authentication is required for this action');
      }
      if (typeof rt.verifyOwnerReauth !== 'function') {
        return oabcFail(ctx, rt, 403, 'OWNER_REAUTH_REQUIRED', 'owner verification is unavailable');
      }
      proof = await rt.verifyOwnerReauth(ctx, body);
      if (!proof) return;
    } else {
      return oabcFail(ctx, rt, 403, 'OWNER_REAUTH_REQUIRED', 'owner re-authentication is required for this action');
    }
  }
  if (spec.lock === false) {
    let reply: OabcReply | null;
    try {
      reply = await task(body, null, flags);
    } catch {
      return oabcFail(ctx, rt, 500, 'INTERNAL_ERROR', 'request failed');
    }
    return oabcSendReply(ctx, rt, reply);
  }
  let observedReply: OabcReply | null = null;
  let taskThrew = false;
  const invokeTask = async (lease: LockLease | null): Promise<OabcReply | null> => {
    try {
      return await task(body, lease, flags);
    } catch (error) {
      taskThrew = true;
      throw error;
    }
  };
  let locked: OabcJobLockResult<OabcReply | null>;
  try {
    locked = await withOabcJobLock(ctx.store.root, async (lease) => {
      if (!proof) {
        observedReply = await invokeTask(lease);
        return observedReply;
      }
      return ctx.store.withSettingsMutationGuard(async (guard) => {
        const current = await guard.read();
        if (current.passwordHash !== proof!.passwordHash || current.passwordSalt !== proof!.passwordSalt) {
          // Grant-backed routes keep the same 403 code as grant verification;
          // the legacy password path keeps its established 409 code.
          observedReply = proofFromGrant
            ? oabcFailReply(403, 'OWNER_REAUTH_INVALID', 'owner credential changed; owner re-authentication proof is stale')
            : oabcFailReply(409, 'OWNER_REAUTH_STALE', 'owner credential changed; try again');
          return observedReply;
        }
        observedReply = await invokeTask(lease);
        return observedReply;
      });
    });
  } catch {
    if (taskThrew) return oabcFail(ctx, rt, 500, 'INTERNAL_ERROR', 'request failed');
    return oabcFail(ctx, rt, 500, 'LOCK_FAILED', 'job lock failed');
  }
  if (!locked.ok) {
    if (locked.busy) return oabcSendReply(ctx, rt, oabcOutcomeReply(writeOutcome('busy', [], null, OABC_BUSY_TEXT)));
    if (taskThrew) return oabcFail(ctx, rt, 500, 'INTERNAL_ERROR', 'request failed');
    if (locked.code === 'RELEASE_FAILED' && observedReply !== null) {
      const reply = observedReply as OabcReply;
      const replyBody = asRecord(reply.body);
      if (replyBody !== null && replyBody.ok === false) return oabcSendReply(ctx, rt, reply);
    }
    return oabcFail(ctx, rt, 500, 'LOCK_FAILED', 'job lock failed');
  }
  oabcSendReply(ctx, rt, locked.value);
}
const oabcBotsRoot = (rt: OabcWriteRuntime): string => rt.approvedBotsRoot ?? path.join(os.homedir(), '.orca', 'bots');
/**
 * Local Orca CLI reads need the real local CLI runner, not the built-in fake
 * remote-access provider used outside a live installation. The choice is based
 * on explicit runner provenance: only the built-in fake provider is replaced.
 * Any injected runner (and its failures) is preserved untouched.
 */
export function localBotsCliRunner(ctx: Pick<ApiRouteContext, 'cliRunner'>): CliRunner {
  return isFakeRemoteAccessRunner(ctx.cliRunner) ? defaultCliRunner : ctx.cliRunner;
}
async function oabcProtectedRoots(
  ctx: ApiRouteContext, rt: OabcWriteRuntime, approvedBotsRoot: string, homes: readonly string[],
): Promise<BackupProtectedRoots | null> {
  const raw = rt.protectedRoots;
  let configured: BackupProtectedRoots | null | undefined;
  try {
    configured = typeof raw === 'function' ? await raw(ctx) : await raw;
  } catch {
    return null;
  }
  if (!configured) return null;
  if (!Array.isArray(configured.botHomes) || !Array.isArray(configured.install)
    || !Array.isArray(configured.sharedOrSynced) || !Array.isArray(configured.checkout)) return null;
  if (configured.install.length === 0 || configured.checkout.length === 0) return null;
  const botHomes = [...new Set([...configured.botHomes, approvedBotsRoot, ...homes])];
  if (botHomes.length === 0) return null;
  return {
    botHomes,
    install: [...configured.install],
    sharedOrSynced: [...configured.sharedOrSynced],
    checkout: [...configured.checkout],
  };
}
function oabcSha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function oabcHomePathToken(physicalHome: string): string {
  return `home_${oabcSha256Hex(Buffer.from(physicalHome, 'utf8'))}`;
}
function oabcSafeDisplayLabel(label: string): string {
  const scan = scanSecretPathLabel(label);
  return scan.matched ? scan.maskedLabel : label;
}
function oabcSecretLabel(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && scanSecretPathLabel(value).matched;
}
function oabcUnsafeTargetLabels(target: LocalBotTarget): boolean {
  return oabcSecretLabel(target.homeName) || oabcSecretLabel(target.botName);
}
function oabcUnsafeManifestLabels(manifest: BackupManifest): boolean {
  return oabcSecretLabel(manifest.botName) || manifest.files.some((entry) => oabcSecretLabel(entry.path));
}
function oabcSafeDisplayOmission(omission: BackupOmission): BackupOmission {
  return {
    ...omission,
    ...(omission.path !== null ? { path: oabcSafeDisplayLabel(omission.path) } : {}),
    ...(omission.folder !== null ? { folder: oabcSafeDisplayLabel(omission.folder) } : {}),
  };
}
function oabcPreviewOmissions(plan: OabcPlan): readonly BackupOmission[] {
  return (plan.manifest?.omissions ?? []).map(oabcSafeDisplayOmission);
}
function oabcExpectedTarget(binding: Record<string, any>): ConfirmLocalBotTargetExpected {
  return { botId: binding.localBotId, homeName: binding.homeName, physicalHome: binding.physicalHome, homeIdentity: binding.homeIdentity };
}
async function oabcConfirmLocalTargetWithSafeHome(request: {
  approvedBotsRoot: string; bots: readonly { id: string; name: string }[]; localBotId: string;
  expected: ConfirmLocalBotTargetExpected;
}): Promise<LocalBotTargetResult> {
  const resolved = await resolveLocalBotTarget({
    approvedBotsRoot: request.approvedBotsRoot, bots: request.bots, localBotId: request.localBotId,
  });
  if (!resolved.ok) return resolved;
  if (typeof request.expected.physicalHome !== 'string'
    || request.expected.physicalHome !== oabcHomePathToken(resolved.target.physicalHome)) {
    return {
      ok: false, code: 'HOME_UNVERIFIED', reason: 'identity-mismatch',
      message: 'local bot home identity does not match the confirmed preview',
    };
  }
  return confirmLocalBotTarget({
    approvedBotsRoot: request.approvedBotsRoot, bots: request.bots, localBotId: request.localBotId,
    expected: {
      botId: request.expected.botId, homeName: request.expected.homeName,
      physicalHome: resolved.target.physicalHome, homeIdentity: request.expected.homeIdentity,
    },
  });
}
async function oabcBotContext(
  ctx: ApiRouteContext, rt: OabcWriteRuntime, localBotId: string, expected?: ConfirmLocalBotTargetExpected,
): Promise<OabcCtxOk | OabcCtxFailure> {
  let list: { root: string; bots: { id: string; name: string }[] } | null = null;
  try {
    const listed = await listLocalBots(localBotsCliRunner(ctx));
    list = { root: oabcBotsRoot(rt), bots: listed.bots.map((bot) => ({ id: bot.id, name: bot.name })) };
  } catch {
    list = null;
  }
  if (!list) return { ok: false, status: 502, code: 'BOT_LIST_FAILED', error: 'local bot list could not be read' };
  const resolved = expected
    ? await oabcConfirmLocalTargetWithSafeHome({ approvedBotsRoot: list.root, bots: list.bots, localBotId, expected })
    : await resolveLocalBotTarget({ approvedBotsRoot: list.root, bots: list.bots, localBotId });
  if (!resolved.ok) return { ok: false, status: 409, code: resolved.reason, error: resolved.message };
  if (oabcUnsafeTargetLabels(resolved.target)) {
    return { ok: false, status: 409, code: 'unsafe-label', error: 'a bot label appears to contain secret material' };
  }
  const all = await resolveLocalBotTargets({ approvedBotsRoot: list.root, bots: list.bots });
  const homes = all.ok ? all.targets.map((entry) => entry.physicalHome) : [resolved.target.physicalHome];
  const roots = await oabcProtectedRoots(ctx, rt, list.root, homes);
  if (!roots) return { ok: false, status: 409, code: 'folder-required', error: 'protected roots are unavailable' };
  const folder = await resolveBackupFolderForUse({
    dataDir: ctx.store.root, protectedRoots: roots, sameDiskProbe: rt.sameDiskProbe,
  });
  if (!folder.ok) return { ok: false, status: 409, code: 'folder-required', error: folder.reason };
  return { ok: true, target: resolved.target, folder, botIds: list.bots.map((bot) => bot.id) };
}
function oabcContextFailureReply(failure: OabcCtxFailure): OabcReply {
  if (failure.code === 'folder-required') {
    return oabcOutcomeReply(writeOutcome('folder-required', [], null, OABC_WRITE_FOLDER_REQUIRED_TEXT));
  }
  return oabcFailReply(failure.status, failure.code, failure.error);
}
function oabcExpected(state: OabcObservedLeaf): OabcExpectedLeaf | null {
  if (state.kind === 'absent') return { kind: 'absent' };
  if (state.kind !== 'file') return null;
  return { kind: 'file', bytes: state.bytes, sha256: state.sha256, identity: state.identity };
}
function oabcStatusFor(expected: OabcExpectedLeaf, sha256: string): 'create' | 'replace' | 'unchanged' {
  if (expected.kind === 'absent') return 'create';
  return expected.sha256 === sha256 ? 'unchanged' : 'replace';
}
async function oabcPreviewBeforeSide(
  home: string, relative: string, expected: OabcExpectedLeaf,
): Promise<OabcPreviewDiffSide> {
  if (expected.kind === 'absent') return { kind: 'absent' };
  try {
    const read = await readStableTextFile(path.join(home, ...relative.split('/')), home);
    if (!read.ok) return { kind: read.reason === 'binary' ? 'binary' : 'unreadable' };
    if (read.buffer.length !== expected.bytes || oabcSha256Hex(read.buffer) !== expected.sha256) {
      return { kind: 'changed' };
    }
    return { kind: 'text', text: read.text };
  } catch {
    return { kind: 'unreadable' };
  }
}
function oabcUnchangedLineDiff(): OabcPreviewDiff {
  return { available: true, hunks: [], truncated: false, redactedLines: 0 };
}
function oabcBudgetLimitLineDiff(budget: OabcPreviewDiffBudget): OabcPreviewDiff {
  budget.truncated = true;
  return { available: false, reason: 'limit', hunks: [], truncated: true, redactedLines: 0 };
}
async function oabcPlanFileDiff(
  home: string, relative: string, status: string, bytes: Buffer, sha256: string,
  expected: OabcExpectedLeaf, budget: OabcPreviewDiffBudget,
): Promise<OabcPlanDiffEntry> {
  const displayPath = oabcSafeDisplayLabel(relative);
  if (status === 'unchanged') {
    return { path: displayPath, status, bytes: bytes.length, sha256, before: expected, lineDiff: oabcUnchangedLineDiff() };
  }
  if (oabcPreviewDiffBudgetExhausted(budget)) {
    return {
      path: displayPath, status, bytes: bytes.length, sha256, before: expected,
      lineDiff: oabcBudgetLimitLineDiff(budget),
    };
  }
  const before = await oabcPreviewBeforeSide(home, relative, expected);
  return {
    path: displayPath, status, bytes: bytes.length, sha256, before: expected,
    lineDiff: buildOabcPreviewFileDiff(before, oabcPreviewTextSide(bytes), budget),
  };
}
async function oabcPlanRemovalDiff(
  home: string, relative: string, expected: OabcExpectedLeaf, budget: OabcPreviewDiffBudget,
): Promise<OabcPlanDiffEntry> {
  const displayPath = oabcSafeDisplayLabel(relative);
  if (expected.kind === 'absent') {
    return { path: displayPath, status: 'remove', bytes: 0, sha256: null, before: expected, lineDiff: oabcUnchangedLineDiff() };
  }
  if (oabcPreviewDiffBudgetExhausted(budget)) {
    return {
      path: displayPath, status: 'remove', bytes: 0, sha256: null, before: expected,
      lineDiff: oabcBudgetLimitLineDiff(budget),
    };
  }
  const before = await oabcPreviewBeforeSide(home, relative, expected);
  return {
    path: displayPath, status: 'remove', bytes: 0, sha256: null, before: expected,
    lineDiff: buildOabcPreviewFileDiff(before, { kind: 'absent' }, budget),
  };
}
function oabcRulesDiffLineSanitizer(paths: readonly { value: string; label: string }[]): (line: string) => string {
  const ordered = paths
    .filter((entry) => typeof entry.value === 'string' && entry.value.length > 0)
    .sort((left, right) => right.value.length - left.value.length || (left.value < right.value ? -1 : left.value > right.value ? 1 : 0));
  return (line: string): string => {
    const urls: string[] = [];
    let output = line.replace(/\bhttps?:\/\/[^\s"`<>]+/gi, (match) => {
      const index = urls.length;
      urls.push(match);
      return `\u0000${index}\u0000`;
    });
    output = output.replace(/"(?:[A-Za-z]:[\\/]|\\\\|\/)[^"\r\n]*"/g, '[path]');
    output = output.replace(/'(?:[A-Za-z]:[\\/]|\\\\|\/)[^'\r\n]*'/g, '[path]');
    output = output.replace(/`(?:[A-Za-z]:[\\/]|\\\\|\/)[^`\r\n]*`/g, '[path]');
    for (const entry of ordered) output = output.split(entry.value).join(entry.label);
    output = output.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\r\n`"'<>|]*/g, '[path]');
    output = output.replace(/\\\\[^\s`"'<>|]+/g, '[path]');
    output = output.replace(/(?<![A-Za-z0-9:/<])\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\/?/g, '[path]');
    return output.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => urls[Number(index)] ?? '');
  };
}
function oabcManifestTruncated(plan: OabcPlan): boolean {
  return plan.manifest?.omissionsTruncated === true;
}
async function oabcVerifyPack(
  capability: BackupRootCapability, category: BackupCategory, backupId: string, lease: LockLease,
): Promise<OabcVerifiedCheckpoint | null> {
  if (category === 'pre-change') {
    const verified = await verifyOabcCheckpointUnderLock({ capability, backupId, operationLock: lease });
    return verified.ok ? verified.checkpoint : null;
  }
  const snapshot = await verifyBackupSnapshot({ capability, category, backupId });
  if (!snapshot.ok) return null;
  const pack = { category, backupId, manifestSha256: snapshot.manifestSha256 };
  const verified = await verifyOabcPackUnderLock({ capability, pack, operationLock: lease });
  return verified.ok ? verified.checkpoint : null;
}
async function oabcReadPackFiles(
  capability: BackupRootCapability, checkpoint: OabcVerifiedCheckpoint, paths: readonly string[], lease: LockLease,
): Promise<OabcPackFile[] | null> {
  const opened = await openVerifiedBackupReader({ capability, localCopy: checkpoint.verifiedCopy, operationLock: lease });
  if (!opened.ok) return null;
  try {
    const files: OabcPackFile[] = [];
    for (const sourcePath of paths) {
      const read = await readVerifiedBackupFile(opened.reader, sourcePath);
      if (!read.ok) return null;
      files.push({ path: sourcePath, bytes: read.bytes, sha256: read.sha256 });
    }
    return files;
  } finally {
    opened.reader.close();
  }
}
async function oabcPlanFiles(
  home: string, readFiles: readonly OabcPackFile[], createdAt: string,
): Promise<{ files: OabcPlanFile[]; newer: string[] } | null> {
  const files: OabcPlanFile[] = [];
  for (const item of readFiles) {
    const expected = oabcExpected(await readState(home, item.path));
    if (!expected) return null;
    const status = oabcStatusFor(expected, item.sha256);
    files.push({ path: item.path, sourcePath: item.path, bytes: item.bytes, sha256: item.sha256, status, expected });
  }
  const created = Date.parse(createdAt);
  const newer: string[] = [];
  if (Number.isFinite(created)) {
    for (const file of files) {
      if (file.expected.kind !== 'file') continue;
      try {
        const stat = await fs.stat(path.join(home, ...file.path.split('/')));
        if (stat.mtimeMs > created) newer.push(file.path);
      } catch {
        // destination is no longer readable; the state itself is reported
      }
    }
  }
  return { files, newer };
}
type OabcBotBindingResult =
  | { ok: true; botBinding?: RestoreBotBinding; botPreview: RestoreBotPreview | null }
  | { ok: false; code: string };
function oabcIdentityMappings(paths: readonly string[]): RestoreMapping[] {
  return paths.map((entry) => ({ from: entry, to: entry }));
}
function oabcResolveBotBinding(
  manifest: BackupManifest, target: LocalBotTarget, currentBotIds: readonly string[],
  confirmedPreview?: RestoreBotPreview,
): OabcBotBindingResult {
  if (manifest.botId === undefined) return { ok: true, botPreview: null };
  const botName = typeof manifest.botName === 'string' && manifest.botName.length > 0 ? manifest.botName : null;
  if (manifest.botId === target.botId && botName === null) {
    return { ok: true, botBinding: { mode: 'same-bot', destinationBotId: target.botId }, botPreview: null };
  }
  const matched = matchRestoreBotTarget({
    packBotId: manifest.botId,
    packBotName: botName ?? '',
    localBotId: target.botId,
    localBotName: target.botName,
    currentLocalBotIds: currentBotIds,
    destinationHomeIdentity: `${target.homeIdentity.volumeSerial}:${target.homeIdentity.fileId}`,
    ...(confirmedPreview ? { confirmedPreview } : {}),
  });
  if (!matched.ok) {
    if (matched.reason !== 'removed-bot-confirmation-required' || !matched.preview) {
      return { ok: false, code: matched.reason };
    }
    return {
      ok: true,
      botBinding: { mode: 'replacement-bot', destinationBotId: target.botId, destinationBotName: target.botName },
      botPreview: matched.preview,
    };
  }
  if (matched.sameBotId) {
    return { ok: true, botBinding: { mode: 'same-bot', destinationBotId: target.botId }, botPreview: null };
  }
  const botBinding: RestoreBotBinding = {
    mode: 'replacement-bot', destinationBotId: target.botId, destinationBotName: target.botName,
  };
  return { ok: true, botBinding, botPreview: matched.preview };
}
async function oabcBuildRestorePlan(
  ctx: ApiRouteContext, lease: LockLease, target: LocalBotTarget, folder: BackupFolderOkResult,
  pack: { category: BackupCategory; backupId: string }, botIds: readonly string[],
  scope?: readonly string[], confirmedBotPreview?: RestoreBotPreview,
): Promise<{ plan?: OabcPlan; error?: string }> {
  const verified = await oabcVerifyPack(folder.capability, pack.category, pack.backupId, lease);
  if (!verified) return { error: 'pack-unreadable' };
  const manifest = verified.manifest;
  if (oabcUnsafeManifestLabels(manifest)) return { error: 'unsafe-label' };
  const allPaths = manifest.files.map((entry) => entry.path);
  const paths = scope ? allPaths.filter((item) => scope.includes(item)) : allPaths;
  if (paths.length === 0) return { error: 'empty-selection' };
  const readFiles = await oabcReadPackFiles(folder.capability, verified, paths, lease);
  if (!readFiles) return { error: 'pack-unreadable' };
  const planned = await oabcPlanFiles(target.physicalHome, readFiles, manifest.createdAt);
  if (!planned) return { error: 'destination-unreadable' };
  const botMatch = oabcResolveBotBinding(manifest, target, botIds, confirmedBotPreview);
  if (!botMatch.ok) return { error: botMatch.code };
  const safeMissingOptional = manifest.missingOptional.filter((entry) => !oabcSecretLabel(entry));
  const mappingPaths = [...new Set([...allPaths, ...safeMissingOptional])];
  const mappings = oabcIdentityMappings(mappingPaths);
  const inventory = planned.files.flatMap((file) => file.expected.kind === 'file'
    ? [{ path: file.path, kind: 'file' as const, sha256: file.expected.sha256 }] : []);
  const verifiedRestore = planVerifiedRestore({
    source: { localCopy: verified.verifiedCopy },
    scope: scope ? { mode: 'partial', include: paths } : { mode: 'partial', include: mappingPaths },
    allowedScopes: mappingPaths,
    destinationRoot: target.physicalHome,
    mappings,
    destinationInventory: inventory,
    ...(botMatch.botBinding ? { botBinding: botMatch.botBinding } : {}),
    expectedRevision: 'oabc-route-1', currentRevision: 'oabc-route-1',
  });
  if (!verifiedRestore.ok) return { error: `restore-plan-${verifiedRestore.reason}` };
  const plannedBySource = new Map(planned.files.map((file) => [file.sourcePath, file]));
  const files: OabcPlanFile[] = [];
  for (const operation of verifiedRestore.plan.operations) {
    const file = plannedBySource.get(operation.sourcePath);
    if (!file) return { error: 'restore-plan-inventory' };
    files.push({ ...file, path: operation.destinationRelativePath, status: operation.status });
  }
  const destinations = files.map((file) => ({ path: oabcSafeDisplayLabel(file.path), expected: file.expected }));
  const binding = {
    kind: 'restore', localBotId: target.botId, homeName: target.homeName, physicalHome: oabcHomePathToken(target.physicalHome),
    homeIdentity: target.homeIdentity, pack, packDigest: verified.manifestSha256,
    scope: scope ? paths.map(oabcSafeDisplayLabel) : null, destinations,
    mappings: mappings.map((entry) => ({ from: oabcSafeDisplayLabel(entry.from), to: oabcSafeDisplayLabel(entry.to) })),
    botBinding: verifiedRestore.plan.botBinding, botPreview: botMatch.botPreview,
  };
  const diffBudget = createOabcPreviewDiffBudget();
  const diff: OabcPlanDiffEntry[] = [];
  for (const file of files) {
    diff.push(await oabcPlanFileDiff(
      target.physicalHome, file.path, file.status, file.bytes, file.sha256, file.expected, diffBudget,
    ));
  }
  const sourceRef = { category: pack.category, backupId: pack.backupId, manifestSha256: verified.manifestSha256 };
  const plan: OabcPlan = {
    kind: 'restore', target, capability: folder.capability, files,
    removable: [], binding, diff, diffTruncated: diffBudget.truncated, newer: planned.newer, manifest, sourceRef,
    executionMappings: mappings,
  };
  return { plan };
}
async function oabcBuildRulesPlan(
  ctx: ApiRouteContext, target: LocalBotTarget, folder: BackupFolderOkResult, templateId: string, expectedRevision?: string,
): Promise<{ plan?: OabcPlan; error?: string }> {
  let store;
  try {
    store = loadRulesStore({ dataDir: ctx.store.root });
  } catch {
    return { error: 'rules-store-unavailable' };
  }
  const expected = oabcExpected(await readState(target.physicalHome, 'SOUL.md'));
  if (!expected) return { error: 'destination-unreadable' };
  if (expected.kind === 'absent') return { error: 'soul-missing' };
  const read = await readStableTextFile(path.join(target.physicalHome, 'SOUL.md'), target.physicalHome);
  if (!read.ok) return { error: 'soul-unreadable' };
  if (read.buffer.length !== expected.bytes || oabcSha256Hex(read.buffer) !== expected.sha256) {
    return { error: 'soul-changed' };
  }
  const home = os.homedir();
  const bindings = {
    ORCA_JOBS_DIR: path.join(home, '.orca', 'jobs'), ORCA_BACKUP_DIR: folder.root,
    WORKSPACE_ROOT: path.join(home, 'workspace'), ORCA_LAUNCHER_PATH: path.join(home, '.orca', 'bin', 'run-tool.py'),
  };
  const rendered = renderRulesSoulSafe({ store, templateId, privateMarkdown: read.text, bindings });
  if (!rendered.ok) return { error: `render-${rendered.code}` };
  if (expectedRevision !== undefined && expectedRevision !== rendered.result.sourceRevision) {
    return { error: 'template-revision-mismatch' };
  }
  const sha256 = rendered.result.renderedSha256;
  const status = oabcStatusFor(expected, sha256);
  const file: OabcPlanFile = { path: 'SOUL.md', sourcePath: 'SOUL.md', bytes: rendered.result.bytes, sha256, status, expected };
  const binding = {
    kind: 'rules', localBotId: target.botId, homeName: target.homeName, physicalHome: oabcHomePathToken(target.physicalHome),
    homeIdentity: target.homeIdentity, templateId, templateRevision: rendered.result.sourceRevision,
    destinations: [{ path: 'SOUL.md', expected }],
  };
  const diffBudget = createOabcPreviewDiffBudget();
  const sanitizeLine = oabcRulesDiffLineSanitizer([
    { value: bindings.ORCA_JOBS_DIR, label: '[path:jobs]' },
    { value: bindings.ORCA_BACKUP_DIR, label: '[path:backup]' },
    { value: bindings.WORKSPACE_ROOT, label: '[path:workspace]' },
    { value: bindings.ORCA_LAUNCHER_PATH, label: '[path:launcher]' },
    { value: target.physicalHome, label: '[path:home]' },
    { value: home, label: '[path:user]' },
  ]);
  const lineDiff = buildOabcPreviewFileDiff(
    { kind: 'text', text: read.text }, oabcPreviewTextSide(rendered.result.bytes), diffBudget, sanitizeLine,
  );
  const diff: OabcPlanDiffEntry[] = [{
    path: oabcSafeDisplayLabel('SOUL.md'), status, bytes: file.bytes.length, sha256, before: expected, lineDiff,
  }];
  const plan: OabcPlan = {
    kind: 'rules', target, capability: folder.capability, files: [file], removable: [], binding, diff,
    diffTruncated: diffBudget.truncated, newer: [], executionMappings: [],
  };
  return { plan };
}
const oabcRecoverMode = (value: unknown): 'restore-named' | 'restore-other' | null =>
  value === 'restore-named' || value === 'restore-other' ? value : null;
async function oabcBuildRecoverPlan(
  ctx: ApiRouteContext, lease: LockLease, target: LocalBotTarget, folder: BackupFolderOkResult,
  mode: 'restore-named' | 'restore-other', botIds: readonly string[],
  requestedSource?: { category: BackupCategory; backupId: string }, confirmedBotPreview?: RestoreBotPreview,
): Promise<{ plan?: OabcPlan; error?: string }> {
  const marker = await readOabcMarker(ctx.store.root, target.botId);
  if (marker.status === 'absent' || marker.status === 'invalid-bot-id') return { error: 'marker-unavailable' };
  let source: { category: BackupCategory; backupId: string };
  let removablePaths: readonly string[] = [];
  if (mode === 'restore-named') {
    if (marker.status !== 'present') return { error: 'marker-unreadable' };
    source = { category: 'pre-change', backupId: marker.checkpoint.backupId };
  } else {
    if (!requestedSource) return { error: 'source-required' };
    source = { category: requestedSource.category, backupId: requestedSource.backupId };
  }
  const verified = await oabcVerifyPack(folder.capability, source.category, source.backupId, lease);
  if (!verified) return { error: 'pack-unreadable' };
  const manifest = verified.manifest;
  if (oabcUnsafeManifestLabels(manifest)) return { error: 'unsafe-label' };
  const safeMissingOptional = manifest.missingOptional.filter((entry) => !oabcSecretLabel(entry));
  if (mode === 'restore-named') {
    const sameDigest = marker.status === 'present' && verified.manifestSha256 === marker.checkpoint.manifestSha256;
    if (!sameDigest) return { error: 'checkpoint-mismatch' };
    if (manifest.botId !== target.botId) return { error: 'bot-mismatch' };
    removablePaths = safeMissingOptional;
  }
  const botMatch = oabcResolveBotBinding(manifest, target, botIds, confirmedBotPreview);
  if (!botMatch.ok) return { error: botMatch.code };
  const allPaths = manifest.files.map((entry) => entry.path);
  const readFiles = await oabcReadPackFiles(folder.capability, verified, allPaths, lease);
  if (!readFiles) return { error: 'pack-unreadable' };
  const planned = await oabcPlanFiles(target.physicalHome, readFiles, manifest.createdAt);
  if (!planned) return { error: 'destination-unreadable' };
  const removable: { path: string; expected: OabcExpectedLeaf }[] = [];
  for (const pathName of removablePaths) {
    const expected = oabcExpected(await readState(target.physicalHome, pathName));
    if (!expected) return { error: 'destination-unreadable' };
    removable.push({ path: pathName, expected });
  }
  const mappingPaths = [...new Set([...allPaths, ...safeMissingOptional])];
  const mappings = oabcIdentityMappings(mappingPaths);
  const markerOnly = allPaths.length === 0;
  const planningPaths = markerOnly ? [...new Set([...allPaths, ...manifest.missingOptional])] : mappingPaths;
  const planningMappings = markerOnly ? oabcIdentityMappings(planningPaths) : mappings;
  const inventory = planned.files.flatMap((file) => file.expected.kind === 'file'
    ? [{ path: file.path, kind: 'file' as const, sha256: file.expected.sha256 }] : []);
  const verifiedRestore = planVerifiedRestore({
    source: { localCopy: verified.verifiedCopy },
    scope: markerOnly ? { mode: 'full' } : { mode: 'partial', include: mappingPaths },
    allowedScopes: planningPaths,
    destinationRoot: target.physicalHome,
    mappings: planningMappings,
    destinationInventory: inventory,
    ...(botMatch.botBinding ? { botBinding: botMatch.botBinding } : {}),
    expectedRevision: 'oabc-recover-1', currentRevision: 'oabc-recover-1',
  });
  if (!verifiedRestore.ok) return { error: `restore-plan-${verifiedRestore.reason}` };
  const plannedBySource = new Map(planned.files.map((file) => [file.sourcePath, file]));
  const files: OabcPlanFile[] = [];
  for (const operation of verifiedRestore.plan.operations) {
    const file = plannedBySource.get(operation.sourcePath);
    if (!file) return { error: 'restore-plan-inventory' };
    files.push({ ...file, path: operation.destinationRelativePath, status: operation.status });
  }
  const destinations = [
    ...files.map((file) => ({ path: oabcSafeDisplayLabel(file.path), expected: file.expected })),
    ...removable.map((entry) => ({ path: oabcSafeDisplayLabel(entry.path), expected: entry.expected })),
  ];
  const binding = {
    mode, localBotId: target.botId, homeName: target.homeName, physicalHome: oabcHomePathToken(target.physicalHome),
    homeIdentity: target.homeIdentity, pack: source, packDigest: verified.manifestSha256,
    marker: marker.status === 'present' ? marker.marker : null, destinations,
    removable: removablePaths.map(oabcSafeDisplayLabel),
    mappings: mappings.map((entry) => ({ from: oabcSafeDisplayLabel(entry.from), to: oabcSafeDisplayLabel(entry.to) })),
    botBinding: verifiedRestore.plan.botBinding, botPreview: botMatch.botPreview,
  };
  const diffBudget = createOabcPreviewDiffBudget();
  const diff: OabcPlanDiffEntry[] = [];
  for (const file of files) {
    diff.push(await oabcPlanFileDiff(
      target.physicalHome, file.path, file.status, file.bytes, file.sha256, file.expected, diffBudget,
    ));
  }
  for (const entry of removable) {
    diff.push(await oabcPlanRemovalDiff(target.physicalHome, entry.path, entry.expected, diffBudget));
  }
  const sourceRef = { category: source.category, backupId: source.backupId, manifestSha256: verified.manifestSha256 };
  const plan: OabcPlan = {
    kind: 'restore', target, capability: folder.capability, files,
    removable, binding, diff, diffTruncated: diffBudget.truncated, newer: planned.newer, manifest, sourceRef,
    executionMappings: mappings,
  };
  return { plan };
}
async function oabcApprovals(ctx: ApiRouteContext): Promise<{ ok: true; approvals: readonly any[] } | { ok: false }> {
  const loaded = await loadOabcSecretApprovals(ctx.store.root);
  if (!loaded.ok) return { ok: false };
  return { ok: true, approvals: loaded.store.approvals };
}
function oabcSecretProblem(target: LocalBotTarget, pathName: string, bytes: Buffer, approvals: readonly any[]): boolean {
  if (scanSecretPathLabel(pathName).matched) return true;
  const scan = scanSecretText(bytes.toString('utf8'));
  const allowed = scan.findings.every((finding) => isSecretFindingApproved(target.botId, pathName, finding, approvals));
  return scan.matched && !allowed;
}
function oabcFreshMatchesPreImage(manifest: BackupManifest, expected: OabcExpectedLeaf, pathName: string): boolean {
  const entry = manifest.files.find((file) => file.path === pathName);
  if (expected.kind === 'absent') return entry === undefined && manifest.missingOptional.includes(pathName);
  return entry !== undefined && entry.bytes === expected.bytes && entry.sha256 === expected.sha256;
}
async function oabcApplyPlan(
  ctx: ApiRouteContext, rt: OabcWriteRuntime, lease: LockLease, plan: OabcPlan, chosen: readonly OabcPlanFile[],
): Promise<OabcWriteOutcome> {
  const changes = chosen.filter((file) => file.status !== 'unchanged');
  if (changes.length === 0) return writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, 'unchanged');
  const approvals = await oabcApprovals(ctx);
  if (!approvals.ok) return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'approval-store-unavailable');
  for (const file of changes) {
    if (oabcSecretProblem(plan.target, file.path, file.bytes, approvals.approvals)) {
      return writeOutcome('conflict', [file.path], null, OABC_WRITE_CONFLICT_TEXT, 'secret-unapproved');
    }
  }
  const checkpointId = `pre-${randomUUID()}`;
  const paths = changes.map((file) => file.path);
  const preflight = preflightOabcWritePaths({
    homeRoot: plan.target.physicalHome, paths, backupId: checkpointId, filesCount: paths.length, missingOptionalCount: paths.length,
  });
  if (!preflight.ok) return writeOutcome('path-unsupported', [], null, OABC_WRITE_PATH_UNSUPPORTED_TEXT, preflight.reason);
  const helperPreflight = await preflightOabcSwapHelper({
    runner: rt.runner ?? runOabcSwapHelper, homeRoot: plan.target.physicalHome,
  });
  if (!helperPreflight.ok) {
    return writeOutcome('helper-unavailable', [], null, OABC_WRITE_HELPER_UNAVAILABLE_TEXT, helperPreflight.reason);
  }
  const preparedHelper = helperPreflight.prepared;
  const fresh = await (rt.createCheckpoint ?? createOabcFreshCheckpoint)({
    capability: plan.capability, homeRoot: plan.target.physicalHome, botId: plan.target.botId, botName: plan.target.botName,
    approvals: approvals.approvals, backupId: checkpointId, touchedPaths: paths, now: ctx.now, operationLock: lease,
  });
  if (!fresh.ok) {
    if (fresh.code === 'LOCKED' || fresh.code === 'LOCK_TIMEOUT') {
      return writeOutcome('busy', [], null, OABC_BUSY_TEXT, `checkpoint-${fresh.reason}`);
    }
    return writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, `checkpoint-${fresh.reason}`);
  }
  for (const file of changes) {
    if (!oabcFreshMatchesPreImage(fresh.checkpoint.manifest, file.expected, file.path)) {
      return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'fresh-manifest-mismatch');
    }
  }
  const checkpoint: OabcCheckpointInfo = {
    backupId: fresh.checkpoint.backupId, manifestSha256: fresh.checkpoint.manifestSha256,
    filesCount: fresh.checkpoint.manifest.files.length, missingOptionalCount: fresh.checkpoint.manifest.missingOptional.length,
  };
  const txChanges: OabcTransactionChange[] = [];
  for (const file of changes) {
    const slot = oabcManifestKeyForPath(fresh.checkpoint.manifest, file.path);
    if (!slot) return writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'checkpoint-inventory');
    txChanges.push({ path: file.path, action: 'write', bytes: file.bytes, expectedCurrent: file.expected, checkpoint, key: slot.key });
  }
  return executeOabcWriteTransaction({
    dataDir: ctx.store.root, homeRoot: plan.target.physicalHome, botId: plan.target.botId, markerMode: 'create',
    markerCheckpoint: { backupId: checkpoint.backupId, manifestSha256: checkpoint.manifestSha256 }, changes: txChanges,
    now: ctx.now, runner: rt.runner ?? runOabcSwapHelper,
    ...(preparedHelper ? { preparedHelper } : {}),
  });
}
function oabcValidKeptCheckpointId(checkpointId: string): boolean {
  const probe = `.oabc-kept/${checkpointId}/f0/0000000000000-00000000-0000-0000-0000-000000000000.part`;
  return parseOabcKeptRelativePath(probe)?.checkpoint === checkpointId;
}
async function oabcKeptEntries(
  home: string, botId: string, markerBackupId: string | null, markerManifest: BackupManifest | null,
  folder: BackupFolderUseResult | null, lease: LockLease,
): Promise<unknown[]> {
  const keptRoot = path.join(home, '.oabc-kept');
  const keptGuard = checkContainedPath(keptRoot, { approvedRoots: [home], allowMissingLeaf: true });
  if (!keptGuard.ok || !keptGuard.exists || !keptGuard.isDirectory) return [];
  let checkpointDirs;
  try {
    checkpointDirs = await fs.readdir(keptRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const checkpointIds = checkpointDirs
    .filter((entry) => entry.isDirectory() && oabcValidKeptCheckpointId(entry.name))
    .map((entry) => entry.name)
    .sort();
  const entries: unknown[] = [];
  for (const checkpointId of checkpointIds) {
    const dir = path.join(keptRoot, checkpointId);
    const dirGuard = checkContainedPath(dir, { approvedRoots: [home] });
    if (!dirGuard.ok || !dirGuard.isDirectory) continue;
    let manifest: BackupManifest | null;
    if (checkpointId === markerBackupId) manifest = markerManifest;
    else if (folder && folder.ok) {
      const verified = await oabcVerifyPack(folder.capability, 'pre-change', checkpointId, lease);
      manifest = verified ? verified.manifest : null;
    } else {
      manifest = null;
    }
    if (manifest && manifest.botId !== botId) manifest = null;
    let keys;
    try {
      keys = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const key of keys) {
      if (!key.isDirectory()) continue;
      const keyDir = path.join(dir, key.name);
      const keyGuard = checkContainedPath(keyDir, { approvedRoots: [home] });
      if (!keyGuard.ok || !keyGuard.isDirectory) continue;
      let files;
      try {
        files = await fs.readdir(keyDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile()) continue;
        const relative = `.oabc-kept/${checkpointId}/${key.name}/${file.name}`;
        if (!parseOabcKeptRelativePath(relative)) continue;
        const fileGuard = checkContainedPath(path.join(home, ...relative.split('/')), { approvedRoots: [home] });
        if (!fileGuard.ok || fileGuard.isDirectory) continue;
        const resolved = manifest ? resolveOabcKeptPath(manifest, relative) : { ok: false as const, reason: 'unknown-reference' };
        const status = resolved.ok ? 'present' : resolved.reason;
        entries.push({ relativePath: relative, path: resolved.ok ? resolved.originalPath : null, status });
      }
    }
  }
  return entries;
}

export async function handleOabcWritePreview(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, disabled: 'write preview is disabled',
    reauth: { operation: 'oabc-write-preview', allowPassword: true },
    flag: (flags, body) => isOabcWriteKindEnabled(body?.kind, flags),
    validate: (body) => oabcValid(ctx, rt, !!body && typeof body.localBotId === 'string' && body.localBotId.length > 0
      && (body.kind === 'rules' ? (body.templateId === undefined || typeof body.templateId === 'string')
        : body.kind === 'restore' && !!oabcPack(body.pack) && (body.scope === undefined || oabcStringList(body.scope)))
      && (body.templateRevision === undefined || typeof body.templateRevision === 'string'), 'invalid preview request'),
  }, async (body, lease) => {
    const bot = await oabcBotContext(ctx, rt, body!.localBotId);
    if (!bot.ok) return oabcContextFailureReply(bot);
    if (body!.kind === 'rules' && (typeof body!.templateId !== 'string' || body!.templateId.length === 0)) {
      return oabcFailReply(400, 'TEMPLATE_ID_REQUIRED', 'templateId is required for rules preview');
    }
    const templateId = body!.kind === 'rules' ? body!.templateId as string : '';
    const expectedRevision = typeof body!.templateRevision === 'string' ? body!.templateRevision : undefined;
    const built = body!.kind === 'rules'
      ? await oabcBuildRulesPlan(ctx, bot.target, bot.folder, templateId, expectedRevision)
      : await oabcBuildRestorePlan(ctx, lease!, bot.target, bot.folder, oabcPack(body!.pack)!, bot.botIds,
        body!.scope as string[] | undefined);
    if (!built.plan) return oabcFailReply(409, built.error ?? 'preview-failed', 'write preview could not be prepared');
    const omissionsTruncated = oabcManifestTruncated(built.plan);
    return {
      status: 200,
      body: {
        ok: true, kind: built.plan.kind, diff: built.plan.diff, diffTruncated: built.plan.diffTruncated,
        newer: built.plan.newer.map(oabcSafeDisplayLabel),
        removable: built.plan.removable.map((entry) => ({ ...entry, path: oabcSafeDisplayLabel(entry.path) })),
        omissions: oabcPreviewOmissions(built.plan),
        omissionsTruncated, manifestTruncated: omissionsTruncated, binding: built.plan.binding,
      },
    };
  });
}

export async function handleOabcWriteConfirm(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, owner: true, disabled: 'write confirm is disabled',
    flag: (flags, body) => isOabcWriteKindEnabled(asRecord(body?.binding)?.kind, flags),
    validate: (body) => {
      const binding = asRecord(body?.binding);
      const packOk = binding?.kind !== 'restore' || !!oabcPack(binding.pack);
      const scopeOk = binding?.scope === undefined || binding?.scope === null || oabcStringList(binding.scope);
      return oabcValid(ctx, rt, !!binding && typeof binding.kind === 'string' && typeof binding.localBotId === 'string'
        && oabcStringList(body?.selection) && packOk && scopeOk, 'invalid confirm request');
    },
  }, async (body, lease) => {
    const binding = asRecord(body!.binding)!;
    const templateId = typeof binding.templateId === 'string' ? binding.templateId : null;
    if (binding.kind === 'rules' && (templateId === null || templateId.length === 0)) {
      return oabcFailReply(400, 'TEMPLATE_ID_REQUIRED', 'templateId is required for rules confirm');
    }
    const bot = await oabcBotContext(ctx, rt, binding.localBotId as string, oabcExpectedTarget(binding));
    if (!bot.ok) return oabcContextFailureReply(bot);
    const marker = await readOabcMarker(ctx.store.root, bot.target.botId);
    if (marker.status !== 'absent') {
      const current = marker.status === 'present' ? marker.marker : null;
      return oabcOutcomeReply(writeOutcome('conflict', [], current, OABC_WRITE_INTERRUPTED_TEXT, 'marker-present'));
    }
    const confirmedBotPreview = binding.botPreview ? asRecord(binding.botPreview) as RestoreBotPreview : undefined;
    const scope = Array.isArray(binding.scope) ? binding.scope as string[] : undefined;
    const built = binding.kind === 'rules'
      ? await oabcBuildRulesPlan(ctx, bot.target, bot.folder, templateId as string)
      : await oabcBuildRestorePlan(ctx, lease!, bot.target, bot.folder, oabcPack(binding.pack)!, bot.botIds,
        scope, confirmedBotPreview);
    if (!built.plan) return oabcFailReply(409, built.error ?? 'confirm-failed', 'write confirm could not be prepared');
    const plan = built.plan;
    if (JSON.stringify(plan.binding) !== JSON.stringify(binding)) {
      const omissionsTruncated = oabcManifestTruncated(plan);
      return oabcFailReply(409, 'STALE_PREVIEW', 'preview changed; review the fresh diff', {
        diff: plan.diff, diffTruncated: plan.diffTruncated, omissionsTruncated,
        manifestTruncated: omissionsTruncated, binding: plan.binding,
      });
    }
    const unique = new Set(body!.selection as string[]);
    const chosen = plan.files.filter((file) => unique.has(file.path));
    if (chosen.length === 0 || chosen.length !== unique.size) {
      return oabcFailReply(400, 'INVALID_INPUT', 'selection does not match preview destinations');
    }
    return oabcOutcomeReply(await oabcApplyPlan(ctx, rt, lease!, plan, chosen));
  });
}

export async function handleOabcRecoverPreview(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, owner: true, disabled: 'recovery preview is disabled', flag: (flags) => flags.isEnabled('backupRestore'),
    validate: (body) => oabcValid(ctx, rt, !!body && typeof body.localBotId === 'string' && !!oabcRecoverMode(body.mode)
      && (body.mode !== 'restore-other' || !!oabcPack(body.source)), 'invalid recovery preview request'),
  }, async (body, lease) => {
    const bot = await oabcBotContext(ctx, rt, body!.localBotId);
    if (!bot.ok) return oabcContextFailureReply(bot);
    const mode = oabcRecoverMode(body!.mode)!;
    const source = oabcPack(body!.source) ?? undefined;
    const built = await oabcBuildRecoverPlan(ctx, lease!, bot.target, bot.folder, mode, bot.botIds, source);
    if (!built.plan) return oabcFailReply(409, built.error ?? 'recover-preview-failed', 'recovery preview could not be prepared');
    const omissionsTruncated = oabcManifestTruncated(built.plan);
    return {
      status: 200,
      body: {
        ok: true, mode, diff: built.plan.diff, diffTruncated: built.plan.diffTruncated,
        newer: built.plan.newer.map(oabcSafeDisplayLabel),
        removable: (Array.isArray(built.plan.binding.removable) ? built.plan.binding.removable as string[] : [])
          .map(oabcSafeDisplayLabel),
        omissions: oabcPreviewOmissions(built.plan),
        omissionsTruncated, manifestTruncated: omissionsTruncated, binding: built.plan.binding,
      },
    };
  });
}

export async function handleOabcRecoverConfirm(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, owner: true, disabled: 'recovery confirm is disabled', flag: (flags) => flags.isEnabled('backupRestore'),
    validate: (body) => {
      const binding = asRecord(body?.binding);
      const selection = asRecord(body?.selection);
      const mode = oabcRecoverMode(binding?.mode);
      const modeOk = !!mode && (mode !== 'restore-other' || !!oabcPack(binding!.pack));
      return oabcValid(ctx, rt, modeOk && typeof binding!.localBotId === 'string' && !!selection
        && (selection.restorePaths === undefined || oabcStringList(selection.restorePaths))
        && (selection.removePaths === undefined || oabcStringList(selection.removePaths)), 'invalid recovery confirm request');
    },
  }, async (body, lease) => {
    const binding = asRecord(body!.binding)!;
    const selection = asRecord(body!.selection)!;
    const mode = oabcRecoverMode(binding.mode)!;
    const restorePaths = (selection.restorePaths ?? []) as string[];
    const removePaths = (selection.removePaths ?? []) as string[];
    const bot = await oabcBotContext(ctx, rt, binding.localBotId as string, oabcExpectedTarget(binding));
    if (!bot.ok) return oabcContextFailureReply(bot);
    const confirmedBotPreview = binding.botPreview ? asRecord(binding.botPreview) as RestoreBotPreview : undefined;
    const built = await oabcBuildRecoverPlan(ctx, lease!, bot.target, bot.folder, mode, bot.botIds,
      oabcPack(binding.pack) ?? undefined, confirmedBotPreview);
    if (!built.plan) return oabcFailReply(409, built.error ?? 'recover-failed', 'recovery could not be prepared');
    const plan = built.plan;
    if (JSON.stringify(plan.binding) !== JSON.stringify(binding)) {
      const omissionsTruncated = oabcManifestTruncated(plan);
      return oabcFailReply(409, 'STALE_PREVIEW', 'preview changed; review the fresh diff', {
        diff: plan.diff, diffTruncated: plan.diffTruncated, omissionsTruncated,
        manifestTruncated: omissionsTruncated, binding: plan.binding,
      });
    }
    const filePaths = new Set(plan.files.map((file) => file.path));
    const removable = new Set(plan.removable.map((entry) => entry.path));
    if (restorePaths.some((entry) => !filePaths.has(entry)) || removePaths.some((entry) => !removable.has(entry))) {
      return oabcFailReply(400, 'INVALID_INPUT', 'selection is not offered by this recovery');
    }
    if (restorePaths.length === 0 && removePaths.length === 0) {
      return oabcOutcomeReply(writeOutcome('untouched', [], null, OABC_WRITE_UNTOUCHED_TEXT, 'empty-selection'));
    }
    const approvals = await oabcApprovals(ctx);
    if (!approvals.ok) {
      return oabcOutcomeReply(writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'approval-store-unavailable'));
    }
    for (const pathName of restorePaths) {
      const file = plan.files.find((entry) => entry.path === pathName)!;
      if (oabcSecretProblem(plan.target, pathName, file.bytes, approvals.approvals)) {
        return oabcOutcomeReply(writeOutcome('conflict', [pathName], null, OABC_WRITE_CONFLICT_TEXT, 'secret-unapproved'));
      }
    }
    const target = plan.target;
    const confirmedMappings = plan.executionMappings.filter((entry) =>
      restorePaths.some((pathName) => pathName === entry.from || pathName.startsWith(`${entry.from}/`)));
    const confirmedPlanBinding = plan.binding.botBinding as RestorePlanBotBinding | null;
    if (mode === 'restore-other' && !confirmedPlanBinding) {
      return oabcOutcomeReply(writeOutcome('conflict', [], null, OABC_WRITE_CONFLICT_TEXT, 'restore-plan-bot-binding'));
    }
    const confirmedBotBinding: RestoreBotBinding | null = confirmedPlanBinding === null ? null
      : confirmedPlanBinding.mode === 'replacement-bot'
        ? {
          mode: 'replacement-bot', destinationBotId: confirmedPlanBinding.destinationBotId,
          ...(confirmedPlanBinding.destinationBotName ? { destinationBotName: confirmedPlanBinding.destinationBotName } : {}),
        }
        : { mode: 'same-bot', destinationBotId: confirmedPlanBinding.destinationBotId };
    const confirmedDestinations = [...plan.files.map((file) => ({ path: file.path, expected: file.expected })), ...plan.removable];
    const outcome = await executeOabcRecovery({
      dataDir: ctx.store.root, homeRoot: target.physicalHome, botId: target.botId, botName: target.botName,
      capability: plan.capability, operationLock: lease!, mode: mode === 'restore-named' ? 'named' : 'other',
      source: mode === 'restore-other' ? plan.sourceRef : undefined,
      target: mode === 'restore-other'
        ? { mappings: confirmedMappings, botBinding: confirmedBotBinding! }
        : undefined,
      selection: { restorePaths, removePaths }, confirmedDestinations, approvals: approvals.approvals,
      freshBackupId: `rec-${randomUUID()}`, now: ctx.now, runner: rt.runner ?? runOabcSwapHelper,
    });
    return oabcOutcomeReply(outcome);
  });
}

export async function handleOabcWriteInterrupted(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    disabled: 'interrupted write listing is disabled',
    reauth: { operation: 'oabc-write-interrupted' },
    flag: (flags) => flags.isEnabled('backupRestore'),
  }, async (_body, lease) => {
    const listed = await listOabcMarkers(ctx.store.root);
    if (!listed.ok) return oabcFailReply(409, 'MARKER_FOLDER_UNAVAILABLE', listed.error);
    let list: { root: string; bots: { id: string; name: string }[] } | null = null;
    try {
      const listedBots = await listLocalBots(localBotsCliRunner(ctx));
      list = { root: oabcBotsRoot(rt), bots: listedBots.bots.map((bot) => ({ id: bot.id, name: bot.name })) };
    } catch {
      list = null;
    }
    const all = list ? await resolveLocalBotTargets({ approvedBotsRoot: list.root, bots: list.bots }) : null;
    const targets = new Map((all && all.ok ? all.targets : []).map((target) => [target.botId, target]));
    const homes = [...targets.values()].map((target) => target.physicalHome);
    const roots = list ? await oabcProtectedRoots(ctx, rt, list.root, homes) : null;
    const folder = list && roots ? await resolveBackupFolderForUse({
      dataDir: ctx.store.root, protectedRoots: roots, sameDiskProbe: rt.sameDiskProbe,
    }) : null;
    const entries: unknown[] = [];
    for (const entry of listed.markers) {
      const target = entry.botId ? targets.get(entry.botId) : undefined;
      let checkpointStatus = 'unknown';
      let manifest: BackupManifest | null = null;
      if (entry.status === 'present') {
        if (!target || !folder || !folder.ok) checkpointStatus = 'folder-unavailable';
        else {
          const verified = await oabcVerifyPack(folder.capability, 'pre-change', entry.checkpoint.backupId, lease!);
          if (!verified) checkpointStatus = 'unreadable';
          else if (verified.manifestSha256 !== entry.checkpoint.manifestSha256) checkpointStatus = 'digest-mismatch';
          else {
            checkpointStatus = 'verified';
            manifest = verified.manifest;
          }
        }
      }
      const markerBackupId = entry.status === 'present' ? entry.checkpoint.backupId : null;
      const markerManifest = entry.status === 'present' && checkpointStatus === 'verified' ? manifest : null;
      const kept = target
        ? await oabcKeptEntries(target.physicalHome, target.botId, markerBackupId, markerManifest, folder, lease!)
        : [];
      entries.push({ ...entry, checkpointStatus, kept });
    }
    return { status: 200, body: { ok: true, markers: entries } };
  });
}

export async function handleOabcWriteKeep(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, owner: true, disabled: 'keep is disabled', flag: (flags) => flags.isEnabled('backupRestore'),
    validate: (body) => oabcValid(ctx, rt, typeof body?.localBotId === 'string' && body.localBotId.length > 0, 'localBotId is required'),
  }, async (body) => {
    const result = await keepOabcInterruptedWrite({ dataDir: ctx.store.root, botId: body!.localBotId as string });
    return { status: result.ok ? 200 : 409, body: result };
  });
}

export async function handleOabcWriteSecretApproval(ctx: ApiRouteContext, rt: OabcWriteRuntime): Promise<void> {
  return runOabcRoute(ctx, rt, {
    body: true, lock: false, disabled: 'secret approval is disabled', flag: (flags) => isOabcSecretApprovalEnabled(flags),
  }, async (body, _lease, flags) => {
    if (typeof rt.verifyOwnerReauth !== 'function') {
      return oabcFailReply(403, 'OWNER_REAUTH_REQUIRED', 'owner verification is unavailable');
    }
    const localCtx: ApiRouteContext = { ...ctx, cliRunner: localBotsCliRunner(ctx) };
    const result = await handleOabcSecretApprovalRoute(localCtx, body, {
      flags, verifyOwnerReauth: rt.verifyOwnerReauth, approvedBotsRoot: oabcBotsRoot(rt), dataDir: ctx.store.root, now: ctx.now,
    });
    return result ? { status: result.status, body: result.body } : null;
  });
}

// Bounded, deterministic, secret-redacted line diff helper (kept in this module so
// the production dist allowlist does not change).
export interface OabcPreviewDiffLimits {
  readonly contextLines: number;
  readonly maxInputLinesPerSide: number;
  readonly maxInputCharsPerSide: number;
  readonly maxInputBytesPerSide: number;
  readonly maxEditDistance: number;
  readonly maxHunksPerFile: number;
  readonly maxLinesPerFile: number;
  readonly maxLineChars: number;
  readonly maxTotalHunks: number;
  readonly maxTotalLines: number;
  readonly maxTotalChars: number;
}

export const OABC_PREVIEW_DIFF_LIMITS: OabcPreviewDiffLimits = Object.freeze({
  contextLines: 3,
  maxInputLinesPerSide: 2000,
  maxInputCharsPerSide: 1024 * 1024,
  maxInputBytesPerSide: 1024 * 1024,
  maxEditDistance: 1000,
  maxHunksPerFile: 20,
  maxLinesPerFile: 200,
  maxLineChars: 500,
  maxTotalHunks: 80,
  maxTotalLines: 500,
  maxTotalChars: 64 * 1024,
});

export type OabcPreviewDiffSide =
  | { readonly kind: 'absent' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'changed' };

export interface OabcPreviewDiffLine {
  readonly type: 'context' | 'add' | 'remove';
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text?: string;
  readonly redacted?: true;
  readonly textTruncated?: true;
}

export interface OabcPreviewDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly OabcPreviewDiffLine[];
}

export type OabcPreviewDiffReason = 'binary' | 'unreadable' | 'changed' | 'too-large' | 'limit';

export interface OabcPreviewDiff {
  readonly available: boolean;
  readonly reason?: OabcPreviewDiffReason;
  readonly hunks: readonly OabcPreviewDiffHunk[];
  readonly truncated: boolean;
  readonly redactedLines: number;
}

export interface OabcPreviewDiffBudget {
  readonly limits: OabcPreviewDiffLimits;
  hunks: number;
  lines: number;
  chars: number;
  truncated: boolean;
}

interface DiffRow {
  readonly type: 'context' | 'add' | 'remove';
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
}

interface HunkRange {
  start: number;
  end: number;
}

function resolveLimits(options?: Partial<OabcPreviewDiffLimits>): OabcPreviewDiffLimits {
  const merged = { ...OABC_PREVIEW_DIFF_LIMITS, ...(options ?? {}) };
  const positive = (value: number, fallback: number): number =>
    Number.isSafeInteger(value) && value > 0 ? value : fallback;
  return {
    contextLines: Number.isSafeInteger(merged.contextLines) && merged.contextLines >= 0
      ? merged.contextLines : OABC_PREVIEW_DIFF_LIMITS.contextLines,
    maxInputLinesPerSide: positive(merged.maxInputLinesPerSide, OABC_PREVIEW_DIFF_LIMITS.maxInputLinesPerSide),
    maxInputCharsPerSide: positive(merged.maxInputCharsPerSide, OABC_PREVIEW_DIFF_LIMITS.maxInputCharsPerSide),
    maxInputBytesPerSide: positive(merged.maxInputBytesPerSide, OABC_PREVIEW_DIFF_LIMITS.maxInputBytesPerSide),
    maxEditDistance: positive(merged.maxEditDistance, OABC_PREVIEW_DIFF_LIMITS.maxEditDistance),
    maxHunksPerFile: positive(merged.maxHunksPerFile, OABC_PREVIEW_DIFF_LIMITS.maxHunksPerFile),
    maxLinesPerFile: positive(merged.maxLinesPerFile, OABC_PREVIEW_DIFF_LIMITS.maxLinesPerFile),
    maxLineChars: positive(merged.maxLineChars, OABC_PREVIEW_DIFF_LIMITS.maxLineChars),
    maxTotalHunks: positive(merged.maxTotalHunks, OABC_PREVIEW_DIFF_LIMITS.maxTotalHunks),
    maxTotalLines: positive(merged.maxTotalLines, OABC_PREVIEW_DIFF_LIMITS.maxTotalLines),
    maxTotalChars: positive(merged.maxTotalChars, OABC_PREVIEW_DIFF_LIMITS.maxTotalChars),
  };
}

export function createOabcPreviewDiffBudget(options?: Partial<OabcPreviewDiffLimits>): OabcPreviewDiffBudget {
  return { limits: resolveLimits(options), hunks: 0, lines: 0, chars: 0, truncated: false };
}

export function oabcPreviewDiffBudgetExhausted(budget: OabcPreviewDiffBudget): boolean {
  const limits = budget.limits;
  return budget.lines >= limits.maxTotalLines || budget.hunks >= limits.maxTotalHunks
    || budget.chars >= limits.maxTotalChars;
}

/** Decodes bytes exactly as the backup scanner does; invalid UTF-8 or unsafe controls are binary. */
export function oabcPreviewTextSide(bytes: Uint8Array): OabcPreviewDiffSide {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: 'binary' };
  }
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return { kind: 'binary' };
  }
  return { kind: 'text', text };
}

function splitLinesBounded(text: string, maxLines: number): string[] | null {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\r') {
      lines.push(text.slice(start, index));
      if (lines.length > maxLines) return null;
      if (text[index + 1] === '\n') index += 1;
      start = index + 1;
    } else if (character === '\n') {
      lines.push(text.slice(start, index));
      if (lines.length > maxLines) return null;
      start = index + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
    if (lines.length > maxLines) return null;
  }
  return lines;
}

function myersDiff(a: readonly string[], b: readonly string[], maxEditDistance: number): DiffRow[] | null {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(maxEditDistance, n + m);
  const offset = limit + 2;
  const size = 2 * limit + 5;
  const v = new Int32Array(size);
  const trace: Int32Array[] = [];
  let finalD = -1;
  for (let d = 0; d <= limit; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const index = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[index - 1] < v[index + 1])) {
        x = v[index + 1];
      } else {
        x = v[index - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[index] = x;
      if (x >= n && y >= m) {
        finalD = d;
        break;
      }
    }
    trace.push(v.slice());
    if (finalD >= 0) break;
  }
  if (finalD < 0) return null;

  const reversed: DiffRow[] = [];
  let x = n;
  let y = m;
  for (let d = finalD; d > 0; d -= 1) {
    const previous = trace[d - 1];
    const k = x - y;
    let previousK: number;
    if (k === -d || (k !== d && previous[k - 1 + offset] < previous[k + 1 + offset])) {
      previousK = k + 1;
    } else {
      previousK = k - 1;
    }
    const previousX = previous[previousK + offset];
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      reversed.push({ type: 'context', oldLine: x, newLine: y, text: a[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (x === previousX) {
      reversed.push({ type: 'add', oldLine: null, newLine: y, text: b[y - 1] });
      y = previousY;
    } else {
      reversed.push({ type: 'remove', oldLine: x, newLine: null, text: a[x - 1] });
      x = previousX;
    }
  }
  while (x > 0 && y > 0) {
    reversed.push({ type: 'context', oldLine: x, newLine: y, text: a[x - 1] });
    x -= 1;
    y -= 1;
  }
  return reversed.reverse();
}

function coarseDiff(a: readonly string[], b: readonly string[]): DiffRow[] {
  const n = a.length;
  const m = b.length;
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix += 1;
  const rows: DiffRow[] = [];
  let oldCursor = 1;
  let newCursor = 1;
  for (let index = 0; index < prefix; index += 1) {
    rows.push({ type: 'context', oldLine: oldCursor, newLine: newCursor, text: a[index] });
    oldCursor += 1;
    newCursor += 1;
  }
  for (let index = prefix; index < n - suffix; index += 1) {
    rows.push({ type: 'remove', oldLine: oldCursor, newLine: null, text: a[index] });
    oldCursor += 1;
  }
  for (let index = prefix; index < m - suffix; index += 1) {
    rows.push({ type: 'add', oldLine: null, newLine: newCursor, text: b[index] });
    newCursor += 1;
  }
  for (let index = 0; index < suffix; index += 1) {
    rows.push({
      type: 'context',
      oldLine: oldCursor,
      newLine: newCursor,
      text: a[n - suffix + index],
    });
    oldCursor += 1;
    newCursor += 1;
  }
  return rows;
}

function computeRows(beforeLines: readonly string[], afterLines: readonly string[], limits: OabcPreviewDiffLimits): DiffRow[] {
  const exact = myersDiff(beforeLines, afterLines, limits.maxEditDistance);
  return exact ?? coarseDiff(beforeLines, afterLines);
}

function buildHunkRanges(rows: readonly DiffRow[], contextLines: number): HunkRange[] {
  const ranges: HunkRange[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index].type === 'context') continue;
    const start = Math.max(0, index - contextLines);
    const end = Math.min(rows.length - 1, index + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }
  return ranges;
}

function terminalNewlineRows(lines: readonly string[]): DiffRow[] {
  const rows: DiffRow[] = [];
  const count = lines.length;
  for (let index = 0; index < count - 1; index += 1) {
    rows.push({ type: 'context', oldLine: index + 1, newLine: index + 1, text: lines[index] });
  }
  if (count > 0) {
    rows.push({ type: 'remove', oldLine: count, newLine: null, text: lines[count - 1] });
    rows.push({ type: 'add', oldLine: null, newLine: count, text: lines[count - 1] });
  }
  return rows;
}

// Must stay identical to the foundation scanner patterns in src/oabc-backup.ts
// (BACKUP_SECRET_SCANNER_REVISION = oabc-secret-v1). Used only to recover the
// exact match ranges from original in-memory text for cross-side redaction.
const OABC_PREVIEW_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/,
  /\b(?:api[_-]?key|secret|token|password|passwd|client[_-]?secret)\b\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{8,}/i,
];

function oabcPreviewGlobalPattern(pattern: RegExp): RegExp {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return new RegExp(pattern.source, flags);
}

function oabcAddProtectedVariants(raw: string, values: Set<string>): void {
  const add = (value: string): void => {
    if (value.length >= 6) values.add(value);
  };
  add(raw);
  for (const piece of raw.split(/[\s"'`,;:()[\]{}<>]+/)) {
    if (piece.length === 0) continue;
    add(piece);
    add(piece.replace(/^[./+=_-]+|[./+=_-]+$/g, ''));
    add(piece.replace(/[^A-Za-z0-9_-]/g, ''));
  }
  for (const match of raw.matchAll(/[A-Za-z0-9_-]{6,}/g)) add(match[0]);
}

function collectProtectedValues(text: string, values: Set<string>): void {
  for (const pattern of OABC_PREVIEW_SECRET_PATTERNS) {
    const regex = oabcPreviewGlobalPattern(pattern);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      oabcAddProtectedVariants(match[0], values);
    }
  }
}

/**
 * Builds one bounded, deterministic line diff. Input size/line bounds and an
 * exhausted shared output budget are enforced BEFORE the foundation scanner
 * runs. Every original before/after line that matches the foundation scanner
 * (including multiline and approved matches) and every opposite-side line that
 * contains a matched value is replaced by a line-number-only marker before any
 * display text is emitted or sliced.
 */
export function buildOabcPreviewFileDiff(
  before: OabcPreviewDiffSide,
  after: OabcPreviewDiffSide,
  budget?: OabcPreviewDiffBudget,
  transformLine?: (line: string) => string,
): OabcPreviewDiff {
  const activeBudget = budget ?? createOabcPreviewDiffBudget();
  const limits = activeBudget.limits;
  const markTruncated = (result: OabcPreviewDiff): OabcPreviewDiff => {
    if (result.truncated) activeBudget.truncated = true;
    return result;
  };

  if (before.kind === 'binary' || after.kind === 'binary') {
    return { available: false, reason: 'binary', hunks: [], truncated: false, redactedLines: 0 };
  }
  if (before.kind === 'unreadable' || after.kind === 'unreadable') {
    return { available: false, reason: 'unreadable', hunks: [], truncated: false, redactedLines: 0 };
  }
  if (before.kind === 'changed' || after.kind === 'changed') {
    return { available: false, reason: 'changed', hunks: [], truncated: false, redactedLines: 0 };
  }
  if (before.kind === 'absent' && after.kind === 'absent') {
    return { available: true, hunks: [], truncated: false, redactedLines: 0 };
  }

  const beforeText = before.kind === 'text' ? before.text : '';
  const afterText = after.kind === 'text' ? after.text : '';
  if (beforeText.length > limits.maxInputCharsPerSide || afterText.length > limits.maxInputCharsPerSide
    || Buffer.byteLength(beforeText, 'utf8') > limits.maxInputBytesPerSide
    || Buffer.byteLength(afterText, 'utf8') > limits.maxInputBytesPerSide) {
    return markTruncated({ available: false, reason: 'too-large', hunks: [], truncated: true, redactedLines: 0 });
  }
  const beforeLines = splitLinesBounded(beforeText, limits.maxInputLinesPerSide);
  const afterLines = splitLinesBounded(afterText, limits.maxInputLinesPerSide);
  if (!beforeLines || !afterLines) {
    return markTruncated({ available: false, reason: 'too-large', hunks: [], truncated: true, redactedLines: 0 });
  }
  const linesEqual = beforeLines.length === afterLines.length
    && beforeLines.every((line, index) => line === afterLines[index]);
  const beforeTerminated = beforeText.endsWith('\n') || beforeText.endsWith('\r');
  const afterTerminated = afterText.endsWith('\n') || afterText.endsWith('\r');
  if (linesEqual && beforeTerminated === afterTerminated) {
    return { available: true, hunks: [], truncated: false, redactedLines: 0 };
  }
  if (oabcPreviewDiffBudgetExhausted(activeBudget)) {
    return markTruncated({ available: false, reason: 'limit', hunks: [], truncated: true, redactedLines: 0 });
  }

  // Only inputs within limits and with actual changed rows reach the scanner.
  const hiddenBefore = new Set(before.kind === 'text' ? scanSecretText(beforeText).hiddenLines : []);
  const hiddenAfter = new Set(after.kind === 'text' ? scanSecretText(afterText).hiddenLines : []);
  const protectedValues = new Set<string>();
  if (before.kind === 'text') collectProtectedValues(beforeText, protectedValues);
  if (after.kind === 'text') collectProtectedValues(afterText, protectedValues);

  const rows = linesEqual ? terminalNewlineRows(beforeLines) : computeRows(beforeLines, afterLines, limits);
  const ranges = buildHunkRanges(rows, limits.contextLines);
  if (ranges.length === 0) {
    return { available: true, hunks: [], truncated: false, redactedLines: 0 };
  }

  const oldBefore: number[] = [1];
  const newBefore: number[] = [1];
  for (const row of rows) {
    const previousOld = oldBefore[oldBefore.length - 1];
    const previousNew = newBefore[newBefore.length - 1];
    oldBefore.push(row.type === 'add' ? previousOld : previousOld + 1);
    newBefore.push(row.type === 'remove' ? previousNew : previousNew + 1);
  }

  const hunks: OabcPreviewDiffHunk[] = [];
  let fileHunks = 0;
  let fileLines = 0;
  let truncated = false;
  let redactedLines = 0;

  const canAddLine = (charLength: number): boolean =>
    fileLines < limits.maxLinesPerFile
    && activeBudget.lines < limits.maxTotalLines
    && activeBudget.chars + 64 + charLength <= limits.maxTotalChars;

  for (const range of ranges) {
    if (fileHunks >= limits.maxHunksPerFile || activeBudget.hunks >= limits.maxTotalHunks) {
      truncated = true;
      break;
    }
    const hunkLines: OabcPreviewDiffLine[] = [];
    let oldLineCount = 0;
    let newLineCount = 0;
    let cut = false;
    for (let index = range.start; index <= range.end; index += 1) {
      const row = rows[index];
      let hidden = row.type === 'context'
        ? hiddenBefore.has(row.oldLine!) || hiddenAfter.has(row.newLine!)
        : row.type === 'remove'
          ? hiddenBefore.has(row.oldLine!)
          : hiddenAfter.has(row.newLine!);
      if (!hidden && protectedValues.size > 0) {
        for (const value of protectedValues) {
          if (row.text.includes(value)) {
            hidden = true;
            break;
          }
        }
      }
      let textLength = 0;
      let line: OabcPreviewDiffLine;
      if (hidden) {
        line = { type: row.type, oldLine: row.oldLine, newLine: row.newLine, redacted: true };
      } else {
        let text = transformLine ? transformLine(row.text) : row.text;
        let textTruncated = false;
        if (text.length > limits.maxLineChars) {
          text = text.slice(0, limits.maxLineChars);
          textTruncated = true;
          truncated = true;
        }
        textLength = text.length;
        line = {
          type: row.type, oldLine: row.oldLine, newLine: row.newLine, text,
          ...(textTruncated ? { textTruncated: true as const } : {}),
        };
      }
      if (!canAddLine(textLength)) {
        truncated = true;
        cut = true;
        break;
      }
      hunkLines.push(line);
      if (hidden) redactedLines += 1;
      fileLines += 1;
      activeBudget.lines += 1;
      activeBudget.chars += 64 + textLength;
      if (row.type !== 'add') oldLineCount += 1;
      if (row.type !== 'remove') newLineCount += 1;
    }
    if (hunkLines.length > 0) {
      const oldStart = oldLineCount > 0 ? oldBefore[range.start] : oldBefore[range.start] - 1;
      const newStart = newLineCount > 0 ? newBefore[range.start] : newBefore[range.start] - 1;
      hunks.push({
        oldStart, oldLines: oldLineCount, newStart, newLines: newLineCount, lines: hunkLines,
      });
      fileHunks += 1;
      activeBudget.hunks += 1;
    }
    if (cut) break;
    if (hunkLines.length === 0) {
      truncated = true;
      break;
    }
  }

  const result: OabcPreviewDiff = {
    available: true,
    ...(truncated ? { reason: 'limit' as const } : {}),
    hunks,
    truncated,
    redactedLines,
  };
  return markTruncated(result);
}

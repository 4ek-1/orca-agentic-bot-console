// OABC B2 (a2) — secret approval store and route handler.
//
// One store at `<DATA_DIR>/oabc-write/secret-approvals.json`. Matched secret
// text is never stored or returned: approvals bind bot ID, portable path,
// scanner revision and the SHA-256 of the exact matched line(s).

import os from 'node:os';
import path from 'node:path';
import { listLocalBots } from './adapters/orca-cli';
import {
  BACKUP_SECRET_SCANNER_REVISION,
  addSecretApproval,
  isBackupExcludedPath,
  loadSecretApprovalStore,
  readStableTextFile,
  revokeSecretApproval,
  saveSecretApprovalStore,
  scanSecretPathLabel,
  scanSecretText,
  validatePortableRelativePath,
  type SecretApprovalStore,
  type SecretTextFinding,
} from './oabc-backup';
import type { FeatureFlags } from './oabc-feature-flags';
import { checkContainedPath } from './oabc-path-guard';
import { resolveLocalBotTarget } from './oabc-rules-target';
import {
  OABC_BUSY_TEXT,
  OABC_SECRET_APPROVALS_FILE,
  ensureOabcWriteDir,
  inspectOabcWriteDir,
  withOabcJobLock,
} from './oabc-write';
import type { ApiRouteContext } from './routes';
import type { OwnerCredentialProof } from './types';
const APPROVAL_BODY_KEYS = new Set(['localBotId', 'path', 'lineNumbers', 'action', 'currentPassword']);
export type OabcSecretApprovalStoreLoadResult =
  | { readonly ok: true; readonly store: SecretApprovalStore }
  | { readonly ok: false; readonly reason: string; readonly message: string };
export type OabcSecretApprovalStoreSaveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string };
const EMPTY_APPROVAL_STORE: SecretApprovalStore = Object.freeze({
  schemaVersion: 1 as const,
  approvals: Object.freeze([]),
});

export async function loadOabcSecretApprovals(dataDir: string): Promise<OabcSecretApprovalStoreLoadResult> {
  const folder = inspectOabcWriteDir(dataDir);
  if (!folder.ok) return folder;
  if (!folder.exists) return { ok: true, store: EMPTY_APPROVAL_STORE };
  const loaded = await loadSecretApprovalStore(path.join(folder.writeDir, OABC_SECRET_APPROVALS_FILE));
  if (!loaded.ok) return loaded;
  return { ok: true, store: loaded.value };
}

export async function saveOabcSecretApprovals(
  dataDir: string,
  store: SecretApprovalStore,
): Promise<OabcSecretApprovalStoreSaveResult> {
  const folder = await ensureOabcWriteDir(dataDir);
  if (!folder.ok) return folder;
  const saved = await saveSecretApprovalStore(path.join(folder.writeDir, OABC_SECRET_APPROVALS_FILE), store);
  if (!saved.ok) return saved;
  return { ok: true };
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
interface SecretApprovalRequest {
  readonly localBotId: string;
  readonly path: string;
  readonly lineNumbers: readonly number[];
  readonly action: 'approve' | 'revoke';
}
function parseApprovalRequest(
  raw: unknown,
): { ok: true; value: SecretApprovalRequest } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) return { ok: false, error: 'request body must be an object' };
  for (const key of Object.keys(raw)) {
    if (!APPROVAL_BODY_KEYS.has(key)) {
      return { ok: false, error: 'request body contains an unsupported field' };
    }
  }
  if (typeof raw.localBotId !== 'string' || raw.localBotId.length === 0) {
    return { ok: false, error: 'localBotId is required' };
  }
  const portable = validatePortableRelativePath(raw.path);
  if (!portable.ok) return { ok: false, error: 'path is not a safe bot-relative path' };
  if (!Array.isArray(raw.lineNumbers)) return { ok: false, error: 'lineNumbers must be a list' };
  if (raw.lineNumbers.length === 0) return { ok: false, error: 'lineNumbers must be a non-empty list' };
  const lineNumbers: number[] = [];
  for (const value of raw.lineNumbers) {
    if (!Number.isSafeInteger(value) || (value as number) < 1) {
      return { ok: false, error: 'lineNumbers must contain positive integers' };
    }
    lineNumbers.push(value as number);
  }
  if (raw.action !== 'approve' && raw.action !== 'revoke') {
    return { ok: false, error: 'action must be approve or revoke' };
  }
  return {
    ok: true,
    value: { localBotId: raw.localBotId, path: portable.path, lineNumbers, action: raw.action },
  };
}
function secretApprovalEnabled(flags: Pick<FeatureFlags, 'isEnabled'>): boolean {
  return flags.isEnabled('rulesApply')
    || flags.isEnabled('backupRestore')
    || flags.isEnabled('backupRun');
}
function selectSecretFindings(
  findings: readonly SecretTextFinding[],
  lineNumbers: readonly number[],
): { findings: readonly SecretTextFinding[]; lines: readonly number[] } | null {
  const requested = [...new Set(lineNumbers)].sort((left, right) => left - right);
  const requestedSet = new Set(requested);
  const selected = findings.filter((finding) => finding.lines.some((line) => requestedSet.has(line)));
  if (selected.length === 0) return null;
  const covered = new Set<number>();
  for (const finding of selected) {
    for (const line of finding.lines) covered.add(line);
  }
  if (requested.some((line) => !covered.has(line))) return null;
  const unique = new Map<string, SecretTextFinding>();
  for (const finding of selected) {
    if (!unique.has(finding.lineSha256)) unique.set(finding.lineSha256, finding);
  }
  const lines = [...covered].sort((left, right) => left - right);
  return { findings: [...unique.values()], lines };
}
export interface OabcSecretApprovalResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function failureOutcome(status: number, code: string, error: string): OabcSecretApprovalResult {
  return { status, body: { ok: false, code, error } };
}
function fileFailureOutcome(
  reason: 'unreadable' | 'linked' | 'binary' | 'over-limit' | 'changed-during-read' | 'unknown-entry',
): OabcSecretApprovalResult {
  if (reason === 'over-limit') return failureOutcome(413, 'FILE_TOO_LARGE', 'file is too large to approve');
  if (reason === 'changed-during-read') return failureOutcome(409, 'FILE_CHANGED', 'file could not be read safely');
  if (reason === 'unreadable') return failureOutcome(409, 'FILE_UNREADABLE', 'file could not be read safely');
  if (reason === 'binary') return failureOutcome(400, 'FILE_NOT_TEXT', 'file cannot be approved');
  return failureOutcome(400, 'FILE_UNSAFE', 'file cannot be approved');
}
function busyOutcome(): OabcSecretApprovalResult {
  return { status: 409, body: { code: 'busy', locations: [], marker: null, text: OABC_BUSY_TEXT } };
}
interface ApplySecretApprovalInput {
  readonly ctx: ApiRouteContext;
  readonly request: SecretApprovalRequest;
  readonly approvedBotsRoot: string;
  readonly dataDir: string;
  readonly approvedAt: string;
}
async function applySecretApproval(input: ApplySecretApprovalInput): Promise<OabcSecretApprovalResult> {
  const request = input.request;
  if (isBackupExcludedPath(request.path)) {
    return failureOutcome(400, 'PATH_NOT_ALLOWED', 'this path is excluded from secret approvals');
  }
  if (scanSecretPathLabel(request.path).matched) {
    return failureOutcome(400, 'NAME_SECRET', 'secret-like path names cannot be approved');
  }
  let listed;
  try {
    listed = await listLocalBots(input.ctx.cliRunner);
  } catch {
    return failureOutcome(502, 'BOT_LIST_FAILED', 'local bot list could not be read');
  }
  const resolved = await resolveLocalBotTarget({
    approvedBotsRoot: input.approvedBotsRoot,
    bots: listed.bots.map((bot) => ({ id: bot.id, name: bot.name })),
    localBotId: request.localBotId,
  });
  if (!resolved.ok) return failureOutcome(404, 'BOT_NOT_RESOLVED', 'local bot could not be resolved');
  const target = resolved.target;
  const absolute = path.join(target.physicalHome, ...request.path.split('/'));
  const located = checkContainedPath(absolute, { approvedRoots: [target.physicalHome] });
  if (!located.ok && located.reason === 'not-found') return failureOutcome(404, 'FILE_NOT_FOUND', 'file was not found');
  const read = await readStableTextFile(absolute, target.physicalHome);
  if (!read.ok) return fileFailureOutcome(read.reason);
  const scan = scanSecretText(read.text);
  const selected = selectSecretFindings(scan.findings, request.lineNumbers);
  if (!selected) return failureOutcome(400, 'NO_SECRET_MATCH', 'no secret match at the requested lines');
  const loaded = await loadOabcSecretApprovals(input.dataDir);
  if (!loaded.ok) {
    return failureOutcome(409, 'APPROVAL_STORE_UNAVAILABLE', 'secret approval store could not be read');
  }
  let next = loaded.store;
  for (const finding of selected.findings) {
    const key = {
      botId: target.botId,
      path: request.path,
      scannerRevision: BACKUP_SECRET_SCANNER_REVISION,
      lineSha256: finding.lineSha256,
      approvedAt: input.approvedAt,
    };
    const updated = request.action === 'approve'
      ? addSecretApproval(next, key)
      : revokeSecretApproval(next, key);
    if (!updated.ok) return failureOutcome(409, 'APPROVAL_FAILED', 'secret approval could not be updated');
    next = updated.value;
  }
  const changed = request.action === 'approve' || next.approvals.length !== loaded.store.approvals.length;
  if (changed) {
    const saved = await saveOabcSecretApprovals(input.dataDir, next);
    if (!saved.ok) {
      return failureOutcome(500, 'APPROVAL_STORE_WRITE_FAILED', 'secret approval store could not be saved');
    }
  }
  return {
    status: 200,
    body: {
      ok: true,
      action: request.action,
      localBotId: target.botId,
      path: request.path,
      lineNumbers: selected.lines,
    },
  };
}
export interface OabcSecretApprovalRouteOptions {
  readonly flags: Pick<FeatureFlags, 'isEnabled'>;
  readonly verifyOwnerReauth: (
    ctx: ApiRouteContext,
    body: Record<string, any> | null,
  ) => Promise<OwnerCredentialProof | null>;
  readonly approvedBotsRoot?: string;
  readonly dataDir?: string;
  readonly now?: () => number;
}
/**
 * Body-level handler for `POST /api/oabc/write/secret-approval`. Chunk (a3)
 * binds it with the shared JSON body cap, Content-Type and Gate 3 checks.
 * Returns `null` only when `verifyOwnerReauth` already answered the request.
 */
export async function handleOabcSecretApprovalRoute(
  ctx: ApiRouteContext,
  body: unknown,
  options: OabcSecretApprovalRouteOptions,
): Promise<OabcSecretApprovalResult | null> {
  if (!ctx.loopbackDirect) {
    return failureOutcome(403, 'OABC_SECRET_APPROVAL_PC_ONLY', 'secret approval is available only on the owner PC');
  }
  if (!options || !options.flags || !secretApprovalEnabled(options.flags)) {
    return failureOutcome(403, 'FEATURE_DISABLED', 'secret approval is disabled');
  }
  if (typeof options.verifyOwnerReauth !== 'function') {
    return failureOutcome(403, 'OWNER_REAUTH_REQUIRED', 'owner verification is unavailable');
  }
  const parsed = parseApprovalRequest(body);
  if (!parsed.ok) return failureOutcome(400, 'INVALID_INPUT', parsed.error);
  const proof = await options.verifyOwnerReauth(ctx, isPlainRecord(body) ? body : null);
  if (!proof) return null;
  const dataDir = options.dataDir ?? ctx.store.root;
  const approvedBotsRoot = options.approvedBotsRoot ?? path.join(os.homedir(), '.orca', 'bots');
  const now = options.now ?? ctx.now;
  try {
    const locked = await withOabcJobLock(dataDir, async () => ctx.store.withSettingsMutationGuard(async (guard) => {
      const current = await guard.read();
      if (current.passwordHash !== proof.passwordHash || current.passwordSalt !== proof.passwordSalt) {
        return failureOutcome(
          409,
          'OWNER_REAUTH_STALE',
          'รหัสผ่านเจ้าของเครื่องถูกเปลี่ยนระหว่างการบันทึก กรุณายืนยันใหม่',
        );
      }
      const approvedAt = new Date(now()).toISOString();
      return applySecretApproval({ ctx, request: parsed.value, approvedBotsRoot, dataDir, approvedAt });
    }));
    if (!locked.ok) {
      if (locked.busy) return busyOutcome();
      return failureOutcome(500, 'APPROVAL_FAILED', 'secret approval lock failed');
    }
    return locked.value;
  } catch {
    return failureOutcome(500, 'APPROVAL_FAILED', 'secret approval failed');
  }
}

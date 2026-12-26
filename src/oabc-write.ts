// OABC B2 shared helper for `<DATA_DIR>/oabc-write` and the B2 job lock.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { withProcessLock, type LockLease } from './oabc-locks';
import { checkContainedPath, resolveLocalRoot, runGuardedIo } from './oabc-path-guard';

export const OABC_WRITE_DIR_NAME = 'oabc-write';
export const OABC_SECRET_APPROVALS_FILE = 'secret-approvals.json';
export const OABC_B2_JOB_LOCK_NAME = 'oabc-b2-job';
export const OABC_BUSY_TEXT = 'มีการสำรองหรือเขียนไฟล์กำลังทำงานอยู่ กรุณาลองใหม่';
export type OabcWriteFailure = { readonly ok: false; readonly reason: string; readonly message: string };
export type OabcWriteFolderResult =
  | { readonly ok: true; readonly root: string; readonly writeDir: string; readonly exists: boolean }
  | OabcWriteFailure;
export function resolveOabcSecretApprovalsPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), OABC_WRITE_DIR_NAME, OABC_SECRET_APPROVALS_FILE);
}
export function resolveOabcJobLockRoot(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'locks');
}
export function inspectOabcWriteDir(dataDir: string): OabcWriteFolderResult {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    return { ok: false, reason: 'invalid-path', message: 'data folder is required' };
  }
  const root = resolveLocalRoot(path.resolve(dataDir), { mustExist: true, rejectLinkInAncestors: true });
  if (!root.ok) return { ok: false, reason: root.reason, message: 'data folder is not usable' };
  const writeDir = path.join(root.realPath, OABC_WRITE_DIR_NAME);
  const checked = checkContainedPath(writeDir, { approvedRoots: [root.realPath], allowMissingLeaf: true });
  if (!checked.ok) return { ok: false, reason: checked.reason, message: 'oabc-write folder is not usable' };
  if (checked.exists && !checked.isDirectory) {
    return { ok: false, reason: 'not-directory', message: 'oabc-write is not a directory' };
  }
  return { ok: true, root: root.realPath, writeDir, exists: checked.exists };
}
export async function ensureOabcWriteDir(dataDir: string): Promise<OabcWriteFolderResult> {
  const inspected = inspectOabcWriteDir(dataDir);
  if (!inspected.ok || inspected.exists) return inspected;
  try {
    await runGuardedIo(
      inspected.writeDir,
      { approvedRoots: [inspected.root], allowMissingLeaf: true },
      async (validated) => {
        await fsp.mkdir(validated.absolutePath);
      },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      return { ok: false, reason: 'create-failed', message: 'oabc-write folder could not be created' };
    }
  }
  return inspectOabcWriteDir(dataDir);
}
export type OabcJobLockResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly busy: boolean; readonly code: string; readonly message: string };
export async function withOabcJobLock<T>(
  dataDir: string,
  task: (lease: LockLease) => Promise<T>,
): Promise<OabcJobLockResult<T>> {
  const locked = await withProcessLock(
    { root: resolveOabcJobLockRoot(dataDir), name: OABC_B2_JOB_LOCK_NAME, kind: 'process', label: 'oabc-b2-job', timeoutMs: 0 },
    task,
  );
  if (locked.ok) return { ok: true, value: locked.value };
  return { ok: false, busy: locked.code === 'LOCKED', code: locked.code, message: locked.message };
}

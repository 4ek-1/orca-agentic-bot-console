// TEST-ONLY SUPPORT — compiled only into `dist-test/`, never `dist/`.
//
// The synthetic ACL authority lives here as an in-memory stub of the internal
// `oabc-backup-acl` module. `loadBackupModuleWithSyntheticAcl` replaces that
// module in the require cache *before* `oabc-backup` is loaded, so the tested
// module can grant capabilities only through its own `validateBackupRoot`
// path. There are no keys, signatures or production hooks anywhere.
//
// This file is excluded from the production build by name (`*test-support.ts`),
// npm pack does not include `src/`, and Tauri bundles only `dist/`.
//
// It also provides a tiny I/O fault injector so a test can force a failure
// after the snapshot attempt directory exists, without adding any test hook to
// the production module.

import { createRequire } from 'node:module';
import { promises as fsp } from 'node:fs';

const localRequire = createRequire(__filename);

interface SyntheticAclModule {
  inspectBackupRootAcl(request: { root: string; volumeRoot: string }): {
    ok: true;
    aclSource: 'native-dacl';
    validatedAt: number;
  };
}

const syntheticAclModule: SyntheticAclModule = {
  inspectBackupRootAcl() {
    return { ok: true, aclSource: 'native-dacl', validatedAt: Date.now() };
  },
};

/**
 * Loads `oabc-backup` with the internal ACL module replaced by an in-memory
 * stub that only returns synthetic success. Grants still come from the tested
 * module's `validateBackupRoot`, and only the exact returned object is valid.
 */
export function loadBackupModuleWithSyntheticAcl(): typeof import('./oabc-backup') {
  const aclPath = localRequire.resolve('./oabc-backup-acl');
  const backupPath = localRequire.resolve('./oabc-backup');
  delete localRequire.cache[backupPath];
  localRequire.cache[aclPath] = {
    id: aclPath,
    filename: aclPath,
    loaded: true,
    exports: syntheticAclModule,
    children: [],
    paths: [],
  } as unknown as NodeModule;
  return localRequire('./oabc-backup') as typeof import('./oabc-backup');
}

type PromisesWithOpen = { open: typeof fsp.open };

/**
 * Runs `task` with the first staged (`wx`) file creation failing. Tests use this
 * to reach the attempt-created cleanup branch deterministically.
 */
export async function withInjectedWriteFailure<T>(task: () => Promise<T>): Promise<T> {
  const target = fsp as unknown as PromisesWithOpen;
  const original = target.open;
  target.open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    if (flags === 'wx' && String(file).includes('.partial')) {
      throw new Error('injected write failure');
    }
    return (original as (...args: unknown[]) => Promise<unknown>)(file, flags, mode);
  }) as typeof fsp.open;
  try {
    return await task();
  } finally {
    target.open = original;
  }
}

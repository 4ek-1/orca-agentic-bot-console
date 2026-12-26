import { promises as fsp } from 'node:fs';
import type { Profile } from './types';
import { canonicalDataRootKey, type ProfileActivationResult, type Store } from './store';

/**
 * B1: the only place that may instrument the store for tests. Production code
 * (`src/store.ts`) keeps inert internal boundaries; nothing here is compiled
 * into `dist/` (tsconfig.json) and there is no HTTP, IPC or env route to it.
 */

/** Install a one-off pause at the lock-record publication boundary in test builds only. */
export function pauseBeforeLockRecordPublishForTest(store: Store, pause: () => Promise<void>): void {
  const internal = store as unknown as { beforeLockRecordPublish: () => Promise<void> };
  internal.beforeLockRecordPublish = pause;
}

/** Install a one-off pause just before a stale-guard reap claim in test builds only. */
export function pauseBeforeStaleGuardReclaimForTest(store: Store, pause: () => Promise<void>): void {
  const internal = store as unknown as { beforeStaleGuardReclaim: () => Promise<void> };
  internal.beforeStaleGuardReclaim = pause;
}

/**
 * Take the same settings.lock/server.lock guard a production caller takes.
 * `canonicalDataRootKey` is imported from the store so the guard key is never
 * re-implemented here (no lock logic change).
 */
export async function withLockGuardForTest<T>(
  store: Store,
  lockName: 'settings.lock' | 'server.lock',
  task: () => Promise<T>,
): Promise<T> {
  const internal = store as unknown as {
    root: string;
    file: (name: string) => string;
    withLockGuard: <R>(canonicalRoot: string, lockPath: string, task: () => Promise<R>) => Promise<R>;
  };
  await fsp.mkdir(internal.root, { recursive: true });
  const canonicalRoot = await canonicalDataRootKey(internal.root);
  return internal.withLockGuard(canonicalRoot, internal.file(lockName), task);
}

export function setLegacyProcessStartTimeQueryForTest(
  store: Store,
  query: (pid: number, timeoutMs: number) => Promise<number | null>,
): void {
  const internal = store as unknown as { queryLegacyProcessStartTime: (pid: number, timeoutMs: number) => Promise<number | null> };
  internal.queryLegacyProcessStartTime = query;
}

export function observeLegacyProcessStartTimeQueryForTest(
  store: Store,
  observe: (query: { pid: number; timeoutMs: number; result: number | null }) => void,
): void {
  const internal = store as unknown as { queryLegacyProcessStartTime: (pid: number, timeoutMs: number) => Promise<number | null> };
  const query = internal.queryLegacyProcessStartTime.bind(store);
  internal.queryLegacyProcessStartTime = async (pid, timeoutMs) => {
    const result = await query(pid, timeoutMs);
    observe({ pid, timeoutMs, result });
    return result;
  };
}

/** The explicit `{ fixture: true }` opt-out, available to tests only. */
export function saveProfileForFixture(store: Store, profile: Profile): Promise<Profile> {
  return store.saveProfile(profile, { fixture: true });
}

/** The explicit `{ fixture: true }` opt-out, available to tests only. */
export function activateProfileForFixture(
  store: Store,
  id: string,
  validate: (profile: Profile) => Promise<boolean> | boolean,
): Promise<ProfileActivationResult> {
  return store.activateProfile(id, validate, { fixture: true });
}

/** The explicit `{ fixture: true }` opt-out, available to tests only. */
export function deleteProfileForFixture(store: Store, id: string): Promise<void> {
  return store.deleteProfile(id, { fixture: true });
}

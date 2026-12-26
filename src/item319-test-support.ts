import path from 'node:path';
import type { Store } from './store';

/**
 * Item 319 Wave 2 test support (test build only, excluded from `dist/`).
 *
 * Installs a deterministic one-shot write barrier on the Store's private
 * atomic write boundary and observes entries into the per-root profile
 * mutation queue. Tests can hold the first writer at a known point while the
 * second request reaches the queue, proving both lock orders without relying
 * on scheduler timing.
 */
export interface StoreWriteBarrier {
  reached: Promise<void>;
  secondQueueEntry: Promise<void>;
  release(): void;
  uninstall(): void;
}

export function installStoreWriteBarrier(
  store: Store,
  when: (file: string, data: string) => boolean,
): StoreWriteBarrier {
  const internal = store as unknown as {
    atomicWrite: (file: string, data: string) => Promise<void>;
    serializeProfileMutation: <T>(task: () => Promise<T>) => Promise<T>;
  };
  const originalAtomicWrite = internal.atomicWrite;
  const originalSerialize = internal.serializeProfileMutation;
  const hadOwnAtomicWrite = Object.prototype.hasOwnProperty.call(store, 'atomicWrite');
  const hadOwnSerialize = Object.prototype.hasOwnProperty.call(store, 'serializeProfileMutation');

  let paused = false;
  let entries = 0;
  let releaseBarrier!: () => void;
  const releasePromise = new Promise<void>((resolve) => { releaseBarrier = resolve; });
  let markReached!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  let markSecondEntry!: () => void;
  const secondQueueEntry = new Promise<void>((resolve) => { markSecondEntry = resolve; });

  internal.atomicWrite = async function atomicWriteWithBarrier(file: string, data: string) {
    if (!paused && when(file, data)) {
      paused = true;
      markReached();
      await releasePromise;
    }
    return originalAtomicWrite.call(store, file, data);
  };
  internal.serializeProfileMutation = function serializeProfileMutationObserved<T>(task: () => Promise<T>): Promise<T> {
    entries += 1;
    if (entries === 2) markSecondEntry();
    return originalSerialize.call(store, task) as Promise<T>;
  };

  return {
    reached,
    secondQueueEntry,
    release: releaseBarrier,
    uninstall() {
      if (hadOwnAtomicWrite) internal.atomicWrite = originalAtomicWrite;
      else delete (store as unknown as { atomicWrite?: unknown }).atomicWrite;
      if (hadOwnSerialize) internal.serializeProfileMutation = originalSerialize;
      else delete (store as unknown as { serializeProfileMutation?: unknown }).serializeProfileMutation;
    },
  };
}

export async function waitForStoreBarrier(promise: Promise<void>, label: string, timeoutMs = 10_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isBasename(file: string, basename: string): boolean {
  return path.basename(file).toLowerCase() === basename.toLowerCase();
}

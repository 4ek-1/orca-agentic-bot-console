import type { ChildProcess } from 'node:child_process';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Test-file child hygiene.
 *
 * Every child a test starts is tracked on its original, non-detached
 * `ChildProcess` object. The object holds the operating-system process handle,
 * so stopping goes through that handle only: one `SIGKILL`, a bounded wait for
 * `exit`, and on Windows a held-handle `kill(0)` check for an already ended
 * process. There is no process-list search, no marker sweep, no tree or group
 * kill and no bare-PID lookup, so a reused process number can never target an
 * unrelated program.
 *
 * `stopTestChild` is memoized per child: startup catch, test `finally` and the
 * file-level `after` hook share the same promise. A child that cannot be
 * confirmed stopped fails the test; an undeleted folder only warns.
 */
export interface TestChildStopResult {
  /** The operating system confirmed the main process ended (or Node saw exit). */
  stopped: boolean;
  /** Node delivered the child's `exit` event within the wait bound. */
  exited: boolean;
}

export interface FixtureTeardownOptions {
  /** A tracked browser session whose `close()` stops the browser (and closes its CDP clients). */
  browser?: {
    close: () => Promise<boolean | TestChildStopResult>;
    child?: ChildProcess;
  } | null;
  /** A spawned browser launcher when no session object exists yet. */
  chromeChild?: ChildProcess | null;
  /** The fixture HTTP server. */
  server?: Server | null;
  /** Test seam: replaces the default launcher stop (`stopTestChild`). */
  stopChrome?: (child: ChildProcess) => Promise<boolean>;
  /** Upper bound for the fixture server to report it closed. */
  serverCloseTimeoutMs?: number;
}

export interface FixtureTeardownResult {
  /** Aggregated cleanup errors, reported by the caller instead of thrown here. */
  failures: string[];
  /** False when the browser or launcher main process was not confirmed stopped. */
  chromeStopped: boolean;
  /** False when Chrome's `exit` event had not been delivered at the deadline. */
  chromeExited: boolean;
}

interface TrackedChild {
  child: ChildProcess;
  exited: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  killAttempted: boolean;
  released: boolean;
  stopRequested: boolean;
  exitedBeforeStop: boolean;
  stopPromise?: Promise<TestChildStopResult>;
}

const tracked = new Map<ChildProcess, TrackedChild>();
let exitHookInstalled = false;

function ensureTracked(child: ChildProcess): TrackedChild {
  const existing = tracked.get(child);
  if (existing) return existing;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) resolveExit();
  const entry: TrackedChild = {
    child,
    exited: alreadyExited,
    exitPromise,
    resolveExit,
    killAttempted: false,
    released: false,
    stopRequested: false,
    exitedBeforeStop: alreadyExited,
  };
  if (!alreadyExited) {
    child.once('exit', () => {
      entry.exited = true;
      if (!entry.stopRequested) entry.exitedBeforeStop = true;
      resolveExit();
    });
  }
  // An `error` emitted by kill() (for example EPERM) leaves the stop
  // unconfirmed; keep a listener so it is not an unhandled process error.
  child.on('error', () => { /* stop confirmation handles the failure */ });
  tracked.set(child, entry);
  installTrackedChildExitHook();
  return entry;
}

/** Registers a child that must not outlive this test-file process. */
export function trackTestChild<T extends ChildProcess>(child: T): T {
  ensureTracked(child);
  return child;
}

function releaseChildHandles(child: ChildProcess): void {
  try { child.stdout?.destroy(); } catch { /* already gone */ }
  try { child.stderr?.destroy(); } catch { /* already gone */ }
  try { child.stdin?.destroy(); } catch { /* already gone */ }
  try { child.unref(); } catch { /* already gone */ }
}

function waitForTrackedExit(entry: TrackedChild, timeoutMs: number): Promise<boolean> {
  if (entry.exited) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    entry.exitPromise.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function stopTrackedChild(entry: TrackedChild): Promise<TestChildStopResult> {
  const { child } = entry;
  if (entry.exited) return { stopped: true, exited: true };
  if (!entry.killAttempted) {
    if (process.platform !== 'win32') {
      // A timer callback runs after libuv's reap batch; an exit that arrived
      // meanwhile makes the force kill unnecessary.
      await delay(0);
      if (entry.exited) return { stopped: true, exited: true };
    }
    entry.killAttempted = true;
    try {
      child.kill('SIGKILL');
    } catch {
      // A thrown kill leaves the stop unconfirmed unless Windows reports ESRCH below.
    }
  }
  if (!entry.exited) {
    await waitForTrackedExit(entry, 1_000);
  }
  if (entry.exited) {
    if (!entry.released) {
      entry.released = true;
      releaseChildHandles(child);
    }
    return { stopped: true, exited: true };
  }
  let stopped = false;
  if (process.platform === 'win32') {
    // The original handle is still held here. False without a synchronous
    // error is ESRCH on that handle; True, an emitted error or a throw leaves
    // the stop unconfirmed. Never consult `child.killed` or look up the PID.
    let emittedError = false;
    const onError = (): void => { emittedError = true; };
    child.once('error', onError);
    let returned: boolean | undefined;
    let threw = false;
    try {
      returned = child.kill(0);
    } catch {
      threw = true;
    } finally {
      child.removeListener('error', onError);
    }
    stopped = returned === false && !emittedError && !threw;
  }
  if (!entry.released) {
    entry.released = true;
    releaseChildHandles(child);
  }
  return { stopped, exited: false };
}

/**
 * Stops the tracked child once, through its original handle, with a bounded
 * wait for Node's `exit` event. The memoized result is shared by every cleanup
 * path for that child.
 */
export function stopTestChild(child: ChildProcess): Promise<TestChildStopResult> {
  const entry = ensureTracked(child);
  entry.stopRequested = true;
  if (!entry.stopPromise) entry.stopPromise = stopTrackedChild(entry);
  return entry.stopPromise;
}

/**
 * True when the child's `exit` event arrived (or its exit state was already
 * set) before any stop was requested for it. The caller uses this at a fixture
 * boundary to fail an unexpected Chrome exit; the stop itself still reports
 * the already exited child as stopped and sends no signal.
 */
export function testChildExitedBeforeStop(child: ChildProcess): boolean {
  return tracked.get(child)?.exitedBeforeStop ?? false;
}

function installTrackedChildExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Synchronous on purpose: the process exits immediately after this hook.
  // On Windows, signal at most once through an untried original handle; a
  // handle whose stop already tried a kill is not signalled again. On a hard
  // crash Node's kill-on-close job normally stops direct non-detached
  // children (grandchildren can break away).
  process.once('exit', () => {
    for (const entry of tracked.values()) {
      if (process.platform === 'win32' && !entry.exited && !entry.killAttempted) {
        entry.killAttempted = true;
        try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
      }
      releaseChildHandles(entry.child);
    }
  });
}

/**
 * Closes a fixture HTTP server with a bound, destroying live sockets first so a
 * client that outlived the browser cannot keep the callback pending. Returns the
 * cleanup errors instead of throwing.
 */
export async function closeFixtureServer(
  server: Server | null | undefined,
  { timeoutMs = 5_000 }: { timeoutMs?: number } = {},
): Promise<string[]> {
  const failures: string[] = [];
  if (!server?.listening) return failures;
  const closed = new Promise<void>((resolve) => {
    try { server.close(() => resolve()); } catch { resolve(); }
  });
  try { server.closeAllConnections?.(); } catch { /* already closed */ }
  const finished = await new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    closed.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!finished) {
    failures.push('fixture HTTP server still listening after the shutdown deadline');
  }
  return failures;
}

/**
 * Stops the browser (and its CDP clients) first, then always closes the HTTP
 * server and its sockets on every outcome. The aggregated cleanup errors are
 * returned instead of thrown.
 */
export async function closeFixtureResources(options: FixtureTeardownOptions = {}): Promise<FixtureTeardownResult> {
  const failures: string[] = [];
  let chromeStopped = true;
  let chromeExited = true;
  if (options.browser) {
    const raw = await options.browser.close().catch(() => ({ stopped: false, exited: false }));
    if (typeof raw === 'boolean') {
      chromeStopped = raw;
      chromeExited = raw;
    } else {
      chromeStopped = raw.stopped;
      chromeExited = raw.exited;
    }
  } else if (options.chromeChild) {
    const result = options.stopChrome
      ? await options.stopChrome(options.chromeChild).then(
          (stopped) => ({ stopped, exited: stopped }),
          () => ({ stopped: false, exited: false }),
        )
      : await stopTestChild(options.chromeChild).catch(() => ({ stopped: false, exited: false }));
    chromeStopped = result.stopped;
    chromeExited = result.exited;
  }
  const unexpectedExit = Boolean(
    (options.browser?.child && testChildExitedBeforeStop(options.browser.child))
    || (options.chromeChild && testChildExitedBeforeStop(options.chromeChild)),
  );
  if (unexpectedExit) failures.push('headless Chrome exited unexpectedly before teardown');
  if (!chromeStopped) failures.push('headless Chrome did not exit');
  failures.push(...await closeFixtureServer(options.server, { timeoutMs: options.serverCloseTimeoutMs }));
  return { failures, chromeStopped, chromeExited };
}

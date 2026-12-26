import { writeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Shutdown helpers for `tools/oabc-visual-check.mjs`.
 *
 * Every helper is bounded and returns a list of plain error strings instead of
 * throwing, so the runner can report an incomplete cleanup (a child that is
 * still running, a failed kill, a temporary directory that could not be
 * removed, or a cleanup timeout) and exit non-zero rather than claiming
 * success while resources are left behind.
 */

export function childIsRunning(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

/**
 * Stops a child process with a bounded wait and releases its stdio pipes.
 * Returns the cleanup errors; an empty list means the child is no longer running.
 */
export async function stopChild(child, { timeoutMs = 3000, killGraceMs = 1000, label = 'child' } = {}) {
  const errors = [];
  if (!child) return errors;
  if (childIsRunning(child)) {
    let alreadyGone = false;
    const stopped = new Promise((resolve) => child.once('exit', resolve));

    // Node returns `false` from `kill()` when the signal could not be sent,
    // which is either a process that has already exited or a real failure. A
    // false return for a live child is recorded immediately, so a child that
    // exits during the following wait cannot turn a failed kill into success.
    const attemptKill = (phase, ...args) => {
      let signalled;
      try {
        signalled = child.kill(...args);
      } catch (error) {
        // ESRCH means the OS process is already gone and only the exit event is
        // still pending; any other kill failure is a real cleanup error.
        if (error?.code === 'ESRCH') alreadyGone = true;
        else errors.push(`${label}: ${phase} kill failed (${error?.message || error})`);
        return;
      }
      if (signalled === false) {
        if (child.exitCode !== null || child.signalCode !== null) alreadyGone = true;
        else errors.push(`${label}: ${phase} kill failed (kill() returned false)`);
      }
    };

    attemptKill('graceful');
    if (!alreadyGone) {
      await Promise.race([stopped, delay(timeoutMs)]);
      if (childIsRunning(child)) {
        attemptKill('forced', 'SIGKILL');
        if (!alreadyGone) await Promise.race([stopped, delay(killGraceMs)]);
      }
    }
    if (!alreadyGone && childIsRunning(child)) {
      errors.push(`${label}: still running ${timeoutMs + killGraceMs} ms after the shutdown deadline`);
    }
  }
  // Release the pipe handles even when the OS process is slow to disappear.
  child.stdout?.destroy?.();
  child.stderr?.destroy?.();
  if (childIsRunning(child)) child.unref?.();
  return errors;
}

/**
 * Removes the temporary runtime root with a bounded wait. Returns the cleanup
 * errors; an empty list means the directory was removed.
 */
export async function removeTempRoot(dir, { timeoutMs = 5000, label = 'temporary profile', remove = rm } = {}) {
  const errors = [];
  if (!dir) return errors;
  let settled = false;
  const removal = Promise.resolve()
    .then(() => remove(dir, { recursive: true, force: true, maxRetries: 0 }))
    .then(
      () => { settled = true; },
      (error) => {
        settled = true;
        errors.push(`${label}: removal failed (${error?.message || error})`);
      }
    );
  await Promise.race([removal, delay(timeoutMs)]);
  if (!settled) errors.push(`${label}: removal did not finish within ${timeoutMs} ms`);
  return errors;
}

/**
 * Writes a diagnostic line synchronously, so a following `process.exit(1)` on
 * the cleanup-failure path cannot truncate it.
 */
export function writeDiagnostic(line) {
  try {
    writeSync(2, line);
  } catch {
    process.stderr.write(line);
  }
}

/** Prints one diagnostic per cleanup error plus a one-line summary. */
export function reportCleanupFailures(errors, write = writeDiagnostic) {
  if (errors.length === 0) return;
  const plural = errors.length === 1 ? 'error' : 'errors';
  write(`oabc-visual-check: cleanup incomplete (${errors.length} ${plural}); the run cannot be reported as successful:\n`);
  for (const error of errors) write(`oabc-visual-check:   ${error}\n`);
  write('oabc-visual-check: a leftover process may still hold the temporary profile; stop it or remove the directory, then re-run.\n');
}

/**
 * The runner's exit code. A completed matrix is only successful (0) when every
 * check passed and cleanup finished; a check failure, an incomplete cleanup or
 * a run that never completed is a failure (1).
 */
export function runExitCode({ completed, checkFailure = null, cleanupErrors = [] }) {
  return completed && !checkFailure && cleanupErrors.length === 0 ? 0 : 1;
}

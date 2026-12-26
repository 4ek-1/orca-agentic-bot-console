// Chunk F (item 283) · Sunday readings/thresholds read cap.
//
// The quota adapter reads Sunday's `thresholds.json` and
// `readings/latest.json` through a bounded read of at most cap + 1 bytes. A
// file over `SUNDAY_FILE_MAX_BYTES` (1 MiB) is treated exactly like any other
// unreadable file (unknown quota, no percentage); a partial value is never
// projected, and a file that keeps growing during the read is still rejected.

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Settings } from './types';
import {
  getQuotaSnapshot,
  loadSundayThresholds,
  readBounded,
  readBoundedSync,
  SUNDAY_FILE_MAX_BYTES,
} from './adapters/quota';
import type { CliRunner } from './adapters/orca-cli';
import { createSuiteTempDir } from './test-temp-dirs';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await createSuiteTempDir('orca-console-quota-cap-');
  dirs.push(dir);
  return dir;
}

function settingsFor(dir: string): Settings {
  return {
    schemaVersion: 2,
    optionsPath: path.join(dir, 'sunday', 'departments.json'),
    sundayThresholdsPath: path.join(dir, 'sunday', 'thresholds.json'),
    sundayLatestReadingPath: path.join(dir, 'sunday', 'readings', 'latest.json'),
    coordinatorProvider: 'claude',
    auth: { requirePasswordOnPc: true },
    server: { port: 3000, bindHost: '127.0.0.1' },
    remoteAccess: {
      mode: 'off',
      preferredMode: 'tailscale-funnel',
      tailscaleFunnel: { url: '' },
      tailscaleServe: { url: '' },
      cloudflareTunnel: { configured: false, hostname: '', tunnelName: '', accessConfigured: false },
    },
    desktop: { autoStart: true, minimizeToTray: true, autoCheckUpdates: true },
    globalBlocked: [],
    backup: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [] },
  };
}

/** A CLI fallback that always fails, so a missing reading stays unavailable. */
const failingRunner: CliRunner = async () => {
  throw new Error('CLI unavailable in this test');
};

const PASS_THROUGH = (value: string): string => value;

/** Sizes measured on the owner machine (metadata stat of the real Sunday files). */
const MEASURED_REAL_THRESHOLDS_BYTES = 2_687;
const MEASURED_REAL_READING_BYTES = 26_325;

interface NodeFsSpyTarget {
  readFileSync: (...args: unknown[]) => unknown;
  statSync: (...args: unknown[]) => unknown;
  promises: {
    readFile: (...args: unknown[]) => Promise<unknown>;
    stat: (...args: unknown[]) => Promise<unknown>;
  };
}

/**
 * Runs `run` with the whole-file readers (`fs.readFileSync` / `fs.readFile`)
 * counted and `stat` reporting `fakeStatSize`. `quota.ts` reaches these through
 * `node:fs` property lookups, so this observes the call sites: a "stat first
 * then read the whole file" or "read the whole file then check the length"
 * mutant makes `wholeFileReads` non-zero, while the bounded reader ignores the
 * fake stat and never calls them.
 */
async function withReadSpy<T>(
  fakeStatSize: number,
  run: () => Promise<T>,
): Promise<{ result: T; wholeFileReads: number }> {
  const nodeFs = require('node:fs') as unknown as NodeFsSpyTarget;
  const original = {
    readFileSync: nodeFs.readFileSync,
    statSync: nodeFs.statSync,
    readFile: nodeFs.promises.readFile,
    stat: nodeFs.promises.stat,
  };
  let wholeFileReads = 0;
  nodeFs.readFileSync = (...args) => {
    wholeFileReads += 1;
    return original.readFileSync(...args);
  };
  nodeFs.promises.readFile = async (...args) => {
    wholeFileReads += 1;
    return original.readFile(...args);
  };
  nodeFs.statSync = (...args) => ({ ...(original.statSync(...args) as object), size: fakeStatSize });
  nodeFs.promises.stat = async (...args) => ({ ...((await original.stat(...args)) as object), size: fakeStatSize });
  try {
    return { result: await run(), wholeFileReads };
  } finally {
    nodeFs.readFileSync = original.readFileSync;
    nodeFs.statSync = original.statSync;
    nodeFs.promises.readFile = original.readFile;
    nodeFs.promises.stat = original.stat;
  }
}

interface NodeFsCloseSpyTarget {
  closeSync: (...args: unknown[]) => unknown;
  promises: {
    open: (...args: unknown[]) => Promise<{ close: () => Promise<void> }>;
  };
}

/** Counts `closeSync` calls and wraps `FileHandle.close` to count async closes. */
async function withHandleCloseSpy<T>(run: () => Promise<T>): Promise<{ result: T; closes: number }> {
  const nodeFs = require('node:fs') as unknown as NodeFsCloseSpyTarget;
  const originalCloseSync = nodeFs.closeSync;
  const originalOpen = nodeFs.promises.open;
  let closes = 0;
  nodeFs.closeSync = (...args) => {
    closes += 1;
    return originalCloseSync(...args);
  };
  nodeFs.promises.open = async (...args) => {
    const handle = await originalOpen(...args);
    const originalClose = handle.close.bind(handle);
    handle.close = async () => {
      closes += 1;
      return originalClose();
    };
    return handle;
  };
  try {
    return { result: await run(), closes };
  } finally {
    nodeFs.closeSync = originalCloseSync;
    nodeFs.promises.open = originalOpen;
  }
}

function thresholdsPayload() {
  return {
    version: 2,
    reserveProvider: 'claude',
    gates: {
      stop: { fiveHour: 90, weekly: 95, monthly: 98, exhausted: 100 },
      reserve: { fiveHour: 65, weekly: 75 },
      highFiveHour: 50,
    },
    maxCacheAgeMinutes: 15,
    antigravityPools: { flash: 'Gemini Models', argon: 'Claude and GPT models' },
    zeroPercentWithoutResetIsUnknown: true,
  };
}

function readingPayload(fiveHourUsedPercent: number) {
  return {
    schema: 'quota-check/1',
    runAtUtc: new Date().toISOString(),
    providers: [
      {
        key: 'claude',
        windows: {
          fiveHour: {
            usedPercent: fiveHourUsedPercent,
            windowMinutes: 300,
            resetsAt: Date.now() + 3_600_000,
          },
          weekly: {
            usedPercent: 12,
            windowMinutes: 10_080,
            resetsAt: Date.now() + 86_400_000,
          },
        },
      },
    ],
  };
}

/** Pads a JSON document with trailing spaces (JSON allows it) to `bytes`. */
function padTo(json: string, bytes: number): string {
  const base = Buffer.byteLength(json);
  if (bytes < base) throw new Error(`payload already exceeds ${bytes} bytes`);
  return json + ' '.repeat(bytes - base);
}

const PRETTY_THRESHOLDS = JSON.stringify(thresholdsPayload(), null, 2);
const PRETTY_READING = JSON.stringify(readingPayload(42), null, 2);

async function writeSundays(
  dir: string,
  reading: string,
  thresholds: string = PRETTY_THRESHOLDS,
): Promise<{ readings: string; thresholds: string }> {
  const sunday = path.join(dir, 'sunday');
  const readings = path.join(sunday, 'readings', 'latest.json');
  const thresholdsPath = path.join(sunday, 'thresholds.json');
  await mkdir(path.join(sunday, 'readings'), { recursive: true });
  await writeFile(readings, reading, 'utf8');
  await writeFile(thresholdsPath, thresholds, 'utf8');
  return { readings, thresholds: thresholdsPath };
}

// ------------------------------------------------- synthetic shapes vs. real

test('synthetic fixture shapes and the measured real files are below the 1 MiB cap', () => {
  assert.equal(SUNDAY_FILE_MAX_BYTES, 1024 * 1024, 'the cap is one named 1 MiB constant');
  const thresholdsBytes = Buffer.byteLength(PRETTY_THRESHOLDS);
  const readingBytes = Buffer.byteLength(PRETTY_READING);
  // TEST FIXTURES (synthetic, not the real Sunday files): ~0.4 KiB
  // pretty-printed thresholds and ~1.6 KiB pretty-printed reading.
  assert.ok(thresholdsBytes < 4 * 1024, `synthetic thresholds fixture is ${thresholdsBytes} bytes`);
  assert.ok(readingBytes < 8 * 1024, `synthetic readings fixture is ${readingBytes} bytes`);
  // Measured on the owner machine: thresholds.json 2,687 bytes and
  // readings/latest.json 26,325 bytes, about 390x/40x below the cap.
  assert.ok(MEASURED_REAL_THRESHOLDS_BYTES < SUNDAY_FILE_MAX_BYTES);
  assert.ok(MEASURED_REAL_READING_BYTES < SUNDAY_FILE_MAX_BYTES);
  assert.ok(MEASURED_REAL_THRESHOLDS_BYTES > thresholdsBytes, 'the real thresholds file is larger than the fixture');
  assert.ok(MEASURED_REAL_READING_BYTES > readingBytes, 'the real reading is larger than the fixture');
});

// -------------------------------------------------------------------- readings

test('a readings file just under the cap is still projected', async () => {
  const dir = await tempDir();
  await writeSundays(dir, padTo(PRETTY_READING, SUNDAY_FILE_MAX_BYTES - 1));
  const snapshot = await getQuotaSnapshot(settingsFor(dir), {
    pathValidator: PASS_THROUGH,
    cliRunner: failingRunner,
  });
  assert.equal(snapshot.source, 'sunday-file');
  assert.equal(snapshot.units[0].fiveHour?.usedPercent, 42);
});

test('a readings file at exactly the cap is still projected', async () => {
  const dir = await tempDir();
  await writeSundays(dir, padTo(PRETTY_READING, SUNDAY_FILE_MAX_BYTES));
  const snapshot = await getQuotaSnapshot(settingsFor(dir), {
    pathValidator: PASS_THROUGH,
    cliRunner: failingRunner,
  });
  assert.equal(snapshot.source, 'sunday-file');
  assert.equal(snapshot.units[0].fiveHour?.usedPercent, 42);
});

test('a valid readings file over the cap is unreadable, never partial', async () => {
  const dir = await tempDir();
  // Valid JSON plus trailing whitespace: parsing would succeed, so only the
  // cap can make this unreadable.
  await writeSundays(dir, padTo(PRETTY_READING, SUNDAY_FILE_MAX_BYTES + 1));
  const { result: snapshot, wholeFileReads } = await withReadSpy(1, () =>
    getQuotaSnapshot(settingsFor(dir), {
      pathValidator: PASS_THROUGH,
      cliRunner: failingRunner,
    }),
  );
  assert.equal(snapshot.source, 'unavailable');
  assert.equal(snapshot.errorCode, 'reading-stale');
  assert.equal(snapshot.units.length, 0, 'no partial percentage is projected');
  assert.equal(snapshot.latestReadingStale, false, 'an oversize file is not treated as a stale valid reading');
  assert.equal(wholeFileReads, 0, 'an over-cap reading is rejected by the bounded read, never read whole');
});

test('readings recover once a small valid file returns', async () => {
  const dir = await tempDir();
  const files = await writeSundays(dir, padTo(PRETTY_READING, SUNDAY_FILE_MAX_BYTES + 1));
  const settings = settingsFor(dir);
  const over = await getQuotaSnapshot(settings, { pathValidator: PASS_THROUGH, cliRunner: failingRunner });
  assert.equal(over.source, 'unavailable');
  assert.equal(over.errorCode, 'reading-stale');

  const recovered = JSON.stringify(readingPayload(57));
  await writeFile(files.readings, recovered, 'utf8');
  const snapshot = await getQuotaSnapshot(settings, { pathValidator: PASS_THROUGH, cliRunner: failingRunner });
  assert.equal(snapshot.source, 'sunday-file');
  assert.equal(snapshot.errorCode, undefined);
  assert.equal(snapshot.units[0].fiveHour?.usedPercent, 57);
});

test('a readings file growing during the bounded read is rejected', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'growing-reading.json');
  await writeFile(file, JSON.stringify(readingPayload(42)), 'utf8');
  let reads = 0;
  const text = await readBounded(file, SUNDAY_FILE_MAX_BYTES, async (handle, buffer, offset, length, position) => {
    reads += 1;
    // The file grows after the first chunk was read: the read must stop at
    // cap + 1 and reject instead of decoding the new, larger file.
    if (reads === 2) appendFileSync(file, 'x'.repeat(SUNDAY_FILE_MAX_BYTES));
    return handle.read(buffer, offset, length, position);
  });
  assert.equal(reads, 2, 'the reader noticed more bytes after the growth');
  assert.equal(text, null);
});

test('a file that grows between path validation and the readings read is rejected', async () => {
  const dir = await tempDir();
  const files = await writeSundays(dir, PRETTY_READING);
  let grew = false;
  const { result: snapshot, wholeFileReads } = await withReadSpy(1, () =>
    getQuotaSnapshot(settingsFor(dir), {
      cliRunner: failingRunner,
      pathValidator: (candidate) => {
        const validated = PASS_THROUGH(candidate);
        if (!grew && validated.endsWith('latest.json')) {
          grew = true;
          // Simulate a writer appending after the size/metadata check but before
          // the bounded read. Spaces keep the grown file valid JSON, so only the
          // bounded read (not an invalid-JSON parse failure) can reject it.
          appendFileSync(validated, ' '.repeat(SUNDAY_FILE_MAX_BYTES));
        }
        return validated;
      },
    }),
  );
  assert.equal(grew, true);
  assert.equal(snapshot.source, 'unavailable');
  assert.equal(snapshot.errorCode, 'reading-stale');
  assert.equal(snapshot.units.length, 0);
  assert.equal(
    wholeFileReads,
    0,
    'getQuotaSnapshot must not fall back to a whole-file read, even when stat reports a small size',
  );
  assert.ok(files.readings.endsWith('latest.json'));
});

// ------------------------------------------------------------------ thresholds

test('a thresholds file just under the cap still loads', async () => {
  const dir = await tempDir();
  const settings = settingsFor(dir);
  await writeSundays(
    dir,
    PRETTY_READING,
    padTo(PRETTY_THRESHOLDS, SUNDAY_FILE_MAX_BYTES - 1),
  );
  const thresholds = loadSundayThresholds(settings, PASS_THROUGH);
  assert.equal(thresholds?.gates.stop.fiveHour, 90);
  const snapshot = await getQuotaSnapshot(settings, { pathValidator: PASS_THROUGH, cliRunner: failingRunner });
  assert.equal(snapshot.thresholdsLoaded, true);
  assert.equal(snapshot.source, 'sunday-file');
});

test('a thresholds file over the cap makes quota unavailable', async () => {
  const dir = await tempDir();
  const settings = settingsFor(dir);
  await writeSundays(
    dir,
    PRETTY_READING,
    padTo(PRETTY_THRESHOLDS, SUNDAY_FILE_MAX_BYTES + 1),
  );
  assert.equal(loadSundayThresholds(settings, PASS_THROUGH), null, 'no thresholds are taken from an oversize file');
  const { result: snapshot, wholeFileReads } = await withReadSpy(1, () =>
    getQuotaSnapshot(settings, { pathValidator: PASS_THROUGH, cliRunner: failingRunner }),
  );
  assert.equal(snapshot.source, 'unavailable');
  assert.equal(snapshot.thresholdsLoaded, false);
  assert.equal(snapshot.errorCode, 'thresholds-unreadable');
  assert.equal(snapshot.thresholds, null);
  assert.equal(snapshot.units.length, 0);
  assert.equal(wholeFileReads, 0, 'an over-cap thresholds file is rejected by the bounded read, never read whole');
});

test('thresholds recover once a small valid file returns', async () => {
  const dir = await tempDir();
  const settings = settingsFor(dir);
  const files = await writeSundays(
    dir,
    PRETTY_READING,
    padTo(PRETTY_THRESHOLDS, SUNDAY_FILE_MAX_BYTES + 1),
  );
  assert.equal(loadSundayThresholds(settings, PASS_THROUGH), null);

  await writeFile(files.thresholds, PRETTY_THRESHOLDS, 'utf8');
  assert.equal(loadSundayThresholds(settings, PASS_THROUGH)?.gates.stop.fiveHour, 90);
  const snapshot = await getQuotaSnapshot(settings, { pathValidator: PASS_THROUGH, cliRunner: failingRunner });
  assert.equal(snapshot.thresholdsLoaded, true);
  assert.equal(snapshot.source, 'sunday-file');
});

test('a thresholds file growing during the bounded read is rejected', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'growing-thresholds.json');
  await writeFile(file, PRETTY_THRESHOLDS, 'utf8');
  let reads = 0;
  const text = readBoundedSync(file, SUNDAY_FILE_MAX_BYTES, (fd, buffer, offset, length, position) => {
    reads += 1;
    if (reads === 2) appendFileSync(file, 'x'.repeat(SUNDAY_FILE_MAX_BYTES));
    return readSync(fd, buffer, offset, length, position);
  });
  assert.equal(reads, 2, 'the reader noticed more bytes after the growth');
  assert.equal(text, null);
});

test('a thresholds file that grows between path validation and the read is rejected', async () => {
  const dir = await tempDir();
  const files = await writeSundays(dir, PRETTY_READING);
  let grew = false;
  const settings = settingsFor(dir);
  const { result: thresholds, wholeFileReads } = await withReadSpy(1, async () =>
    loadSundayThresholds(settings, (candidate) => {
      const validated = PASS_THROUGH(candidate);
      if (!grew && validated.endsWith('thresholds.json')) {
        grew = true;
        // Spaces keep the grown file valid JSON, so only the bounded read can
        // reject it (an invalid-JSON failure would prove nothing).
        appendFileSync(validated, ' '.repeat(SUNDAY_FILE_MAX_BYTES));
      }
      return validated;
    }),
  );
  assert.equal(grew, true);
  assert.equal(thresholds, null);
  assert.equal(
    wholeFileReads,
    0,
    'loadSundayThresholds must not fall back to a whole-file read, even when stat reports a small size',
  );
  assert.ok(files.thresholds.endsWith('thresholds.json'));
});

// ---------------------------------------------------------------------- handles

test('both bounded readers close the file handle, including when the cap is exceeded', async () => {
  const dir = await tempDir();
  const small = path.join(dir, 'small.json');
  const over = path.join(dir, 'over.json');
  await writeFile(small, '{}', 'utf8');
  await writeFile(over, ' '.repeat(SUNDAY_FILE_MAX_BYTES + 1), 'utf8');
  const { closes } = await withHandleCloseSpy(async () => {
    assert.equal(readBoundedSync(small), '{}');
    assert.equal(readBoundedSync(over), null);
    assert.equal(await readBounded(small), '{}');
    assert.equal(await readBounded(over), null);
  });
  assert.equal(closes, 4, 'each sync and async read closes its handle (small and over-cap)');
});

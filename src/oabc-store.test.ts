import { afterEach, test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, defaultProfile } from './store';
import { observeLegacyProcessStartTimeQueryForTest, setLegacyProcessStartTimeQueryForTest, saveProfileForFixture } from './store-test-support';
import { DEFAULT_QUOTA_POLICY, evaluateQuotaPolicy, type QuotaPolicyV1, type QuotaUnitInput } from './quota-policy';
import {
  PROJECT_BINDINGS_FILE,
  PROJECT_BINDINGS_LOCK_FILE,
  QUOTA_POLICY_FILE,
  QUOTA_POLICY_LOCK_FILE,
  QUOTA_POLICY_QUARANTINE_PREFIX,
  deriveReserveProviderDisplay,
  projectBindingKey,
  type QuotaPolicyWriteInput,
} from './oabc-store';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function newStore(): Promise<{ dir: string; store: Store }> {
  const dir = await createSuiteTempDir('orca-oabc-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  return { dir, store };
}

function policy(overrides: Partial<QuotaPolicyV1> = {}): QuotaPolicyV1 {
  const base = JSON.parse(JSON.stringify(DEFAULT_QUOTA_POLICY)) as QuotaPolicyV1;
  return { ...base, ...overrides };
}

function writeInput(overrides: Partial<QuotaPolicyWriteInput> & { policy?: unknown } = {}): QuotaPolicyWriteInput {
  return {
    ownerPc: true,
    operation: 'edit',
    expectedRevision: 0,
    policy: policy(),
    ...overrides,
  } as QuotaPolicyWriteInput;
}

function verifiedUnit(overrides: Partial<QuotaUnitInput> = {}): QuotaUnitInput {
  const reset = Date.now() + 60 * 60 * 1000;
  return {
    provider: 'claude',
    account: { state: 'available', activeAccountId: 'acct-1', ownerAccountId: 'acct-1' },
    freshness: 'fresh',
    windows: {
      fiveHour: { usedPercent: 10, resetsAt: reset },
      weekly: { usedPercent: 20, resetsAt: reset },
      monthly: { usedPercent: 30, resetsAt: reset },
    },
    ...overrides,
  };
}

function quotaFileBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...policy(),
    schemaVersion: 1,
    revision: 1,
    updatedAt: '2026-12-06T12:00:00.000Z',
    ...overrides,
  };
}

async function writeBindingsFile(dir: string, body: unknown): Promise<void> {
  await writeFile(path.join(dir, PROJECT_BINDINGS_FILE), JSON.stringify(body, null, 2), 'utf8');
}

/** CAS-aware upsert loop: re-read the revision and retry only on a conflict. */
async function upsertBindingWithRetry(
  store: Store,
  raw: Record<string, unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const snapshot = await store.readProjectBindings();
    const result = await store.upsertProjectBinding(raw, { expectedRevision: snapshot.revision });
    if (result.ok) return;
    if (result.code !== 'REVISION_CONFLICT') throw new Error(`unexpected ${result.code}: ${result.message}`);
  }
  throw new Error('too many revision conflicts');
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  return child.pid ?? 999999;
}

interface ChildResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runBindingChild(env: Record<string, string>): Promise<ChildResult> {
  const script = [
    'const { Store } = require(process.env.ORCA_STORE_MODULE);',
    '(async () => {',
    '  const store = new Store(process.env.ORCA_TEST_DIR);',
    '  const result = await store.upsertProjectBinding(',
    "    { machineId: 'machine-x', projectId: process.env.ORCA_TEST_PROJECT, profileId: null },",
    '    { expectedRevision: Number(process.env.ORCA_TEST_REVISION) },',
    '  );',
    '  process.stdout.write(JSON.stringify(result));',
    '})().catch((error) => { console.error(error); process.exit(1); });',
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function runQuotaChild(env: Record<string, string>): Promise<ChildResult> {
  const script = [
    'const { Store } = require(process.env.ORCA_STORE_MODULE);',
    '(async () => {',
    '  const store = new Store(process.env.ORCA_TEST_DIR);',
    '  const result = await store.writeQuotaPolicy({',
    "    ownerPc: true, operation: 'edit',",
    '    expectedRevision: Number(process.env.ORCA_TEST_REVISION),',
    '    policy: JSON.parse(process.env.ORCA_TEST_POLICY),',
    '  });',
    '  process.stdout.write(JSON.stringify(result));',
    '})().catch((error) => { console.error(error); process.exit(1); });',
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function startHeldDataLock(dir: string, lockName: string): Promise<import('node:child_process').ChildProcess> {
  const script = [
    'const { Store } = require(process.env.ORCA_STORE_MODULE);',
    'const store = new Store(process.env.ORCA_TEST_DIR);',
    '(async () => {',
    '  await store.withDataLock(process.env.ORCA_TEST_LOCK, async () => {',
    '    process.stdout.write("ready\\n");',
    '    await new Promise(() => {});',
    '  });',
    '})().catch((error) => { console.error(error); process.exit(1); });',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    env: {
      ...process.env,
      ORCA_STORE_MODULE: path.resolve('dist/store.js'),
      ORCA_TEST_DIR: dir,
      ORCA_TEST_LOCK: lockName,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes('ready\n')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`lock owner exited before ready (${code})`)));
  });
  return child;
}

test('project-bindings and quota-policy locks publish versioned records and recover after a killed writer', async () => {
  for (const lockName of [PROJECT_BINDINGS_LOCK_FILE, QUOTA_POLICY_LOCK_FILE]) {
    const { dir, store } = await newStore();
    const child = await startHeldDataLock(dir, lockName);
    try {
      const record = JSON.parse(await readFile(path.join(dir, lockName), 'utf8')) as Record<string, unknown>;
      assert.equal(record.lockVersion, 1, `${lockName} carries the current version marker`);
      assert.equal(record.lockName, lockName, `${lockName} is named in its ownership record`);
      assert.equal(typeof record.pid, 'number', `${lockName} keeps PID compatibility with older builds`);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
    }
    if (lockName === PROJECT_BINDINGS_LOCK_FILE) {
      const result = await store.upsertProjectBinding({ machineId: 'machine-kill', projectId: 'project-kill', profileId: null }, { expectedRevision: 0 });
      assert.equal(result.ok, true, 'project-bindings writer recovers the killed pipe owner');
    } else {
      const result = await store.writeQuotaPolicy(writeInput());
      assert.equal(result.ok, true, 'quota-policy writer recovers the killed pipe owner');
    }
    await assert.rejects(fsp.access(path.join(dir, lockName)));
  }
});

test('new builds honor old-build legacy locks; legacy reclaim records its time budget and process query result', async (t) => {
  for (const lockName of [PROJECT_BINDINGS_LOCK_FILE, QUOTA_POLICY_LOCK_FILE]) {
    const { dir, store } = await newStore();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    try {
      await writeFile(path.join(dir, lockName), JSON.stringify({ pid: child.pid, token: 'synthetic-legacy', createdAt: Date.now() }));
      // L5: the budget must be large enough that a slow lock setup cannot expire
      // the deadline before the single process query happens; the old 150 ms
      // value made a refusal under load indistinguishable from a real fault.
      const budgetMs = 1_500;
      const shortWaitStore = new Store(dir, { lockGuardTimeoutMs: budgetMs });
      const queries: Array<{ pid: number; timeoutMs: number; result: number | null }> = [];
      observeLegacyProcessStartTimeQueryForTest(shortWaitStore, (query) => queries.push(query));
      const startedAt = Date.now();
      if (lockName === PROJECT_BINDINGS_LOCK_FILE) {
        const result = await shortWaitStore.upsertProjectBinding({ machineId: 'machine-legacy', projectId: 'project-legacy', profileId: null }, { expectedRevision: 0 });
        assert.equal(result.ok, false, 'project-bindings must not seize a live legacy record');
      } else {
        const result = await shortWaitStore.writeQuotaPolicy(writeInput());
        assert.equal(result.ok, false, 'quota-policy must not seize a live legacy record');
      }
      const elapsedMs = Date.now() - startedAt;
      t.diagnostic(JSON.stringify({ lockName, budgetMs, elapsedMs, query: queries[0] ?? null }));
      assert.ok(elapsedMs <= budgetMs + 1_000, `${lockName} bounded legacy reclaim attempt; budget=${budgetMs} ms, elapsed=${elapsedMs} ms, query=${JSON.stringify(queries[0] ?? null)}`);
      if (process.platform === 'win32') {
        assert.equal(queries.length, 1, `${lockName} performs one bounded legacy process query (budget=${budgetMs} ms, elapsed=${elapsedMs} ms)`);
        assert.ok(queries[0].timeoutMs <= budgetMs, `${lockName} query budget is capped at ${budgetMs} ms`);
        // L5: the query must actually have time to run, so a refusal proves the
        // time comparison instead of an already-expired deadline. 500 ms is the
        // floor below which this machine records an unavailable result; the
        // recorded value in the diagnostic distinguishes that from a real fault.
        assert.ok(queries[0].timeoutMs >= 500,
          `${lockName} gave the process query a real budget (${queries[0].timeoutMs} ms of ${budgetMs} ms, elapsed=${elapsedMs} ms)`);
        assert.ok(queries[0].result === null || queries[0].result <= JSON.parse(await readFile(path.join(dir, lockName), 'utf8')).createdAt,
          `${lockName} query result proves the current owner predates the legacy record or records an unavailable result`);
      }
      assert.equal(JSON.parse(await readFile(path.join(dir, lockName), 'utf8')).pid, child.pid, `${lockName} legacy record remains intact`);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
    }
    if (lockName === PROJECT_BINDINGS_LOCK_FILE) {
      assert.equal((await store.upsertProjectBinding({ machineId: 'machine-legacy', projectId: 'project-legacy', profileId: null }, { expectedRevision: 0 })).ok, true);
    } else {
      assert.equal((await store.writeQuotaPolicy(writeInput())).ok, true);
    }
  }
});

test('project-bindings and quota-policy safely reclaim PID-reused legacy records with deterministic process-query evidence', { skip: process.platform !== 'win32' }, async () => {
  for (const lockName of [PROJECT_BINDINGS_LOCK_FILE, QUOTA_POLICY_LOCK_FILE]) {
    const { dir } = await newStore();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    const recordTime = Date.now() - 60_000;
    const lockPath = path.join(dir, lockName);
    await writeFile(lockPath, JSON.stringify({ pid: child.pid, token: 'synthetic-recycled-pid', createdAt: recordTime }));
    const old = new Date(recordTime);
    await fsp.utimes(lockPath, old, old);
    const store = new Store(dir, { lockGuardTimeoutMs: 500 });
    let queryCount = 0;
    setLegacyProcessStartTimeQueryForTest(store, async (pid, timeoutMs) => {
      queryCount += 1;
      assert.equal(pid, child.pid);
      assert.ok(timeoutMs > 0 && timeoutMs <= 500);
      return Date.now(); // synthetic reused PID: the current process began after the old lock
    });
    try {
      const result = lockName === PROJECT_BINDINGS_LOCK_FILE
        ? await store.upsertProjectBinding({ machineId: 'machine-reused', projectId: 'project-reused', profileId: null }, { expectedRevision: 0 })
        : await store.writeQuotaPolicy(writeInput());
      assert.equal(result.ok, true, `${lockName} reclaims only after the process-start proof`);
      assert.equal(queryCount, 1, `${lockName} queries the old PID once`);
      await assert.rejects(fsp.access(lockPath), `${lockName} legacy record was replaced and released`);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => child.once('close', () => resolve()));
    }
  }
});

test('project-bindings and quota-policy report the damaged lock name and safe recovery separately from contention', async () => {
  for (const lockName of [PROJECT_BINDINGS_LOCK_FILE, QUOTA_POLICY_LOCK_FILE]) {
    const { dir } = await newStore();
    const store = new Store(dir, { lockGuardTimeoutMs: 100 });
    const lockPath = path.join(dir, lockName);
    await writeFile(lockPath, '{broken');
    const result = lockName === PROJECT_BINDINGS_LOCK_FILE
      ? await store.upsertProjectBinding({ machineId: 'machine-damaged', projectId: 'project-damaged', profileId: null }, { expectedRevision: 0 })
      : await store.writeQuotaPolicy(writeInput());
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, lockName === PROJECT_BINDINGS_LOCK_FILE
        ? 'PROJECT_BINDINGS_LOCK_UNAVAILABLE'
        : 'QUOTA_POLICY_LOCK_UNAVAILABLE',
      'U1: the lock problem has its own code, not the generic WRITE_FAILED');
    }
    assert.match(result.message, new RegExp(lockName.replaceAll('.', '\\.')));
    assert.match(result.message, /ระเบียนเสียหาย|เสียหาย/);
    assert.match(result.message, /ปิด Orca Console และ backend ทุกตัวก่อน แล้วลบเฉพาะไฟล์/);
    assert.equal(await readFile(lockPath, 'utf8'), '{broken', 'damaged record is preserved for recovery');
  }
});

test('project-bindings and quota-policy name the safe recovery when an intact record cannot be proven', async () => {
  for (const lockName of [PROJECT_BINDINGS_LOCK_FILE, QUOTA_POLICY_LOCK_FILE]) {
    const { dir } = await newStore();
    const store = new Store(dir, { lockGuardTimeoutMs: 250 });
    const lockPath = path.join(dir, lockName);
    // L4: the record is intact, its PID is alive, and the process-start proof
    // returns nothing, so ownership cannot be proved. The timeout text must give
    // the recovery for this case too, not only for a damaged record.
    const record = JSON.stringify({ pid: process.pid, token: 'synthetic-intact', createdAt: Date.now() });
    await writeFile(lockPath, record, 'utf8');
    setLegacyProcessStartTimeQueryForTest(store, async () => null);
    const result = lockName === PROJECT_BINDINGS_LOCK_FILE
      ? await store.upsertProjectBinding({ machineId: 'machine-unproven', projectId: 'project-unproven', profileId: null }, { expectedRevision: 0 })
      : await store.writeQuotaPolicy(writeInput());
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, lockName === PROJECT_BINDINGS_LOCK_FILE
        ? 'PROJECT_BINDINGS_LOCK_UNAVAILABLE'
        : 'QUOTA_POLICY_LOCK_UNAVAILABLE');
    }
    assert.match(result.message, new RegExp(lockName.replaceAll('.', '\\.')));
    assert.match(result.message, /พิสูจน์เจ้าของไม่ได้/, 'L4: the intact-but-unprovable case is covered');
    assert.match(result.message, /ปิด Orca Console และ backend ทุกตัวก่อนลบเฉพาะไฟล์/,
      'L4: the same named-lock recovery is offered');
    assert.equal(await readFile(lockPath, 'utf8'), record, 'an unprovable record is never removed');
  }
});

test('stored quota policy validates the full envelope and never repairs corrupt data', async () => {
  const variants: Array<{ name: string; mutate: (body: Record<string, unknown>) => void; reason: RegExp }> = [
    { name: 'missing revision', mutate: (body) => { delete body.revision; }, reason: /bad-revision/ },
    { name: 'unsafe revision', mutate: (body) => { body.revision = Number.MAX_SAFE_INTEGER + 1000; }, reason: /bad-revision/ },
    { name: 'missing updatedAt', mutate: (body) => { delete body.updatedAt; }, reason: /bad-updated-at/ },
    { name: 'bad updatedAt', mutate: (body) => { body.updatedAt = 'not-a-date'; }, reason: /bad-updated-at/ },
    { name: 'unknown root key', mutate: (body) => { body.derivedProviders = ['claude']; }, reason: /unknown-field/ },
    { name: 'bad schemaVersion', mutate: (body) => { body.schemaVersion = 2; }, reason: /bad-schema-version/ },
    {
      name: 'missing safety switch',
      mutate: (body) => { delete (body.unknown as Record<string, unknown>).allowCoordinatorForWorkers; },
      reason: /invalid-policy:missing-field/,
    },
    {
      name: 'unknown nested key',
      mutate: (body) => { (body.unknown as Record<string, unknown>).injected = true; },
      reason: /invalid-policy:unknown-field/,
    },
  ];

  for (const variant of variants) {
    const { dir, store } = await newStore();
    const body = quotaFileBody();
    variant.mutate(body);
    const original = JSON.stringify(body, null, 2);
    await writeFile(path.join(dir, QUOTA_POLICY_FILE), original, 'utf8');

    const snapshot = await store.readQuotaPolicy();
    assert.equal(snapshot.corrupt, true, variant.name);
    assert.equal(snapshot.policy, null, variant.name);
    assert.match(snapshot.error ?? '', variant.reason, variant.name);

    const edit = await store.writeQuotaPolicy(writeInput());
    assert.equal(edit.ok, false, variant.name);
    if (!edit.ok) assert.equal(edit.code, 'CORRUPT_STORE', variant.name);
    assert.equal(await readFile(path.join(dir, QUOTA_POLICY_FILE), 'utf8'), original, variant.name);
  }
});

test('corrupt quota replacement preserves the original bytes in a quarantine file', async () => {
  const { dir, store } = await newStore();
  const original = JSON.stringify({ schemaVersion: 1, revision: 1, defaults: {} }, null, 2);
  await writeFile(path.join(dir, QUOTA_POLICY_FILE), original, 'utf8');

  const revert = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'revert',
    expectedRevision: 0,
    overwriteCorrupt: true,
  });
  assert.equal(revert.ok, true);

  const quarantined = (await readdir(dir)).filter((name) => name.startsWith(QUOTA_POLICY_QUARANTINE_PREFIX));
  assert.equal(quarantined.length, 1);
  const preserved = await readFile(path.join(dir, quarantined[0]), 'utf8');
  assert.equal(preserved, original);
  assert.equal((await store.readQuotaPolicy()).corrupt, false);
});

test('corrupt quota quarantine preserves invalid UTF-8 bytes byte-for-byte', async () => {
  const { dir, store } = await newStore();
  // A corrupt file with invalid UTF-8 sequences: a utf8 decode/encode round-trip
  // would replace them with U+FFFD and silently alter the quarantined evidence.
  const original = Buffer.from([
    0x7b, 0x22, 0x72, 0x65, 0x76, 0x69, 0x73, 0x69, 0x6f, 0x6e, 0x22, 0x3a, 0x20, // {"revision":
    0xff, 0xfe, 0xc3, 0x28, 0x80, // invalid / malformed UTF-8
    0x7d, 0x0a, // }\n
  ]);
  await writeFile(path.join(dir, QUOTA_POLICY_FILE), original);

  const read = await store.readQuotaPolicy();
  assert.equal(read.corrupt, true);

  const revert = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'revert',
    expectedRevision: 0,
    overwriteCorrupt: true,
  });
  assert.equal(revert.ok, true);

  const quarantined = (await readdir(dir)).filter((name) => name.startsWith(QUOTA_POLICY_QUARANTINE_PREFIX));
  assert.equal(quarantined.length, 1);
  const preserved = await readFile(path.join(dir, quarantined[0]));
  assert.deepEqual(preserved, original);
  assert.equal(preserved.equals(original), true);
  assert.equal((await store.readQuotaPolicy()).corrupt, false);
});

test('corrupt quota replacement fails closed when the original bytes cannot be preserved', async () => {
  const { dir, store } = await newStore();
  // Make the policy path unreadable (a directory): there are no bytes to preserve.
  await fsp.mkdir(path.join(dir, QUOTA_POLICY_FILE));
  const read = await store.readQuotaPolicy();
  assert.equal(read.corrupt, true);
  assert.equal(read.error, 'unreadable');

  const revert = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'revert',
    expectedRevision: 0,
    overwriteCorrupt: true,
  });
  assert.equal(revert.ok, false);
  if (!revert.ok) assert.equal(revert.code, 'WRITE_FAILED');
  assert.equal((await store.readQuotaPolicy()).corrupt, true);
});

test('quota policy rejects unsafe revisions and revision increments that overflow', async () => {
  const { dir, store } = await newStore();

  const unsafeExpected = await store.writeQuotaPolicy(writeInput({ expectedRevision: Number.MAX_SAFE_INTEGER + 1000 }));
  assert.equal(unsafeExpected.ok, false);
  if (!unsafeExpected.ok) assert.equal(unsafeExpected.code, 'INVALID_INPUT');

  await writeFile(
    path.join(dir, QUOTA_POLICY_FILE),
    JSON.stringify(quotaFileBody({ revision: Number.MAX_SAFE_INTEGER }), null, 2),
    'utf8',
  );
  const read = await store.readQuotaPolicy();
  assert.equal(read.corrupt, false);
  assert.equal(read.revision, Number.MAX_SAFE_INTEGER);

  const overflow = await store.writeQuotaPolicy(writeInput({
    expectedRevision: Number.MAX_SAFE_INTEGER,
    policy: policy({ highFiveHour: 55 }),
  }));
  assert.equal(overflow.ok, false);
  if (!overflow.ok) assert.equal(overflow.code, 'REVISION_OVERFLOW');
  assert.equal(JSON.parse(await readFile(path.join(dir, QUOTA_POLICY_FILE), 'utf8')).revision, Number.MAX_SAFE_INTEGER);
});

test('project bindings reject unknown envelope keys and reject invalid or colliding IDs', async () => {
  const { dir, store } = await newStore();
  await writeBindingsFile(dir, {
    schemaVersion: 1,
    revision: 1,
    bindings: [],
    injected: true,
  });
  const unknownEnvelope = await store.readProjectBindings();
  assert.equal(unknownEnvelope.corrupt, true);
  assert.match(unknownEnvelope.error ?? '', /unknown-field/);

  const nulId = await store.upsertProjectBinding(
    { machineId: 'machine\u0000a', projectId: 'p', profileId: null },
    { expectedRevision: 0 },
  );
  assert.equal(nulId.ok, false);
  if (!nulId.ok) assert.equal(nulId.code, 'INVALID_BINDING');

  const controlProfile = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p', profileId: 'x\u0000y' },
    { expectedRevision: 0 },
  );
  assert.equal(controlProfile.ok, false);

  // These two pairs collided under the previous NUL-delimited key.
  const first = { machineId: 'a\u0000b', projectId: 'c' };
  const second = { machineId: 'a', projectId: 'b\u0000c' };
  assert.notEqual(projectBindingKey(first), projectBindingKey(second));

  await writeBindingsFile(dir, {
    schemaVersion: 1,
    revision: 1,
    bindings: [{ machineId: first.machineId, projectId: first.projectId, profileId: null }],
  });
  const nulInFile = await store.readProjectBindings();
  assert.equal(nulInFile.corrupt, true);
});

test('project bindings reject unsafe revisions and revision increments that overflow', async () => {
  const { dir, store } = await newStore();
  await writeBindingsFile(dir, {
    schemaVersion: 1,
    revision: Number.MAX_SAFE_INTEGER,
    bindings: [],
  });
  const read = await store.readProjectBindings();
  assert.equal(read.corrupt, false);
  assert.equal(read.revision, Number.MAX_SAFE_INTEGER);

  const overflow = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p', profileId: null },
    { expectedRevision: Number.MAX_SAFE_INTEGER },
  );
  assert.equal(overflow.ok, false);
  if (!overflow.ok) assert.equal(overflow.code, 'REVISION_OVERFLOW');

  const unsafeExpected = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p', profileId: null },
    { expectedRevision: Number.MAX_SAFE_INTEGER + 1000 },
  );
  assert.equal(unsafeExpected.ok, false);
  if (!unsafeExpected.ok) assert.equal(unsafeExpected.code, 'INVALID_INPUT');

  await writeBindingsFile(dir, {
    schemaVersion: 1,
    revision: Number.MAX_SAFE_INTEGER + 1000,
    bindings: [],
  });
  assert.equal((await store.readProjectBindings()).corrupt, true);
});

test('project binding mutations require expectedRevision and never overwrite a newer binding', async () => {
  const { dir, store } = await newStore();

  // A caller reads revision 0, then another writer adds a binding.
  const staleRead = await store.readProjectBindings();
  assert.equal(staleRead.revision, 0);
  const newer = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p-new', profileId: null },
    { expectedRevision: staleRead.revision },
  );
  assert.equal(newer.ok, true);
  if (!newer.ok) return;
  assert.equal(newer.snapshot.revision, 1);

  // Every mutation from the stale read conflicts and must not write.
  const staleUpsert = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p2', profileId: null },
    { expectedRevision: staleRead.revision },
  );
  assert.equal(staleUpsert.ok, false);
  if (!staleUpsert.ok) {
    assert.equal(staleUpsert.code, 'REVISION_CONFLICT');
    assert.equal(staleUpsert.currentRevision, 1);
  }

  // Full replacement would drop the newer binding if it were allowed.
  const staleReplace = await store.writeProjectBindings(
    [{ machineId: 'm', projectId: 'p1', profileId: null }],
    { expectedRevision: staleRead.revision },
  );
  assert.equal(staleReplace.ok, false);
  if (!staleReplace.ok) {
    assert.equal(staleReplace.code, 'REVISION_CONFLICT');
    assert.equal(staleReplace.currentRevision, 1);
  }

  // Removing a binding that only exists in the newer revision also conflicts.
  const staleRemoveNewer = await store.removeProjectBinding('m', 'p-new', { expectedRevision: staleRead.revision });
  assert.equal(staleRemoveNewer.ok, false);
  if (!staleRemoveNewer.ok) assert.equal(staleRemoveNewer.code, 'REVISION_CONFLICT');

  const staleRemoveOlder = await store.removeProjectBinding('m', 'p-new', { expectedRevision: 0 });
  assert.equal(staleRemoveOlder.ok, false);
  if (!staleRemoveOlder.ok) assert.equal(staleRemoveOlder.code, 'REVISION_CONFLICT');

  const afterStale = await store.readProjectBindings();
  assert.equal(afterStale.revision, 1);
  assert.deepEqual(afterStale.bindings.map((entry) => entry.projectId), ['p-new']);
  await assert.rejects(fsp.access(path.join(dir, PROJECT_BINDINGS_LOCK_FILE)));

  const freshRemove = await store.removeProjectBinding('m', 'p-new', { expectedRevision: 1 });
  assert.equal(freshRemove.ok, true);
  if (freshRemove.ok) assert.equal(freshRemove.removed, true);
  assert.equal((await store.readProjectBindings()).revision, 2);
});

test('binding mutations reject missing, non-numeric and unsafe expected revisions before writing', async () => {
  const { dir, store } = await newStore();
  const binding = { machineId: 'm', projectId: 'p', profileId: null };

  const missing = await store.upsertProjectBinding(binding, {} as { expectedRevision: number });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'INVALID_INPUT');

  for (const expectedRevision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1000, Number.NaN]) {
    const invalid = await store.upsertProjectBinding(binding, { expectedRevision });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.code, 'INVALID_INPUT');
  }

  const replaceMissing = await store.writeProjectBindings([binding], undefined as unknown as { expectedRevision: number });
  assert.equal(replaceMissing.ok, false);
  if (!replaceMissing.ok) assert.equal(replaceMissing.code, 'INVALID_INPUT');

  const removeMissing = await store.removeProjectBinding('m', 'p', undefined as unknown as { expectedRevision: number });
  assert.equal(removeMissing.ok, false);
  if (!removeMissing.ok) assert.equal(removeMissing.code, 'INVALID_INPUT');

  // No mutation was allowed to create the store.
  await assert.rejects(fsp.access(path.join(dir, PROJECT_BINDINGS_FILE)));
  const snapshot = await store.readProjectBindings();
  assert.equal(snapshot.exists, false);
  assert.equal(snapshot.revision, 0);
});

test('independent child processes racing the same revision produce one winner', async () => {
  const { dir, store } = await newStore();
  const baseEnv = {
    ORCA_STORE_MODULE: path.join(__dirname, 'store.js'),
    ORCA_TEST_DIR: dir,
    ORCA_TEST_REVISION: '0',
  };
  const [first, second] = await Promise.all([
    runBindingChild({ ...baseEnv, ORCA_TEST_PROJECT: 'p1' }),
    runBindingChild({ ...baseEnv, ORCA_TEST_PROJECT: 'p2' }),
  ]);

  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const results = [JSON.parse(first.stdout), JSON.parse(second.stdout)] as Array<
    { ok: true; snapshot: { revision: number } } | { ok: false; code: string; currentRevision?: number }
  >;
  assert.equal(results.filter((entry) => entry.ok).length, 1);
  const conflict = results.find((entry) => !entry.ok);
  assert.ok(conflict && !conflict.ok);
  if (conflict && !conflict.ok) {
    assert.equal(conflict.code, 'REVISION_CONFLICT');
    assert.equal(conflict.currentRevision, 1);
  }

  const snapshot = await store.readProjectBindings();
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.bindings.length, 1);
});

test('independent child processes racing the same quota revision produce one complete winner', async () => {
  const { dir, store } = await newStore();
  const baseEnv = {
    ORCA_STORE_MODULE: path.join(__dirname, 'store.js'),
    ORCA_TEST_DIR: dir,
    ORCA_TEST_REVISION: '0',
  };
  const [first, second] = await Promise.all([
    runQuotaChild({ ...baseEnv, ORCA_TEST_POLICY: JSON.stringify(policy({ highFiveHour: 51 })) }),
    runQuotaChild({ ...baseEnv, ORCA_TEST_POLICY: JSON.stringify(policy({ highFiveHour: 52 })) }),
  ]);

  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const results = [JSON.parse(first.stdout), JSON.parse(second.stdout)] as Array<
    | { ok: true; revision: number; policy: { highFiveHour: number } }
    | { ok: false; code: string; currentRevision?: number }
  >;
  assert.equal(results.filter((entry) => entry.ok).length, 1);
  const conflict = results.find((entry) => !entry.ok);
  assert.ok(conflict && !conflict.ok);
  if (conflict && !conflict.ok) {
    assert.equal(conflict.code, 'REVISION_CONFLICT');
    assert.equal(conflict.currentRevision, 1);
  }
  const winner = results.find((entry) => entry.ok);
  assert.ok(winner && winner.ok);
  if (!winner || !winner.ok) return;

  // Exactly one complete, valid stored policy survives; no partial or lost update.
  const snapshot = await store.readQuotaPolicy();
  assert.equal(snapshot.corrupt, false);
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.policy?.highFiveHour, winner.policy.highFiveHour);
  const persisted = JSON.parse(await readFile(path.join(dir, QUOTA_POLICY_FILE), 'utf8'));
  assert.equal(persisted.revision, 1);
  assert.equal(persisted.highFiveHour, winner.policy.highFiveHour);
  assert.equal(persisted.schemaVersion, 1);
  assert.equal(typeof persisted.updatedAt, 'string');
});

test('new stores recover stale locks left by a dead process', async () => {
  const { dir, store } = await newStore();
  const pid = await deadPid();
  const stale = JSON.stringify({ pid, token: 'stale', createdAt: Date.now() - 60_000 });

  await writeFile(path.join(dir, PROJECT_BINDINGS_LOCK_FILE), stale, 'utf8');
  const binding = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p', profileId: null },
    { expectedRevision: 0 },
  );
  assert.equal(binding.ok, true);

  await writeFile(path.join(dir, QUOTA_POLICY_LOCK_FILE), stale, 'utf8');
  const quota = await store.writeQuotaPolicy(writeInput());
  assert.equal(quota.ok, true);
});

test('quota policy reader returns documented defaults without creating files', async () => {
  const { dir, store } = await newStore();
  const snapshot = await store.readQuotaPolicy();
  assert.equal(snapshot.exists, false);
  assert.equal(snapshot.revision, 0);
  assert.equal(snapshot.corrupt, false);
  assert.deepEqual(snapshot.policy, DEFAULT_QUOTA_POLICY);
  assert.equal(snapshot.policy?.reserveFor.mode, 'main');
  assert.equal(snapshot.policy?.unknown.allowActive, true);
  assert.equal(snapshot.policy?.unknown.allowMismatch, true);
  assert.equal(snapshot.policy?.unknown.allowCoordinatorForWorkers, false);
  await assert.rejects(fsp.access(path.join(dir, QUOTA_POLICY_FILE)));
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.policy), true);
});

test('default write creates schema 1 at revision 1 and the reader round-trips it', async () => {
  const { dir, store } = await newStore();
  const result = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'default',
    expectedRevision: 0,
    sources: { mainCoordinatorProvider: 'claude', departmentHeadProviders: ['codex'] },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.revision, 1);
  assert.deepEqual(result.policy, DEFAULT_QUOTA_POLICY);
  assert.deepEqual(result.derived.reserveProviders, ['claude']);
  assert.equal(result.derived.dispatchBlocked, false);

  const raw = JSON.parse(await readFile(path.join(dir, QUOTA_POLICY_FILE), 'utf8'));
  assert.equal(raw.schemaVersion, 1);
  assert.equal(raw.revision, 1);
  assert.equal(raw.reserveFor.mode, 'main');

  const snapshot = await store.readQuotaPolicy();
  assert.equal(snapshot.exists, true);
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.corrupt, false);
  assert.deepEqual(snapshot.policy, DEFAULT_QUOTA_POLICY);
});

test('stale revisions are deterministic conflicts and never overwrite newer values', async () => {
  const { store } = await newStore();
  const first = await store.writeQuotaPolicy(writeInput());
  assert.equal(first.ok, true);

  const nextPolicy = policy({ highFiveHour: 55 });
  const stale = await store.writeQuotaPolicy(writeInput({
    expectedRevision: 0,
    policy: nextPolicy,
  }));
  assert.equal(stale.ok, false);
  if (stale.ok) return;
  assert.equal(stale.code, 'REVISION_CONFLICT');
  assert.equal(stale.currentRevision, 1);

  const snapshot = await store.readQuotaPolicy();
  assert.equal(snapshot.policy?.highFiveHour, 50);

  const fresh = await store.writeQuotaPolicy(writeInput({
    expectedRevision: 1,
    policy: nextPolicy,
  }));
  assert.equal(fresh.ok, true);
  if (!fresh.ok) return;
  assert.equal(fresh.revision, 2);
  assert.equal((await store.readQuotaPolicy()).policy?.highFiveHour, 55);
});

test('concurrent writers with the same expected revision yield exactly one success', async () => {
  const { store } = await newStore();
  const results = await Promise.all([
    store.writeQuotaPolicy(writeInput({ policy: policy({ highFiveHour: 51 }) })),
    store.writeQuotaPolicy(writeInput({ policy: policy({ highFiveHour: 52 }) })),
  ]);
  assert.equal(results.filter((entry) => entry.ok).length, 1);
  const conflict = results.find((entry) => !entry.ok);
  assert.ok(conflict && !conflict.ok);
  if (conflict && !conflict.ok) assert.equal(conflict.code, 'REVISION_CONFLICT');
  assert.equal((await store.readQuotaPolicy()).revision, 1);
});

test('writer rejects non-owner calls, bad operations and invalid revisions', async () => {
  const { store } = await newStore();
  const nonOwner = await store.writeQuotaPolicy({ ...writeInput(), ownerPc: false } as unknown as QuotaPolicyWriteInput);
  assert.equal(nonOwner.ok, false);
  if (!nonOwner.ok) assert.equal(nonOwner.code, 'NOT_OWNER_PC');

  const badOperation = await store.writeQuotaPolicy({ ...writeInput(), operation: 'remote' } as unknown as QuotaPolicyWriteInput);
  assert.equal(badOperation.ok, false);
  if (!badOperation.ok) assert.equal(badOperation.code, 'INVALID_INPUT');

  const badRevision = await store.writeQuotaPolicy(writeInput({ expectedRevision: -1 }));
  assert.equal(badRevision.ok, false);
  if (!badRevision.ok) assert.equal(badRevision.code, 'INVALID_INPUT');
});

test('writer rejects reserve thresholds at or above the matching stop threshold with a field name', async () => {
  const { store } = await newStore();
  const contradictory = policy();
  contradictory.defaults.reserve.fiveHour = 96;
  const rejected = await store.writeQuotaPolicy(writeInput({ policy: contradictory }));
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.code, 'INVALID_POLICY');
    assert.equal(rejected.reason, 'invalid-field:policy.defaults.reserve.fiveHour');
  }
  const weekly = policy();
  weekly.defaults.reserve.weekly = 95;
  const weeklyRejected = await store.writeQuotaPolicy(writeInput({ policy: weekly }));
  assert.equal(weeklyRejected.ok, false);
  if (!weeklyRejected.ok) {
    assert.equal(weeklyRejected.reason, 'invalid-field:policy.defaults.reserve.weekly');
  }
  assert.equal((await store.readQuotaPolicy()).revision, 0, 'nothing was written');
});

test('writer enforces its field allowlist and rejects caller-supplied derived data', async () => {
  const { store } = await newStore();
  const derived = { ...policy(), reserveProviders: ['claude'] };
  const derivedResult = await store.writeQuotaPolicy(writeInput({ policy: derived }));
  assert.equal(derivedResult.ok, false);
  if (!derivedResult.ok) {
    assert.equal(derivedResult.code, 'INVALID_INPUT');
    assert.match(derivedResult.reason ?? '', /reserveProviders/);
  }

  const nested = policy();
  (nested.unknown as unknown as Record<string, unknown>).derivedProviders = ['claude'];
  const nestedResult = await store.writeQuotaPolicy(writeInput({ policy: nested }));
  assert.equal(nestedResult.ok, false);
  if (!nestedResult.ok) assert.equal(nestedResult.code, 'INVALID_INPUT');
});

test('writer rejects partial safety selections instead of defaulting them', async () => {
  const { store } = await newStore();
  const missingSwitch = policy();
  delete (missingSwitch.unknown as unknown as Record<string, unknown>).allowCoordinatorForWorkers;
  const result = await store.writeQuotaPolicy(writeInput({ policy: missingSwitch }));
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'INVALID_POLICY');
    assert.match(result.reason ?? '', /allowCoordinatorForWorkers/);
  }

  const missingStop = policy();
  delete (missingStop.defaults.stop as unknown as Record<string, unknown>).monthly;
  const stopResult = await store.writeQuotaPolicy(writeInput({ policy: missingStop }));
  assert.equal(stopResult.ok, false);
  if (!stopResult.ok) assert.equal(stopResult.code, 'INVALID_POLICY');
  assert.equal((await store.readQuotaPolicy()).exists, false);
});

test('writer rejects invalid thresholds and duplicate custom reserve bots', async () => {
  const { store } = await newStore();
  const badThreshold = policy();
  badThreshold.defaults.reserve.fiveHour = 101;
  const thresholdResult = await store.writeQuotaPolicy(writeInput({ policy: badThreshold }));
  assert.equal(thresholdResult.ok, false);
  if (!thresholdResult.ok) assert.equal(thresholdResult.code, 'INVALID_POLICY');

  const duplicateBots = policy({
    reserveFor: { mode: 'custom', bots: ['bot-a', 'bot-a'] },
  });
  const botsResult = await store.writeQuotaPolicy(writeInput({ policy: duplicateBots }));
  assert.equal(botsResult.ok, false);
  if (!botsResult.ok) assert.equal(botsResult.code, 'INVALID_POLICY');
  assert.equal((await store.readQuotaPolicy()).exists, false);
});

test('revert writes defaults at a new revision', async () => {
  const { store } = await newStore();
  const first = await store.writeQuotaPolicy(writeInput({ policy: policy({ highFiveHour: 60 }) }));
  assert.equal(first.ok, true);
  const reverted = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'revert',
    expectedRevision: 1,
  });
  assert.equal(reverted.ok, true);
  if (!reverted.ok) return;
  assert.equal(reverted.revision, 2);
  assert.deepEqual(reverted.policy, DEFAULT_QUOTA_POLICY);
});

test('corrupt policy is reported, refused by edit, and only owner revert may replace it', async () => {
  const { dir, store } = await newStore();
  await writeFile(path.join(dir, QUOTA_POLICY_FILE), '{ not json', 'utf8');
  const snapshot = await store.readQuotaPolicy();
  assert.equal(snapshot.corrupt, true);
  assert.equal(snapshot.policy, null);
  assert.equal(snapshot.error, 'invalid-json');

  const edit = await store.writeQuotaPolicy(writeInput());
  assert.equal(edit.ok, false);
  if (!edit.ok) assert.equal(edit.code, 'CORRUPT_STORE');

  const revert = await store.writeQuotaPolicy({
    ownerPc: true,
    operation: 'revert',
    expectedRevision: 0,
    overwriteCorrupt: true,
  });
  assert.equal(revert.ok, true);
  if (!revert.ok) return;
  assert.equal(revert.revision, 1);
  assert.equal((await store.readQuotaPolicy()).corrupt, false);
});

test('derived reserve display covers main/allCoordinators/custom with unresolved bots', () => {
  const all = deriveReserveProviderDisplay(
    policy({ reserveFor: { mode: 'allCoordinators', bots: [] } }),
    { mainCoordinatorProvider: 'claude', departmentHeadProviders: ['codex', 'claude', ''] },
  );
  assert.deepEqual(all.reserveProviders, ['claude', 'codex']);
  assert.equal(all.dispatchBlocked, false);
  assert.deepEqual(all.providers[0].sources, ['mainCoordinator', 'departmentHead']);

  const custom = deriveReserveProviderDisplay(
    policy({ reserveFor: { mode: 'custom', bots: ['bot-a', 'bot-b'] } }),
    {},
    { 'bot-a': 'antigravity' },
  );
  assert.deepEqual(custom.reserveProviders, ['antigravity']);
  assert.deepEqual(custom.unresolvedBots, ['bot-b']);
  assert.equal(custom.dispatchBlocked, true);

  const resolved = deriveReserveProviderDisplay(
    policy({ reserveFor: { mode: 'custom', bots: ['bot-a'] } }),
    {},
    { 'bot-a': 'antigravity' },
  );
  assert.equal(resolved.dispatchBlocked, false);
  assert.deepEqual(resolved.providers[0].bots, ['bot-a']);
});

test('advanced switches cannot bypass verified stop, reserve or account prerequisites', async () => {
  const { store } = await newStore();
  const permissive = policy({
    unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: true },
  });
  const written = await store.writeQuotaPolicy(writeInput({ policy: permissive }));
  assert.equal(written.ok, true);
  if (!written.ok) return;
  const storedPolicy = written.policy;

  const stopUnit = verifiedUnit();
  stopUnit.windows!.weekly = { usedPercent: 95, resetsAt: Date.now() + 3600_000 };
  const stop = evaluateQuotaPolicy({
    policy: storedPolicy,
    role: 'worker',
    reserveProviders: ['claude'],
    units: [stopUnit],
    nowMs: Date.now(),
  });
  assert.equal(stop.units[0].disposition, 'stop');
  assert.equal(stop.units[0].gates.stop, true);

  const reserveUnit = verifiedUnit();
  reserveUnit.windows!.fiveHour = { usedPercent: 70, resetsAt: Date.now() + 3600_000 };
  const reserve = evaluateQuotaPolicy({
    policy: storedPolicy,
    role: 'worker',
    reserveProviders: ['claude'],
    units: [reserveUnit],
    nowMs: Date.now(),
  });
  assert.equal(reserve.units[0].disposition, 'skip');
  assert.equal(reserve.units[0].gates.reserve, true);

  const missingAccount = verifiedUnit({ account: undefined });
  const account = evaluateQuotaPolicy({
    policy: storedPolicy,
    role: 'reviewer',
    reserveProviders: ['claude'],
    units: [missingAccount],
    nowMs: Date.now(),
  });
  assert.equal(account.units[0].disposition, 'skip');
  assert.equal(account.units[0].reasonCode, 'account-unverified');
});

test('project bindings: missing file is empty, upsert persists and remove is a no-op when absent', async () => {
  const { dir, store } = await newStore();
  const empty = await store.readProjectBindings();
  assert.equal(empty.exists, false);
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.bindings, []);
  await assert.rejects(fsp.access(path.join(dir, PROJECT_BINDINGS_FILE)));

  const added = await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-1',
    profileId: null,
    privateRoot: 'D:/private/project-1',
  }, { expectedRevision: 0 });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(added.snapshot.revision, 1);
  assert.equal(added.snapshot.bindings.length, 1);
  assert.equal(Object.isFrozen(added.snapshot), true);
  assert.equal(Object.isFrozen(added.snapshot.bindings[0]), true);

  const updated = await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-1',
    profileId: 'profile-9',
  }, { expectedRevision: 1 });
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  assert.equal(updated.snapshot.bindings.length, 1);
  assert.equal(updated.snapshot.bindings[0].profileId, 'profile-9');
  assert.equal(updated.snapshot.bindings[0].privateRoot, undefined);

  const missing = await store.removeProjectBinding('machine-1', 'other', { expectedRevision: 2 });
  assert.equal(missing.ok, true);
  if (!missing.ok) return;
  assert.equal(missing.removed, false);
  assert.equal(missing.snapshot.revision, 2);

  const removed = await store.removeProjectBinding('machine-1', 'project-1', { expectedRevision: 2 });
  assert.equal(removed.ok, true);
  if (!removed.ok) return;
  assert.equal(removed.removed, true);
  assert.deepEqual(removed.snapshot.bindings, []);
  assert.equal(removed.snapshot.revision, 3);
});

test('project bindings reject invalid or duplicate entries and never rewrite a corrupt file', async () => {
  const { dir, store } = await newStore();
  const invalid = await store.upsertProjectBinding(
    { machineId: '', projectId: 'p', profileId: null },
    { expectedRevision: 0 },
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, 'INVALID_BINDING');

  const duplicate = await store.writeProjectBindings([
    { machineId: 'm', projectId: 'p', profileId: null },
    { machineId: 'm', projectId: 'p', profileId: 'x' },
  ], { expectedRevision: 0 });
  assert.equal(duplicate.ok, false);

  await writeFile(path.join(dir, PROJECT_BINDINGS_FILE), '[]', 'utf8');
  const read = await store.readProjectBindings();
  assert.equal(read.corrupt, true);
  const write = await store.upsertProjectBinding(
    { machineId: 'm', projectId: 'p', profileId: null },
    { expectedRevision: 0 },
  );
  assert.equal(write.ok, false);
  if (!write.ok) assert.equal(write.code, 'BINDINGS_CORRUPT');
});

test('concurrent project binding mutations are serialized without losing entries', async () => {
  const { store } = await newStore();
  await Promise.all([
    upsertBindingWithRetry(store, { machineId: 'm', projectId: 'p1', profileId: null }),
    upsertBindingWithRetry(store, { machineId: 'm', projectId: 'p2', profileId: null }),
  ]);
  const snapshot = await store.readProjectBindings();
  assert.deepEqual(snapshot.bindings.map((entry) => entry.projectId).sort(), ['p1', 'p2']);
  assert.equal(snapshot.revision, 2);
});

test('effective profile prefers a project override and falls back only for a valid context', async () => {
  const { store } = await newStore();
  const alpha = defaultProfile('Alpha', ['dev']);
  const beta = defaultProfile('Beta', ['dev']);
  const savedAlpha = await saveProfileForFixture(store, alpha);
  const savedBeta = await saveProfileForFixture(store, beta);
  await store.setActive(savedAlpha);

  assert.equal((await store.getProfile(savedBeta.id))?.name, 'Beta');

  const activeOnly = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(activeOnly.status, 'resolved');
  assert.equal(activeOnly.reason, null);
  assert.equal(activeOnly.source, 'active');
  assert.equal(activeOnly.profile?.id, savedAlpha.id);

  await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-1',
    profileId: savedBeta.id,
  }, { expectedRevision: 0 });
  const override = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(override.status, 'resolved');
  assert.equal(override.source, 'project-override');
  assert.equal(override.profile?.id, savedBeta.id);
  assert.equal(override.bindingProfileMissing, false);

  await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-2',
    profileId: null,
  }, { expectedRevision: 1 });
  const inherit = await store.resolveEffectiveProfile('machine-1', 'project-2');
  assert.equal(inherit.status, 'resolved');
  assert.equal(inherit.source, 'active');
  assert.equal(inherit.profile?.id, savedAlpha.id);

  await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-3',
    profileId: '00000000-0000-4000-8000-000000000000',
  }, { expectedRevision: 2 });
  const missing = await store.resolveEffectiveProfile('machine-1', 'project-3');
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.reason, 'binding-profile-missing');
  assert.equal(missing.source, 'none');
  assert.equal(missing.profile, null);
  assert.equal(missing.bindingProfileMissing, true);
});

test('effective profile blocks when the inherited active profile is missing', async () => {
  const { store } = await newStore();
  // A canonical profile can exist without any active-profile.json.
  const alpha = defaultProfile('Alpha', ['dev']);
  await saveProfileForFixture(store, alpha);

  const missing = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.reason, 'active-profile-missing');
  assert.equal(missing.profile, null);
  assert.equal(missing.source, 'none');
  assert.equal(missing.activeProfileId, null);

  // The same block applies to an explicit `profileId: null` binding.
  const binding = await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-1',
    profileId: null,
  }, { expectedRevision: 0 });
  assert.equal(binding.ok, true);
  const inherit = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(inherit.status, 'blocked');
  assert.equal(inherit.reason, 'active-profile-missing');
  assert.equal(inherit.source, 'none');
  assert.equal(inherit.profile, null);

  // A named override still resolves without an active profile.
  const beta = defaultProfile('Beta', ['dev']);
  const savedBeta = await saveProfileForFixture(store, beta);
  await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-2',
    profileId: savedBeta.id,
  }, { expectedRevision: 1 });
  const override = await store.resolveEffectiveProfile('machine-1', 'project-2');
  assert.equal(override.status, 'resolved');
  assert.equal(override.source, 'project-override');
  assert.equal(override.profile?.id, savedBeta.id);
});

test('effective profile blocks when active-profile.json cannot be parsed', async () => {
  const { dir, store } = await newStore();
  await writeFile(path.join(dir, 'active-profile.json'), '{ not json', 'utf8');

  const blocked = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'active-profile-unresolvable');
  assert.equal(blocked.profile, null);
  assert.equal(blocked.source, 'none');
});

test('effective profile blocks when the active record points to an unloadable profile', async () => {
  const { dir, store } = await newStore();
  const alpha = defaultProfile('Alpha', ['dev']);
  const savedAlpha = await saveProfileForFixture(store, alpha);
  await store.setActive(savedAlpha);

  // Simulate a missing/corrupt canonical profile file while active-profile.json
  // still references it.
  const profileFiles = await readdir(path.join(dir, 'profiles'));
  assert.equal(profileFiles.length, 1);
  await fsp.rm(path.join(dir, 'profiles', profileFiles[0]));

  const unresolvable = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(unresolvable.status, 'blocked');
  assert.equal(unresolvable.reason, 'active-profile-unresolvable');
  assert.equal(unresolvable.profile, null);
  assert.equal(unresolvable.source, 'none');
  assert.equal(unresolvable.activeProfileId, savedAlpha.id);

  // An explicit null binding inherits the same active record and blocks too.
  await store.upsertProjectBinding({
    machineId: 'machine-1',
    projectId: 'project-1',
    profileId: null,
  }, { expectedRevision: 0 });
  const inherit = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(inherit.status, 'blocked');
  assert.equal(inherit.reason, 'active-profile-unresolvable');
  assert.equal(inherit.profile, null);
  assert.equal(inherit.source, 'none');
});

test('effective profile blocks invalid context and corrupt bindings instead of inheriting', async () => {
  const { dir, store } = await newStore();
  const alpha = defaultProfile('Alpha', ['dev']);
  const savedAlpha = await saveProfileForFixture(store, alpha);
  await store.setActive(savedAlpha);

  for (const [machineId, projectId] of [
    ['', 'project-1'],
    ['machine-1', '   '],
    ['machine\u0000-1', 'project-1'],
    ['machine-1', 'project\u0000-1'],
  ] as const) {
    const blocked = await store.resolveEffectiveProfile(machineId, projectId);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.reason, 'invalid-context');
    assert.equal(blocked.profile, null);
    assert.equal(blocked.source, 'none');
  }

  await writeBindingsFile(dir, {
    schemaVersion: 1,
    revision: 1,
    bindings: [{ machineId: 'machine-1', projectId: 'project-1', profileId: savedAlpha.id, injected: true }],
  });
  const corrupt = await store.resolveEffectiveProfile('machine-1', 'project-1');
  assert.equal(corrupt.status, 'blocked');
  assert.equal(corrupt.reason, 'bindings-corrupt');
  // A dispatch caller must not be able to treat this as inheritance.
  assert.equal(corrupt.profile, null);
  assert.notEqual(corrupt.source, 'active');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex, type BackupManifest } from './oabc-backup';
import {
  OABC_SWAP_HELPER_PIN_ENV,
  OABC_SWAP_HELPER_PIN_FILE_ENV,
  OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL_ENV,
  OABC_WRITE_DONE_TEXT,
  OABC_WRITE_HELPER_UNAVAILABLE_TEXT,
  OABC_WRITE_INTERRUPTED_TEXT,
  OABC_WRITE_UNTOUCHED_TEXT,
  verifyOabcSwapHelperPin,
  applyOne,
  buildOabcWindowsAclProbeScript,
  classify,
  clearOabcMarker,
  collectOabcProtectedInstallEntries,
  evaluateOabcWindowsProtectedInstallProbe,
  parseOabcWindowsAclProbeOutput,
  executeOabcWriteTransaction,
  isValidOabcHRelativePath,
  keepOabcInterruptedWrite,
  listOabcMarkers,
  oabcKeptRelativePath,
  oabcManifestKeyForPath,
  oabcMarkerBlocksWrite,
  parseOabcKeptRelativePath,
  planOabcKeptPath,
  preflightOabcWritePaths,
  preflightOabcSwapHelper,
  readOabcMarker,
  readState,
  resolveOabcKeptPath,
  resolveOabcSwapHelperPath,
  reverseCompleted,
  runOabcSwapHelper,
  selectVerifiedOabcSwapHelperCandidate,
  verifyEnd,
  writeOabcMarker,
  type OabcApplyOneOptions,
  type OabcClassifyEvent,
  type OabcClassifyResult,
  type OabcExpectedLeaf,
  type OabcMarker,
  type OabcObservedLeaf,
  type OabcPreparedReverse,
  type OabcSwapHelperRequest,
  type OabcSwapHelperRunner,
  type OabcTransactionChange,
} from './oabc-bot-write';
import { createBotTouchedPack, type BackupRootCapability } from './oabc-backup';
import { validateBackupFolder } from './oabc-backup-folder';
import { createOabcFreshCheckpoint, verifyOabcCheckpointUnderLock, type OabcVerifiedCheckpoint } from './oabc-bot-recovery';
import { withOabcJobLock } from './oabc-write';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

const CHECKPOINT_ID = 'checkpoint-0001';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

function fileLeaf(identity: string, text: string): OabcObservedLeaf {
  return { kind: 'file', identity, bytes: Buffer.byteLength(text), sha256: sha256Hex(text) };
}
const ABSENT: OabcObservedLeaf = { kind: 'absent' };
function expectedText(text: string): OabcExpectedLeaf {
  return { kind: 'file', bytes: Buffer.byteLength(text), sha256: sha256Hex(text) };
}
function manifest(files: readonly string[], missingOptional: readonly string[]): BackupManifest {
  return {
    schemaVersion: 1,
    backupId: CHECKPOINT_ID,
    category: 'pre-change',
    createdAt: '2026-12-20T08:00:00.000Z',
    reason: 'pre-change',
    source: { kind: 'local' },
    bytes: 0,
    files: files.map((entry, index) => ({ path: entry, bytes: index + 1, sha256: sha256Hex(entry) })),
    missingOptional: [...missingOptional],
    exporterVersion: '1.0.0',
    consistency: 'stable',
    omissions: [],
  };
}

const realRunner: OabcSwapHelperRunner = async (root, request) => {
  const absolute = (relative: string): string => path.join(root, ...relative.split('/'));
  if (request.op === 'swap') {
    const target = absolute(request.target);
    const stage = absolute(request.stage);
    const kept = absolute(request.kept);
    if (!existsSync(target) || !existsSync(stage) || existsSync(kept)) {
      return { kind: 'called', raw: 0, last_error: 2 };
    }
    renameSync(target, kept);
    renameSync(stage, target);
    return { kind: 'called', raw: 1, last_error: null };
  }
  const source = absolute(request.source);
  const destination = absolute(request.destination);
  if (existsSync(destination)) return { kind: 'called', raw: 0, last_error: 80 };
  if (!existsSync(source)) return { kind: 'called', raw: 0, last_error: 2 };
  renameSync(source, destination);
  return { kind: 'called', raw: 1, last_error: null };
};

function fixedRunner(
  reply: Awaited<ReturnType<OabcSwapHelperRunner>>,
  calls?: OabcSwapHelperRequest[],
): OabcSwapHelperRunner {
  return async (_root, request) => {
    calls?.push(request);
    return reply;
  };
}

let protocolHelperBase: string | null = null;
let protocolHelperPath: string | null | undefined;
async function getProtocolHelperPath(): Promise<string | null> {
  if (protocolHelperPath !== undefined) return protocolHelperPath;
  try {
    const base = await createSuiteTempDir('oabc-helper-protocol-');
    protocolHelperBase = base;
    if (process.platform === 'win32') {
      const source = path.join(base, 'helper.rs');
      const exe = path.join(base, 'orca-console.exe');
      writeFileSync(source, [
        'use std::io::{self, Read, Write};',
        'fn main() {',
        '    let mut input = String::new();',
        '    let _ = io::stdin().read_to_string(&mut input);',
        '    if std::env::var("OABC_TEST_PROBE_MODE").unwrap_or_default() == "oversize" {',
        '        if let Ok(pid_file) = std::env::var("OABC_TEST_PROBE_PID_FILE") {',
        '            let _ = std::fs::write(pid_file, std::process::id().to_string());',
        '        }',
        '        let big = vec![b\' \'; 70 * 1024];',
        '        let _ = io::stdout().write_all(&big);',
        '        let _ = io::stdout().flush();',
        '        std::thread::sleep(std::time::Duration::from_millis(1500));',
        '        if let Ok(late_file) = std::env::var("OABC_TEST_PROBE_LATE_FILE") {',
        '            let _ = std::fs::write(late_file, b"alive");',
        '        }',
        '        return;',
        '    }',
        '    let reply = if input.contains("__oabc_probe__") || input.is_empty() {',
        '        "{\\"kind\\":\\"rejected\\",\\"reason\\":\\"invalid-json\\"}"',
        '    } else {',
        '        "{\\"kind\\":\\"rejected\\",\\"reason\\":\\"probe-only\\"}"',
        '    };',
        '    let _ = io::stdout().write_all(reply.as_bytes());',
        '    let _ = io::stdout().write_all(b"\\n");',
        '    std::process::exit(1);',
        '}',
      ].join('\n'));
      execFileSync('rustc', ['-O', '-C', 'panic=abort', '-C', 'strip=symbols', '-o', exe, source], {
        stdio: 'ignore', timeout: 60_000,
      });
      protocolHelperPath = existsSync(exe) ? exe : null;
    } else {
      const exe = path.join(base, 'orca-console');
      writeFileSync(exe, '#!/bin/sh\ncat >/dev/null\nprintf \'{"kind":"rejected","reason":"invalid-json"}\\n\'\nexit 1\n');
      fs.chmodSync(exe, 0o755);
      protocolHelperPath = exe;
    }
  } catch {
    protocolHelperPath = null;
  }
  return protocolHelperPath;
}

test.after(async () => {
  if (protocolHelperBase) await cleanupSuiteTempDir(protocolHelperBase);
});

test('marker write, read, list, clear and exact JSON shape', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-marker-');
  try {
    const dataDir = path.join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    assert.equal((await readOabcMarker(dataDir, 'bot_fixture')).status, 'absent');
    const written = await writeOabcMarker(dataDir, 'bot_fixture', {
      backupId: CHECKPOINT_ID,
      manifestSha256: SHA_A,
    });
    assert.equal(written.ok, true);
    const markerPath = path.join(dataDir, 'oabc-write', 'interrupted', 'bot_fixture.json');
    assert.equal(readFileSync(markerPath, 'utf8'), JSON.stringify({ v: 1, before: `${CHECKPOINT_ID}:${SHA_A}` }));
    const state = await readOabcMarker(dataDir, 'bot_fixture');
    assert.equal(state.status, 'present');
    if (state.status !== 'present') return;
    assert.deepEqual(state.marker, { v: 1, before: `${CHECKPOINT_ID}:${SHA_A}` });
    assert.deepEqual(state.checkpoint, { backupId: CHECKPOINT_ID, manifestSha256: SHA_A });
    assert.equal(oabcMarkerBlocksWrite(state), true);
    const again = await writeOabcMarker(dataDir, 'bot_fixture', {
      backupId: CHECKPOINT_ID,
      manifestSha256: SHA_B,
    });
    assert.equal(again.ok, false);
    if (!again.ok) assert.equal(again.reason, 'marker-exists');
    assert.equal(readFileSync(markerPath, 'utf8'), JSON.stringify({ v: 1, before: `${CHECKPOINT_ID}:${SHA_A}` }));
    const list = await listOabcMarkers(dataDir);
    assert.equal(list.ok, true);
    if (!list.ok) return;
    assert.equal(list.markers.length, 1);
    assert.equal(list.markers[0].status, 'present');
    const cleared = await clearOabcMarker(dataDir, 'bot_fixture');
    assert.deepEqual(cleared, { ok: true, cleared: true });
    assert.equal(existsSync(markerPath), false);
    assert.deepEqual(await clearOabcMarker(dataDir, 'bot_fixture'), { ok: true, cleared: false });
    assert.equal((await readOabcMarker(dataDir, 'bot_fixture')).status, 'absent');
    assert.equal((await listOabcMarkers(dataDir)).ok, true);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('marker invalid ids, malformed and unreadable entries are identified by filename', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-marker-bad-');
  try {
    const dataDir = path.join(base, 'data');
    const interrupted = path.join(dataDir, 'oabc-write', 'interrupted');
    mkdirSync(interrupted, { recursive: true });
    writeFileSync(path.join(interrupted, 'broken.json'), '{not json');
    writeFileSync(path.join(interrupted, 'wrong-fields.json'), JSON.stringify({ v: 1, before: `${CHECKPOINT_ID}:${SHA_A}`, extra: true }));
    writeFileSync(path.join(interrupted, 'bad name.json'), '{}');
    writeFileSync(path.join(interrupted, 'good-bot.json'), JSON.stringify({ v: 1, before: `${CHECKPOINT_ID}:${SHA_A}` }));
    mkdirSync(path.join(interrupted, 'dir-marker.json'));
    const broken = await readOabcMarker(dataDir, 'broken');
    assert.equal(broken.status, 'invalid');
    if (broken.status === 'invalid') assert.equal(broken.fileName, 'broken.json');
    assert.equal((await readOabcMarker(dataDir, 'wrong-fields')).status, 'invalid');
    assert.equal((await readOabcMarker(dataDir, 'bad:id')).status, 'invalid-bot-id');
    assert.equal((await readOabcMarker(dataDir, 'CON')).status, 'invalid-bot-id');
    assert.equal((await readOabcMarker(dataDir, '..')).status, 'invalid-bot-id');
    assert.equal((await readOabcMarker(dataDir, 'dir-marker')).status, 'invalid');
    const list = await listOabcMarkers(dataDir);
    assert.equal(list.ok, true);
    if (!list.ok) return;
    const byName = new Map(list.markers.map((entry) => [entry.fileName, entry]));
    assert.equal(byName.get('broken.json')?.status, 'invalid');
    assert.equal(byName.get('wrong-fields.json')?.status, 'invalid');
    assert.equal(byName.get('bad name.json')?.status, 'invalid');
    assert.equal(byName.get('bad name.json')?.botId, null);
    assert.equal(byName.get('dir-marker.json')?.status, 'invalid');
    assert.equal(byName.get('good-bot.json')?.status, 'present');
    assert.equal(oabcMarkerBlocksWrite(await readOabcMarker(dataDir, 'broken')), true);
    const clearedBroken = await clearOabcMarker(dataDir, 'broken');
    assert.deepEqual(clearedBroken, { ok: true, cleared: true });
    assert.equal(existsSync(path.join(interrupted, 'broken.json')), false);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('marker hooks cover stop before rename, publish, and failed unlink retains the marker', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-marker-hooks-');
  try {
    const dataDir = path.join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    const markerPath = path.join(dataDir, 'oabc-write', 'interrupted', 'bot_fixture.json');
    const stopped = await writeOabcMarker(dataDir, 'bot_fixture', {
      backupId: CHECKPOINT_ID,
      manifestSha256: SHA_A,
    }, {
      beforeMarkerRename: () => {
        throw new Error('simulated stop before marker rename');
      },
    });
    assert.equal(stopped.ok, false);
    if (!stopped.ok) assert.equal(stopped.reason, 'marker-write-failed');
    assert.equal(existsSync(markerPath), false);
    const interruptedDir = path.dirname(markerPath);
    assert.deepEqual(readdirSafe(interruptedDir), []);

    const published = await writeOabcMarker(dataDir, 'bot_fixture', {
      backupId: CHECKPOINT_ID,
      manifestSha256: SHA_A,
    }, {
      afterMarkerPublish: () => {
        throw new Error('simulated stop after marker publish');
      },
    }).then(() => 'returned', (error: unknown) => String(error));
    assert.match(String(published), /simulated stop after marker publish/);
    assert.equal(existsSync(markerPath), true);

    const failedClear = await clearOabcMarker(dataDir, 'bot_fixture', {
      beforeMarkerUnlink: () => {
        throw new Error('simulated marker removal failure');
      },
    });
    assert.equal(failedClear.ok, false);
    if (!failedClear.ok) assert.equal(failedClear.reason, 'marker-removal-failed');
    assert.equal(existsSync(markerPath), true);
    assert.equal((await readOabcMarker(dataDir, 'bot_fixture')).status, 'present');
    assert.deepEqual(await clearOabcMarker(dataDir, 'bot_fixture'), { ok: true, cleared: true });
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

function readdirSafe(directory: string): string[] {
  try {
    return require('node:fs').readdirSync(directory) as string[];
  } catch {
    return [];
  }
}

test('oabc-write that is not a plain directory fails closed for marker operations', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-marker-linked-');
  try {
    const dataDir = path.join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, 'oabc-write'), 'not a directory');
    const read = await readOabcMarker(dataDir, 'bot_fixture');
    assert.equal(read.status, 'unsafe');
    assert.equal(oabcMarkerBlocksWrite(read), true);
    const write = await writeOabcMarker(dataDir, 'bot_fixture', {
      backupId: CHECKPOINT_ID,
      manifestSha256: SHA_A,
    });
    assert.equal(write.ok, false);
    const clear = await clearOabcMarker(dataDir, 'bot_fixture');
    assert.equal(clear.ok, false);
    const list = await listOabcMarkers(dataDir);
    assert.equal(list.ok, false);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('kept key uses f/m manifest index and resolves from the verified manifest order', () => {
  const first = manifest(['zeta.md', 'alpha.md'], ['gone.md']);
  const second = manifest(['alpha.md', 'zeta.md'], ['gone.md']);
  assert.equal(planOabcKeptPath(first, 'zeta.md', 1_700_000_000_000, UUID_A)?.key, 'f0');
  assert.equal(planOabcKeptPath(second, 'zeta.md', 1_700_000_000_000, UUID_A)?.key, 'f1');
  const planned = planOabcKeptPath(second, 'zeta.md', 1_700_000_000_000, UUID_A);
  assert.ok(planned);
  assert.equal(planned.relativePath, `.oabc-kept/${CHECKPOINT_ID}/f1/1700000000000-${UUID_A}.part`);
  assert.equal(oabcKeptRelativePath(CHECKPOINT_ID, 'm0', 1_700_000_000_000, UUID_A),
    `.oabc-kept/${CHECKPOINT_ID}/m0/1700000000000-${UUID_A}.part`);
  const resolved = resolveOabcKeptPath(second, planned.relativePath);
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.originalPath, 'zeta.md');
  const missing = planOabcKeptPath(second, 'gone.md', 1_700_000_000_000, UUID_B);
  assert.ok(missing);
  assert.equal(missing?.key, 'm0');
  const missingResolved = resolveOabcKeptPath(second, missing!.relativePath);
  assert.equal(missingResolved.ok, true);
  if (missingResolved.ok) assert.equal(missingResolved.originalPath, 'gone.md');
  assert.equal(parseOabcKeptRelativePath(`.oabc-kept/${CHECKPOINT_ID}/f01/1700000000000-${UUID_A}.part`), null);
  assert.equal(parseOabcKeptRelativePath(`.oabc-kept/${CHECKPOINT_ID}/f0/no.part`), null);
  const wrongCheckpoint = resolveOabcKeptPath({ ...second, backupId: 'other-checkpoint' }, planned.relativePath);
  assert.deepEqual(wrongCheckpoint, { ok: false, reason: 'checkpoint-mismatch' });
  const outOfRange = resolveOabcKeptPath(second, `.oabc-kept/${CHECKPOINT_ID}/f9/1700000000000-${UUID_A}.part`);
  assert.deepEqual(outOfRange, { ok: false, reason: 'unknown-reference' });
  const missingOutOfRange = resolveOabcKeptPath(second, `.oabc-kept/${CHECKPOINT_ID}/m2/1700000000000-${UUID_A}.part`);
  assert.deepEqual(missingOutOfRange, { ok: false, reason: 'unknown-reference' });
  assert.equal(planOabcKeptPath(second, 'other.md', 1_700_000_000_000, UUID_A), null);
});

test('H relative path rules mirror component, device, control and length limits', () => {
  assert.equal(isValidOabcHRelativePath('SOUL.md'), true);
  assert.equal(isValidOabcHRelativePath('memory/notes.txt'), true);
  assert.equal(isValidOabcHRelativePath('data/file-1.json'), true);
  for (const bad of [
    '', '/absolute', 'a//b', '../escape', 'a/./b', '.hidden/file', 'trail./file', 'trail /file',
    'bad:name', 'bad*name', 'bad?name', 'bad"name', 'bad<name', 'bad|name', 'tilde~name',
    'control\u0081name', 'control\u001fname', 'CON', 'con.txt', 'PRN', 'AUX.md', 'NUL', 'COM1', 'COM¹.txt',
    'LPT9.log',
  ]) {
    assert.equal(isValidOabcHRelativePath(bad), bad === '.hidden/file', bad);
  }
  assert.equal(isValidOabcHRelativePath('COM0'), true);
  assert.equal(isValidOabcHRelativePath('.hidden/file'), true);
  assert.equal(isValidOabcHRelativePath(Array.from({ length: 65 }, () => 'a').join('/')), false);
  assert.equal(isValidOabcHRelativePath(Array.from({ length: 64 }, () => 'a').join('/')), true);
  assert.equal(isValidOabcHRelativePath(`${'x'.repeat(1025)}`), false);
  assert.equal(isValidOabcHRelativePath(`${'x'.repeat(1024)}`), true);
});

test('preflight refuses unsupported target, stage and kept paths before any write', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-preflight-');
  try {
    const home = path.join(base, 'home');
    mkdirSync(home, { recursive: true });
    const ok = preflightOabcWritePaths({
      homeRoot: home,
      paths: ['SOUL.md', 'memory/notes.md'],
      backupId: CHECKPOINT_ID,
      filesCount: 2,
      missingOptionalCount: 1,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.root, path.resolve(home));
    const badH = preflightOabcWritePaths({
      homeRoot: home,
      paths: ['COM¹.txt'],
      backupId: CHECKPOINT_ID,
      filesCount: 1,
      missingOptionalCount: 0,
    });
    assert.deepEqual(badH, { ok: false, code: 'path-unsupported', reason: 'target-h-rules' });
    const longTarget = `${'a'.repeat(35)}/${'b'.repeat(35)}/${'c'.repeat(35)}/${'d'.repeat(35)}/${'e'.repeat(35)}/${'f'.repeat(35)}`;
    const targetTooLong = preflightOabcWritePaths({
      homeRoot: home,
      paths: [longTarget],
      backupId: CHECKPOINT_ID,
      filesCount: 1,
      missingOptionalCount: 0,
    });
    assert.deepEqual(targetTooLong, { ok: false, code: 'path-unsupported', reason: 'target-too-long' });

    const rootLength = path.resolve(home).length;
    const parentLength = Math.max(1, 220 - rootLength - 3);
    const parentRelative = parentLength <= 250 ? 'p'.repeat(parentLength) : `${'p'.repeat(120)}/${'q'.repeat(120)}`;
    const stageTarget = `${parentRelative}/a`;
    assert.ok(path.join(home, ...stageTarget.split('/')).length <= 259);
    const stageTooLong = preflightOabcWritePaths({
      homeRoot: home,
      paths: [stageTarget],
      backupId: CHECKPOINT_ID,
      filesCount: 1,
      missingOptionalCount: 0,
    });
    assert.equal(stageTooLong.ok, false);
    if (!stageTooLong.ok) {
      const reasons = ['stage-too-long', 'stage-h-rules', 'kept-too-long', 'kept-h-rules'];
      assert.ok(reasons.includes(stageTooLong.reason), stageTooLong.reason);
    }

    const longBase = path.resolve(base);
    const targetRootLength = 123;
    let keptRoot = longBase;
    if (keptRoot.length < targetRootLength) {
      const segmentLength = targetRootLength - keptRoot.length - 1;
      keptRoot = path.join(keptRoot, 'r'.repeat(Math.min(200, segmentLength)));
    }
    if (keptRoot.length < targetRootLength) {
      const remaining = targetRootLength - keptRoot.length - 1;
      keptRoot = path.join(keptRoot, 's'.repeat(Math.max(1, remaining)));
    }
    mkdirSync(keptRoot, { recursive: true });
    assert.ok(keptRoot.length >= 120 && keptRoot.length <= 128, String(keptRoot.length));
    const smallIndex = preflightOabcWritePaths({
      homeRoot: keptRoot,
      paths: ['a.txt'],
      backupId: 'k'.repeat(64),
      filesCount: 1,
      missingOptionalCount: 0,
    });
    const largeIndex = preflightOabcWritePaths({
      homeRoot: keptRoot,
      paths: ['a.txt'],
      backupId: 'k'.repeat(64),
      filesCount: 8192,
      missingOptionalCount: 0,
    });
    assert.equal(smallIndex.ok, true, JSON.stringify(smallIndex));
    assert.deepEqual(largeIndex, { ok: false, code: 'path-unsupported', reason: 'kept-too-long' });
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

function replaceEvent(overrides: Partial<OabcClassifyEvent> = {}): OabcClassifyEvent {
  const old = fileLeaf('id-old', 'old');
  const neu = fileLeaf('id-new', 'new');
  return {
    op: 'replace',
    reply: { kind: 'called', raw: 1, last_error: null },
    beforeT: old,
    beforeS: neu,
    beforeK: ABSENT,
    afterT: neu,
    afterS: ABSENT,
    afterK: old,
    names: ['SOUL.md', 'stage.part', '.oabc-kept/cp/f0/k.part'],
    ...overrides,
  };
}
function createEvent(overrides: Partial<OabcClassifyEvent> = {}): OabcClassifyEvent {
  const neu = fileLeaf('id-new', 'new');
  return {
    op: 'create',
    reply: { kind: 'called', raw: 1, last_error: null },
    beforeT: ABSENT,
    beforeS: neu,
    beforeK: ABSENT,
    afterT: neu,
    afterS: ABSENT,
    afterK: ABSENT,
    names: ['memory/new.md', 'memory/stage.part'],
    ...overrides,
  };
}
function moveOutEvent(overrides: Partial<OabcClassifyEvent> = {}): OabcClassifyEvent {
  const old = fileLeaf('id-old', 'old');
  return {
    op: 'move-out',
    reply: { kind: 'called', raw: 1, last_error: null },
    beforeT: old,
    beforeS: ABSENT,
    beforeK: ABSENT,
    afterT: ABSENT,
    afterS: ABSENT,
    afterK: old,
    names: ['gone.md', '.oabc-kept/cp/m0/k.part'],
    ...overrides,
  };
}
function assertDecision(result: OabcClassifyResult, decision: OabcClassifyResult['decision'], reason?: string): void {
  assert.equal(result.decision, decision, JSON.stringify(result));
  if (reason) assert.equal(result.reason, reason);
}

test('decision table: swap success, refusals and every conflict row', () => {
  assertDecision(classify(replaceEvent()), 'done');
  const old = fileLeaf('id-old', 'old');
  const neu = fileLeaf('id-new', 'new');
  for (const code of [1175, 1176, 32, 5]) {
    const result = classify(replaceEvent({
      reply: { kind: 'called', raw: 0, last_error: code },
      afterT: old,
      afterS: neu,
      afterK: ABSENT,
    }));
    assertDecision(result, 'untouched');
    assert.deepEqual(result.locations, []);
  }
  const rejected = classify(replaceEvent({
    reply: { kind: 'rejected', reason: 'invalid-component' },
    afterT: old,
    afterS: neu,
    afterK: ABSENT,
  }));
  assertDecision(rejected, 'untouched');
  const error1177 = classify(replaceEvent({
    reply: { kind: 'called', raw: 0, last_error: 1177 },
    afterT: ABSENT,
    afterS: neu,
    afterK: old,
  }));
  assertDecision(error1177, 'conflict');
  assert.equal(error1177.locations.length, 3);
  assert.ok(error1177.locations.includes('SOUL.md'));
  assert.ok(error1177.locations.includes('stage.part'));
  assert.ok(error1177.locations.includes('.oabc-kept/cp/f0/k.part'));
  assertDecision(classify(replaceEvent({ reply: null })), 'conflict');
  assertDecision(classify(replaceEvent({ afterT: fileLeaf('id-foreign', 'foreign') })), 'conflict');
  assertDecision(classify(replaceEvent({ reply: { kind: 'called', raw: 0, last_error: 5 }, afterK: old })), 'conflict');
  assertDecision(classify(replaceEvent({ reply: { kind: 'rejected', reason: 'occupied' }, afterS: ABSENT })), 'conflict');
  const otherKept = classify(replaceEvent({
    reply: { kind: 'called', raw: 1, last_error: null },
    afterK: fileLeaf('id-other', 'other'),
  }));
  assertDecision(otherKept, 'conflict');
  assertDecision(classify(replaceEvent({ reply: { kind: 'called', raw: 1, last_error: null }, afterT: old })), 'conflict');
});

test('decision table: create, undo create, explicit move-out and undo replace rows', () => {
  assertDecision(classify(createEvent()), 'done');
  const neu = fileLeaf('id-new', 'new');
  const foreign = fileLeaf('id-foreign', 'from another writer');
  for (const code of [80, 183]) {
    assertDecision(classify(createEvent({
      reply: { kind: 'called', raw: 0, last_error: code },
      afterT: foreign,
      afterS: neu,
      afterK: ABSENT,
    })), 'untouched');
  }
  assertDecision(classify(createEvent({
    reply: { kind: 'called', raw: 0, last_error: 32 },
    afterT: ABSENT,
    afterS: neu,
    afterK: ABSENT,
  })), 'untouched');
  assertDecision(classify(createEvent({
    reply: { kind: 'called', raw: 0, last_error: 32 },
    afterT: foreign,
    afterS: neu,
    afterK: ABSENT,
  })), 'conflict');
  assertDecision(classify(createEvent({
    reply: { kind: 'rejected', reason: 'occupied' },
    afterT: foreign,
    afterS: neu,
    afterK: ABSENT,
  })), 'untouched');
  assertDecision(classify(createEvent({
    reply: { kind: 'rejected', reason: 'occupied' },
    afterT: foreign,
    afterS: neu,
    afterK: ABSENT,
    beforeS: fileLeaf('id-foreign', 'new'),
  })), 'conflict');
  assertDecision(classify(createEvent({
    reply: { kind: 'called', raw: 0, last_error: 80 },
    afterT: foreign,
    afterS: ABSENT,
    afterK: ABSENT,
  })), 'conflict');
  assertDecision(classify(createEvent({ reply: { kind: 'called', raw: 0, last_error: 183 }, afterT: foreign,
    afterS: fileLeaf('id-foreign', 'from another writer') })), 'conflict');
  assertDecision(classify(createEvent({ reply: null })), 'conflict');

  assertDecision(classify(moveOutEvent()), 'done');
  const old = fileLeaf('id-old', 'old');
  assertDecision(classify(moveOutEvent({
    reply: { kind: 'called', raw: 0, last_error: 32 },
    afterT: old,
    afterK: ABSENT,
  })), 'untouched');
  assertDecision(classify(moveOutEvent({
    reply: { kind: 'rejected', reason: 'occupied' },
    afterT: old,
    afterK: ABSENT,
  })), 'untouched');
  assertDecision(classify(moveOutEvent({
    reply: { kind: 'called', raw: 0, last_error: 32 },
    afterT: ABSENT,
    afterK: old,
  })), 'conflict');
  assertDecision(classify(moveOutEvent({
    reply: { kind: 'called', raw: 0, last_error: 32 },
    afterT: old,
    afterK: fileLeaf('id-x', 'x'),
  })), 'conflict');
  assertDecision(classify(moveOutEvent({ afterT: old })), 'conflict');

  const undoReplace = replaceEvent({
    beforeT: neu,
    beforeS: old,
    beforeK: ABSENT,
    afterT: old,
    afterS: ABSENT,
    afterK: neu,
  });
  assertDecision(classify(undoReplace), 'done');
  const undoRefused = classify({
    ...undoReplace, reply: { kind: 'called', raw: 0, last_error: 1175 }, afterT: neu, afterS: old, afterK: ABSENT,
  });
  assertDecision(undoRefused, 'untouched');
  const undoMoveRefused = classify({
    ...undoReplace, reply: { kind: 'called', raw: 0, last_error: 1176 }, afterT: neu, afterS: old, afterK: ABSENT,
  });
  assertDecision(undoMoveRefused, 'untouched');
  const undo1177 = classify({
    ...undoReplace, reply: { kind: 'called', raw: 0, last_error: 1177 }, afterT: ABSENT, afterS: old, afterK: neu,
  });
  assertDecision(undo1177, 'conflict');
});

test('readState proves stable file identity and refuses links or directories safely', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-state-');
  try {
    const home = path.join(base, 'home');
    mkdirSync(path.join(home, 'memory'), { recursive: true });
    writeFileSync(path.join(home, 'memory', 'notes.md'), 'alpha\nbeta\n');
    const state = await readState(home, 'memory/notes.md');
    assert.equal(state.kind, 'file');
    if (state.kind !== 'file') return;
    assert.equal(state.bytes, 11);
    assert.equal(state.sha256, sha256Hex('alpha\nbeta\n'));
    assert.match(state.identity, /^\d+:\d+$/);
    assert.deepEqual(await readState(home, 'memory/missing.md'), { kind: 'absent' });
    assert.deepEqual(await readState(home, 'missing/notes.md'), { kind: 'absent' });
    assert.equal((await readState(home, 'memory')).kind, 'other');
    const hardlink = path.join(base, 'hardlink.md');
    linkSync(path.join(home, 'memory', 'notes.md'), hardlink);
    const linked = await readState(home, '../hardlink.md');
    assert.equal(linked.kind, 'other');
    const linkedInside = path.join(home, 'memory', 'linked.md');
    linkSync(path.join(home, 'memory', 'notes.md'), linkedInside);
    const linkedState = await readState(home, 'memory/linked.md');
    assert.equal(linkedState.kind, 'other');
    assert.equal(linkedState.kind === 'other' ? linkedState.reason : '', 'hardlink');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('applyOne executes real swap, create and move-out and classifies refusals with real disk proof', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-apply-');
  try {
    const home = path.join(base, 'home');
    mkdirSync(path.join(home, 'memory'), { recursive: true });
    mkdirSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'f0'), { recursive: true });
    mkdirSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'f1'), { recursive: true });
    mkdirSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'm0'), { recursive: true });
    writeFileSync(path.join(home, 'memory', 'notes.md'), 'old bytes');
    writeFileSync(path.join(home, 'memory', '.oabc-swap-stage-one.part'), 'new bytes');
    const replace: OabcApplyOneOptions = {
      root: path.resolve(home),
      kind: 'replace',
      target: 'memory/notes.md',
      stage: 'memory/.oabc-swap-stage-one.part',
      kept: `.oabc-kept/${CHECKPOINT_ID}/f0/1700000000000-${UUID_A}.part`,
      oldBaseline: expectedText('old bytes'),
      payload: expectedText('new bytes'),
      runner: realRunner,
    };
    const replaced = await applyOne(replace);
    assertDecision(replaced, 'done');
    assert.equal(readFileSync(path.join(home, 'memory', 'notes.md'), 'utf8'), 'new bytes');
    assert.equal(readFileSync(path.join(home, replace.kept!), 'utf8'), 'old bytes');

    writeFileSync(path.join(home, 'memory', '.oabc-swap-stage-two.part'), 'next bytes');
    const refused = await applyOne({
      ...replace,
      stage: 'memory/.oabc-swap-stage-two.part',
      kept: `.oabc-kept/${CHECKPOINT_ID}/f0/1700000000001-${UUID_A}.part`,
      oldBaseline: expectedText('new bytes'),
      payload: expectedText('next bytes'),
      runner: fixedRunner({ kind: 'called', raw: 0, last_error: 32 }),
    });
    assertDecision(refused, 'untouched');
    assert.equal(readFileSync(path.join(home, 'memory', 'notes.md'), 'utf8'), 'new bytes');
    assert.equal(existsSync(path.join(home, 'memory', '.oabc-swap-stage-two.part')), true);

    const unknown = await applyOne({
      ...replace,
      stage: 'memory/.oabc-swap-stage-two.part',
      kept: `.oabc-kept/${CHECKPOINT_ID}/f0/1700000000002-${UUID_A}.part`,
      oldBaseline: expectedText('new bytes'),
      payload: expectedText('next bytes'),
      runner: fixedRunner(null),
    });
    assertDecision(unknown, 'conflict');
    assertVerbose(unknown);
    const stale = await applyOne({
      ...replace,
      stage: 'memory/.oabc-swap-stage-two.part',
      kept: `.oabc-kept/${CHECKPOINT_ID}/f0/1700000000003-${UUID_A}.part`,
      oldBaseline: expectedText('stale baseline'),
      payload: expectedText('next bytes'),
      runner: realRunner,
    });
    assertDecision(stale, 'conflict');
    assert.equal(stale.reason, 'precondition');

    writeFileSync(path.join(home, 'memory', '.oabc-swap-stage-create.part'), 'created bytes');
    const created = await applyOne({
      root: path.resolve(home),
      kind: 'create',
      target: 'memory/new.md',
      stage: 'memory/.oabc-swap-stage-create.part',
      payload: expectedText('created bytes'),
      oldBaseline: { kind: 'absent' },
      runner: realRunner,
    });
    assertDecision(created, 'done');
    assert.equal(readFileSync(path.join(home, 'memory', 'new.md'), 'utf8'), 'created bytes');

    const removed = await applyOne({
      root: path.resolve(home),
      kind: 'move-out',
      target: 'memory/new.md',
      kept: `.oabc-kept/${CHECKPOINT_ID}/f1/1700000000000-${UUID_A}.part`,
      oldBaseline: expectedText('created bytes'),
      runner: realRunner,
    });
    assertDecision(removed, 'done');
    assert.equal(existsSync(path.join(home, 'memory', 'new.md')), false);
    assert.equal(readFileSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'f1', `1700000000000-${UUID_A}.part`), 'utf8'), 'created bytes');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

function assertVerbose(result: OabcClassifyResult): void {
  assert.equal(result.decision, 'conflict');
  assert.ok(result.locations.length >= 2);
}

test('verifyEnd checks final bytes, absence and observed layout', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-verify-');
  try {
    const home = path.join(base, 'home');
    mkdirSync(path.join(home, 'memory'), { recursive: true });
    writeFileSync(path.join(home, 'SOUL.md'), 'final');
    const ok = await verifyEnd(path.resolve(home), [
      { path: 'SOUL.md', expect: 'present', bytes: 5, sha256: sha256Hex('final') },
      { path: 'memory/removed.md', expect: 'absent' },
    ]);
    assert.deepEqual(ok, { ok: true, locations: [] });
    const bad = await verifyEnd(path.resolve(home), [
      { path: 'SOUL.md', expect: 'present', bytes: 5, sha256: sha256Hex('wrong') },
      { path: 'SOUL.md', expect: 'absent' },
      { path: 'missing.md', expect: 'present', bytes: 1, sha256: sha256Hex('x') },
    ]);
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.locations, ['SOUL.md', 'SOUL.md', 'missing.md']);
    const observed = await readState(path.resolve(home), 'SOUL.md');
    const same = await verifyEnd(path.resolve(home), [{ path: 'SOUL.md', expect: 'same', observed }]);
    assert.equal(same.ok, true);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('reverseCompleted reverses in reverse order, prepares stages, and stops on first failure', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-reverse-');
  try {
    const home = path.join(base, 'home');
    mkdirSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'f0'), { recursive: true });
    mkdirSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'f1'), { recursive: true });
    writeFileSync(path.join(home, 'SOUL.md'), 'new');
    const reverseStage = '.oabc-swap-stage-reverse.part';
    const reverseKept = `.oabc-kept/${CHECKPOINT_ID}/f0/1700000000001-${UUID_B}.part`;
    const item: OabcPreparedReverse = {
      apply: {
        root: path.resolve(home),
        kind: 'replace',
        target: 'SOUL.md',
        stage: reverseStage,
        kept: reverseKept,
        payload: expectedText('old'),
        oldBaseline: expectedText('new'),
        runner: realRunner,
        reverse: true,
      },
      prepare: async () => {
        writeFileSync(path.join(home, reverseStage), 'old');
        return { ok: true };
      },
    };
    const reversed = await reverseCompleted([item]);
    assert.equal(reversed.ok, true);
    assert.deepEqual(reversed.locations, []);
    assert.equal(reversed.reason, 'reversed');
    assert.equal(reversed.observed?.length, 1);
    assert.equal(reversed.observed?.[0].after?.t.kind, 'file');
    assert.equal(readFileSync(path.join(home, 'SOUL.md'), 'utf8'), 'old');
    assert.equal(readFileSync(path.join(home, reverseKept), 'utf8'), 'new');

    writeFileSync(path.join(home, 'gone.md'), 'new-two');
    mkdirSync(path.join(home, '.oabc-kept', CHECKPOINT_ID, 'm0'), { recursive: true });
    const failing: OabcPreparedReverse = {
      apply: {
        root: path.resolve(home),
        kind: 'move-out',
        target: 'gone.md',
        kept: `.oabc-kept/${CHECKPOINT_ID}/m0/1700000000002-${UUID_B}.part`,
        oldBaseline: expectedText('new-two'),
        runner: fixedRunner({ kind: 'called', raw: 0, last_error: 32 }),
        reverse: true,
      },
    };
    const failed = await reverseCompleted([failing]);
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'reverse-untouched');
    assert.deepEqual(failed.locations, ['gone.md']);
    assert.equal(existsSync(path.join(home, 'gone.md')), true);

    const preparedFail: OabcPreparedReverse = {
      apply: item.apply,
      prepare: async () => ({ ok: false, reason: 'stage-enospc' }),
    };
    const prepFailed = await reverseCompleted([preparedFail]);
    assert.equal(prepFailed.ok, false);
    assert.equal(prepFailed.reason, 'stage-enospc');
    assert.deepEqual(prepFailed.locations, ['SOUL.md']);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

const BOT_ID = 'bot_fixture';
const ORIGINAL_TIME = 1_700_000_000_000;

interface BackupFixture {
  readonly base: string;
  readonly dataDir: string;
  readonly home: string;
  readonly backup: string;
  readonly capability: BackupRootCapability;
}
async function makeBackupFixture(prefix: string): Promise<BackupFixture> {
  const base = await createSuiteTempDir(prefix);
  const protectedRoot = path.join(base, 'protected');
  const bots = path.join(protectedRoot, 'bots');
  const install = path.join(protectedRoot, 'install');
  const shared = path.join(protectedRoot, 'shared');
  const checkout = path.join(protectedRoot, 'checkout');
  const storage = path.join(base, 'storage');
  const backup = path.join(storage, 'backup');
  const home = path.join(bots, 'FixtureBot');
  const dataDir = path.join(base, 'data');
  for (const dir of [bots, install, shared, checkout, backup, home, dataDir]) mkdirSync(dir, { recursive: true });
  const validated = await validateBackupFolder({
    folder: backup,
    protectedRoots: { botHomes: [bots], install: [install], sharedOrSynced: [shared], checkout: [checkout] },
    sameDiskProbe: () => false,
  });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  if (!validated.ok) throw new Error('backup folder fixture failed');
  return { base, dataDir, home, backup, capability: validated.capability };
}
async function withLocked<T>(dataDir: string, task: (lease: import('./oabc-locks').LockLease) => Promise<T>): Promise<T> {
  const locked = await withOabcJobLock(dataDir, task);
  if (!locked.ok) throw new Error(`job lock failed: ${locked.code}`);
  return locked.value;
}
function checkpointInfo(checkpoint: import('./oabc-bot-recovery').OabcVerifiedCheckpoint):
import('./oabc-bot-write').OabcCheckpointInfo {
  return {
    backupId: checkpoint.backupId,
    manifestSha256: checkpoint.manifestSha256,
    filesCount: checkpoint.manifest.files.length,
    missingOptionalCount: checkpoint.manifest.missingOptional.length,
  };
}
function expectedFor(
  home: string,
  checkpoint: import('./oabc-bot-recovery').OabcVerifiedCheckpoint,
  pathName: string,
): OabcExpectedLeaf {
  const entry = checkpoint.manifest.files.find((candidate) => candidate.path === pathName);
  if (entry) {
    const absolute = path.join(home, ...pathName.split('/'));
    const stats = lstatSync(absolute, { bigint: true });
    return { kind: 'file', bytes: entry.bytes, sha256: entry.sha256, identity: `${stats.dev}:${stats.ino}` };
  }
  if (checkpoint.manifest.missingOptional.includes(pathName)) return { kind: 'absent' };
  throw new Error(`path not in checkpoint manifest: ${pathName}`);
}
function changeFor(
  home: string,
  checkpoint: import('./oabc-bot-recovery').OabcVerifiedCheckpoint,
  pathName: string,
  action: 'write' | 'remove',
  bytes: Buffer,
  expectedCurrent: OabcExpectedLeaf = expectedFor(home, checkpoint, pathName),
): OabcTransactionChange {
  const key = oabcManifestKeyForPath(checkpoint.manifest, pathName);
  assert.ok(key, `key for ${pathName}`);
  if (!key) throw new Error('missing key');
  return { path: pathName, action, bytes, expectedCurrent, checkpoint: checkpointInfo(checkpoint), key: key.key };
}
function markerFor(checkpoint: import('./oabc-bot-recovery').OabcVerifiedCheckpoint): OabcMarker {
  return { v: 1, before: `${checkpoint.backupId}:${checkpoint.manifestSha256}` };
}
async function makeCheckpoint(
  fixture: BackupFixture,
  lease: import('./oabc-locks').LockLease,
  backupId: string,
  touchedPaths: readonly string[],
  now = ORIGINAL_TIME,
): Promise<import('./oabc-bot-recovery').OabcVerifiedCheckpoint> {
  const created = await createOabcFreshCheckpoint({
    capability: fixture.capability,
    homeRoot: fixture.home,
    botId: BOT_ID,
    backupId,
    touchedPaths,
    now: () => now,
    operationLock: lease,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) throw new Error('checkpoint creation failed');
  return created.checkpoint;
}

test('fresh checkpoint and create-marker transaction write, retain old bytes and clear marker after proof', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-tx-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-new1', ['SOUL.md', 'memory/new.md']);
      assert.deepEqual(checkpoint.manifest.files.map((entry) => entry.path), ['SOUL.md']);
      assert.deepEqual(checkpoint.manifest.missingOptional, ['memory/new.md']);
      const reverified = await verifyOabcCheckpointUnderLock({
        capability: fixture.capability,
        backupId: checkpoint.backupId,
        manifestSha256: checkpoint.manifestSha256,
        operationLock: lease,
      });
      assert.equal(reverified.ok, true);
      const changes: OabcTransactionChange[] = [
        changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul')),
        changeFor(fixture.home, checkpoint, 'memory/new.md', 'write', Buffer.from('brand new')),
      ];
      const seenMarkers: unknown[] = [];
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes,
        now: () => ORIGINAL_TIME,
        runner: realRunner,
        hooks: {
          beforeHelperCall: () => {
            const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
            seenMarkers.push(JSON.parse(readFileSync(markerPath, 'utf8')) as unknown);
          },
        },
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(outcome.marker, null);
      assert.equal(outcome.text, OABC_WRITE_DONE_TEXT);
      assert.equal(seenMarkers.length, 2);
      assert.deepEqual(seenMarkers[0], markerFor(checkpoint));
      assert.deepEqual(seenMarkers[1], markerFor(checkpoint));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'new soul');
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'new.md'), 'utf8'), 'brand new');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const keptDir = path.join(fixture.home, '.oabc-kept', checkpoint.backupId, 'f0');
      const keptNames = readdirSync(keptDir);
      assert.equal(keptNames.length, 1);
      assert.match(keptNames[0], /^\d{13}-[0-9a-f-]{36}\.part$/);
      assert.equal(readFileSync(path.join(keptDir, keptNames[0]), 'utf8'), 'old soul');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('create-marker transaction reverses earlier changes on later untouched and clears its own marker', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-tx-reverse-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    writeFileSync(path.join(fixture.home, 'notes.md'), 'old notes');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-new2', ['SOUL.md', 'notes.md']);
      const changes = [
        changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul')),
        changeFor(fixture.home, checkpoint, 'notes.md', 'write', Buffer.from('new notes')),
      ];
      const runner: OabcSwapHelperRunner = async (root, request) => {
        if (request.op === 'swap' && request.target === 'notes.md') return { kind: 'called', raw: 0, last_error: 32 };
        return realRunner(root, request);
      };
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes,
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(outcome.code, 'untouched', JSON.stringify(outcome));
      assert.equal(outcome.marker, null);
      assert.equal(outcome.text, OABC_WRITE_UNTOUCHED_TEXT);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
      assert.equal(readFileSync(path.join(fixture.home, 'notes.md'), 'utf8'), 'old notes');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const keptDir = path.join(fixture.home, '.oabc-kept', checkpoint.backupId, 'f0');
      assert.ok(readdirSync(keptDir).length >= 2);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('marker-removal failure after a proved write keeps the marker and reports conflict', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-tx-markerfail-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-new3', ['SOUL.md']);
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul'))],
        now: () => ORIGINAL_TIME,
        runner: realRunner,
        hooks: {
          beforeMarkerUnlink: () => {
            throw new Error('simulated marker removal failure');
          },
        },
      });
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'marker-removal-failed');
      assert.deepEqual(outcome.marker, markerFor(checkpoint));
      assert.equal(outcome.text, OABC_WRITE_INTERRUPTED_TEXT);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'new soul');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('transaction preflight returns path-unsupported before writing a marker or target', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-tx-preflight-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-new4', ['SOUL.md']);
      const bad: OabcTransactionChange = {
        path: 'bad:name.txt',
        action: 'write',
        bytes: Buffer.from('x'),
        expectedCurrent: { kind: 'absent' },
        checkpoint: checkpointInfo(checkpoint),
        key: 'f0',
      };
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [bad],
        runner: realRunner,
      });
      assert.equal(outcome.code, 'path-unsupported');
      assert.equal(outcome.marker, null);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`)), false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('transaction helper preflight fails closed before writing a marker or target', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-tx-helper-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousLocal = process.env.OABC_ENABLE_P3_LOCAL;
  try {
    delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    delete process.env.OABC_ENABLE_P3_LOCAL;
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-new5', ['SOUL.md']);
      const preflight = await preflightOabcSwapHelper({ runner: runOabcSwapHelper, homeRoot: fixture.home });
      assert.equal(preflight.ok, false);
      if (!preflight.ok) {
        assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
        assert.equal(preflight.reason, 'helper-missing');
      }
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul'))],
        runner: runOabcSwapHelper,
      });
      assert.equal(outcome.code, 'helper-unavailable', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'helper-missing');
      assert.equal(outcome.marker, null);
      assert.equal(outcome.text, OABC_WRITE_HELPER_UNAVAILABLE_TEXT);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`)), false);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);
    });
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousLocal === undefined) delete process.env.OABC_ENABLE_P3_LOCAL;
    else process.env.OABC_ENABLE_P3_LOCAL = previousLocal;
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('swap helper preflight rejects a dummy MZ file before marker or target writes', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-tx-mz-');
  const base = await createSuiteTempDir('oabc-helper-mz-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  try {
    const dummy = path.join(base, 'orca-console.exe');
    writeFileSync(dummy, 'MZ');
    process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = dummy;
    const preflight = await preflightOabcSwapHelper({ runner: runOabcSwapHelper, homeRoot: fixture.home });
    assert.equal(preflight.ok, false, JSON.stringify(preflight));
    if (!preflight.ok) {
      assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
      assert.equal(preflight.reason, 'helper-unverified');
    }
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-mz1', ['SOUL.md']);
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul'))],
        runner: runOabcSwapHelper,
      });
      assert.equal(outcome.code, 'helper-unavailable', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'helper-unverified');
      assert.equal(outcome.marker, null);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
    });
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    await cleanupSuiteTempDir(base);
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('swap helper preflight accepts a helper that speaks the swap protocol', async (t) => {
  const helper = await getProtocolHelperPath();
  if (!helper) return t.skip('no rustc available to build the protocol helper fixture');
  const base = await createSuiteTempDir('oabc-helper-proto-');
  try {
    writeFileSync(path.join(base, 'SOUL.md'), 'x');
    const preflight = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: {
        ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
        ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256: sha256Hex(readFileSync(helper)),
      } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(preflight.ok, true, JSON.stringify(preflight));
    if (preflight.ok) {
      assert.equal(preflight.path, helper);
      assert.equal(preflight.source, 'env');
    }
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('Windows reparse verification rejects drive-relative SystemRoot values', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows reparse check only');
  const helper = await getProtocolHelperPath();
  if (!helper) return t.skip('no rustc available to build the protocol helper fixture');
  const previousRoot = process.env.SystemRoot;
  const previousWindir = process.env.WINDIR;
  const previousCwd = process.cwd();
  const systemDrive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  try {
    process.chdir(`${systemDrive}${path.sep}`);
    process.env.SystemRoot = '\\Windows';
    process.env.WINDIR = '\\Windows';
    const preflight = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: { ORCA_CONSOLE_OABC_SWAP_HELPER: helper } as NodeJS.ProcessEnv,
      homeRoot: `${systemDrive}${path.sep}`,
    });
    assert.equal(preflight.ok, false, JSON.stringify(preflight));
    if (!preflight.ok) {
      assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
      assert.equal(preflight.reason, 'helper-unsafe');
    }
  } finally {
    process.chdir(previousCwd);
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    if (previousWindir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = previousWindir;
  }
});

test('Windows reparse verification fails closed when trusted powershell is unavailable', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows reparse check only');
  const helper = await getProtocolHelperPath();
  if (!helper) return t.skip('no rustc available to build the protocol helper fixture');
  const base = await createSuiteTempDir('oabc-helper-nops-');
  const previousRoot = process.env.SystemRoot;
  const previousWindir = process.env.WINDIR;
  try {
    process.env.SystemRoot = base;
    process.env.WINDIR = base;
    const preflight = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: { ORCA_CONSOLE_OABC_SWAP_HELPER: helper } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(preflight.ok, false, JSON.stringify(preflight));
    if (!preflight.ok) {
      assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
      assert.equal(preflight.reason, 'helper-unsafe');
    }
  } finally {
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    if (previousWindir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = previousWindir;
    await cleanupSuiteTempDir(base);
  }
});

test('protocol probe oversize output fails closed and terminates the helper', async (t) => {
  const helper = await getProtocolHelperPath();
  if (!helper) return t.skip('no rustc available to build the protocol helper fixture');
  if (process.platform !== 'win32') return t.skip('oversize fixture is built for the Windows helper');
  const base = await createSuiteTempDir('oabc-helper-oversize-');
  const previousMode = process.env.OABC_TEST_PROBE_MODE;
  const previousPid = process.env.OABC_TEST_PROBE_PID_FILE;
  const previousLate = process.env.OABC_TEST_PROBE_LATE_FILE;
  const pidFile = path.join(base, 'helper.pid');
  const lateFile = path.join(base, 'helper-late.txt');
  try {
    process.env.OABC_TEST_PROBE_MODE = 'oversize';
    process.env.OABC_TEST_PROBE_PID_FILE = pidFile;
    process.env.OABC_TEST_PROBE_LATE_FILE = lateFile;
    const started = Date.now();
    const preflight = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: {
        ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
        ORCA_CONSOLE_OABC_SWAP_HELPER_SHA256: sha256Hex(readFileSync(helper)),
      } as NodeJS.ProcessEnv,
      homeRoot: base,
      probeTimeoutMs: 2_500,
    });
    const elapsed = Date.now() - started;
    assert.equal(preflight.ok, false, JSON.stringify(preflight));
    if (!preflight.ok) {
      assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
      assert.equal(preflight.reason, 'helper-unresponsive');
    }
    assert.ok(elapsed < 2_000, `oversize probe must settle promptly, took ${elapsed}ms`);
    await new Promise((resolve) => setTimeout(resolve, 1_900));
    assert.equal(existsSync(lateFile), false, 'helper must be terminated before it can write after oversize output');
  } finally {
    if (previousMode === undefined) delete process.env.OABC_TEST_PROBE_MODE;
    else process.env.OABC_TEST_PROBE_MODE = previousMode;
    if (previousPid === undefined) delete process.env.OABC_TEST_PROBE_PID_FILE;
    else process.env.OABC_TEST_PROBE_PID_FILE = previousPid;
    if (previousLate === undefined) delete process.env.OABC_TEST_PROBE_LATE_FILE;
    else process.env.OABC_TEST_PROBE_LATE_FILE = previousLate;
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid); } catch { /* process already terminated */ }
      }
    }
    await cleanupSuiteTempDir(base);
  }
});

test('swap helper resolution checks standard target paths and rejects unsafe candidates', async () => {
  const auto = resolveOabcSwapHelperPath({ OABC_ENABLE_P3_LOCAL: '1' } as NodeJS.ProcessEnv);
  if (auto.ok) {
    // A compiled debug/release helper may legitimately exist in the checkout.
    assert.equal(auto.source, 'auto');
    assert.match(auto.path, /[\\/]src-tauri[\\/]target[\\/](?:release|debug)[\\/]orca-console(?:\.exe)?$/i);
    assert.ok(auto.checked.some((entry) => entry.endsWith(path.join('src-tauri', 'target', 'release', 'orca-console.exe'))));
    assert.ok(auto.checked.some((entry) => entry.endsWith(path.join('src-tauri', 'target', 'debug', 'orca-console.exe'))));
  } else {
    assert.equal(auto.reason, 'helper-missing');
    assert.ok(auto.checked.some((entry) => entry.endsWith(path.join('src-tauri', 'target', 'release', 'orca-console.exe'))));
    assert.ok(auto.checked.some((entry) => entry.endsWith(path.join('src-tauri', 'target', 'debug', 'orca-console.exe'))));
  }
  const explicitMissing = resolveOabcSwapHelperPath({
    ORCA_CONSOLE_OABC_SWAP_HELPER: path.resolve('missing-swap-helper.exe'),
  } as NodeJS.ProcessEnv);
  assert.equal(explicitMissing.ok, false);
  if (!explicitMissing.ok) assert.equal(explicitMissing.reason, 'helper-missing');

  const base = await createSuiteTempDir('oabc-helper-resolve-');
  try {
    const helperPath = path.join(base, process.platform === 'win32' ? 'orca-console.exe' : 'orca-console');
    writeFileSync(helperPath, 'MZ');
    const resolved = resolveOabcSwapHelperPath({ ORCA_CONSOLE_OABC_SWAP_HELPER: helperPath } as NodeJS.ProcessEnv);
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    if (resolved.ok) assert.equal(resolved.path, helperPath);
    const notExecutableViaPreflight = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: { ORCA_CONSOLE_OABC_SWAP_HELPER: helperPath } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(notExecutableViaPreflight.ok, false, JSON.stringify(notExecutableViaPreflight));
    if (!notExecutableViaPreflight.ok) assert.equal(notExecutableViaPreflight.reason, 'helper-unverified');
    const directory = resolveOabcSwapHelperPath({ ORCA_CONSOLE_OABC_SWAP_HELPER: base } as NodeJS.ProcessEnv);
    assert.equal(directory.ok, false);
    if (!directory.ok) assert.equal(directory.reason, 'helper-unsafe');
    if (process.platform === 'win32') {
      const wrongExtension = path.join(base, 'helper.txt');
      writeFileSync(wrongExtension, 'not executable');
      const notRunnable = resolveOabcSwapHelperPath({ ORCA_CONSOLE_OABC_SWAP_HELPER: wrongExtension } as NodeJS.ProcessEnv);
      assert.equal(notRunnable.ok, false);
      if (!notRunnable.ok) assert.equal(notRunnable.reason, 'helper-not-runnable');
    }
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('auto-resolution ignores a swap helper placed only in process.cwd()', async (t) => {
  const base = await createSuiteTempDir('oabc-helper-cwd-');
  const previousCwd = process.cwd();
  try {
    const cwdHelperDir = path.join(base, 'src-tauri', 'target', 'debug');
    mkdirSync(cwdHelperDir, { recursive: true });
    const cwdHelper = path.join(cwdHelperDir, process.platform === 'win32' ? 'orca-console.exe' : 'orca-console');
    writeFileSync(cwdHelper, 'MZ');
    process.chdir(base);
    const auto = resolveOabcSwapHelperPath({ OABC_ENABLE_P3_LOCAL: '1' } as NodeJS.ProcessEnv);
    if (auto.ok) {
      assert.equal(auto.source, 'auto');
      assert.equal(
        auto.path.toLowerCase().startsWith(base.toLowerCase()),
        false,
        'auto-resolution must never select a helper from process.cwd()',
      );
    } else {
      assert.equal(auto.reason, 'helper-missing');
    }
    assert.equal(auto.checked.some((entry) => entry.toLowerCase().startsWith(base.toLowerCase())), false);
  } finally {
    process.chdir(previousCwd);
    await cleanupSuiteTempDir(base);
  }
});

test('swap helper pin verification accepts matching env and manifest pins and fails closed otherwise', async () => {
  const base = await createSuiteTempDir('oabc-helper-pin-');
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const helper = path.join(base, helperName);
    writeFileSync(helper, 'MZ synthetic helper bytes');
    const sha256 = sha256Hex(readFileSync(helper));
    const wrong = '0'.repeat(64);

    const envMatch = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_ENV]: sha256,
    } as NodeJS.ProcessEnv);
    assert.equal(envMatch.ok, true);
    if (envMatch.ok) assert.equal(envMatch.sha256, sha256);

    const envMismatch = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_ENV]: wrong,
    } as NodeJS.ProcessEnv);
    assert.equal(envMismatch.ok, false);

    const envMalformed = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_ENV]: 'not-a-sha256',
    } as NodeJS.ProcessEnv);
    assert.equal(envMalformed.ok, false);

    const missingManifest = path.join(base, 'missing-pin.json');
    const missingPin = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: missingManifest,
    } as NodeJS.ProcessEnv);
    assert.equal(missingPin.ok, false);

    const manifestPath = path.join(base, 'oabc-swap-helper-pin.json');
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, helpers: [{ name: helperName, sha256 }] }));
    const manifestMatch = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(manifestMatch.ok, true);
    if (manifestMatch.ok) assert.equal(manifestMatch.sha256, sha256);

    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, helpers: [{ name: helperName, sha256: wrong }] }));
    const manifestMismatch = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(manifestMismatch.ok, false);

    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, helpers: [{ name: 'other.exe', sha256 }] }));
    const manifestWrongName = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(manifestWrongName.ok, false);

    writeFileSync(manifestPath, '{malformed');
    const manifestMalformed = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(manifestMalformed.ok, false);

    // Duplicate basename entries are rejected fail-closed even when one entry matches.
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      helpers: [
        { name: helperName, sha256: wrong },
        { name: helperName, sha256 },
      ],
    }));
    const manifestDuplicate = verifyOabcSwapHelperPin(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(manifestDuplicate.ok, false);
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('swap helper preflight requires a matching pin before protocol probe', async (t) => {
  const helper = await getProtocolHelperPath();
  if (!helper) return t.skip('no rustc available to build the protocol helper fixture');
  const base = await createSuiteTempDir('oabc-helper-preflight-pin-');
  try {
    const sha256 = sha256Hex(readFileSync(helper));
    const matched = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: {
        ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
        [OABC_SWAP_HELPER_PIN_ENV]: sha256,
      } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(matched.ok, true, JSON.stringify(matched));
    if (matched.ok) assert.equal(matched.prepared?.path, helper);

    const manifestPath = path.join(base, 'oabc-swap-helper-pin.json');
    writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      helpers: [{ name: path.basename(helper), sha256 }],
    }));
    const manifestMatched = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: {
        ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
        [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
      } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(manifestMatched.ok, true, JSON.stringify(manifestMatched));

    const mismatched = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: {
        ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
        [OABC_SWAP_HELPER_PIN_ENV]: 'f'.repeat(64),
      } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(mismatched.ok, false, JSON.stringify(mismatched));
    if (!mismatched.ok) {
      assert.equal(mismatched.code, 'SWAP_HELPER_UNAVAILABLE');
      assert.equal(mismatched.reason, 'helper-unverified');
    }

    const unpinned = await preflightOabcSwapHelper({
      runner: runOabcSwapHelper,
      env: {
        ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
        [OABC_SWAP_HELPER_PIN_FILE_ENV]: path.join(base, 'missing-pin.json'),
      } as NodeJS.ProcessEnv,
      homeRoot: base,
    });
    assert.equal(unpinned.ok, false, JSON.stringify(unpinned));
    if (!unpinned.ok) {
      assert.equal(unpinned.code, 'SWAP_HELPER_UNAVAILABLE');
      assert.equal(unpinned.reason, 'helper-unverified');
    }
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('optional protected-install check fails closed for writable temp helper and invalid flag values', async () => {
  const base = await createSuiteTempDir('oabc-helper-protected-');
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const helper = path.join(base, helperName);
    writeFileSync(helper, 'MZ synthetic helper bytes');
    if (process.platform !== 'win32') fs.chmodSync(helper, 0o755);
    const sha256 = sha256Hex(readFileSync(helper));
    const baseEnv = {
      ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
      [OABC_SWAP_HELPER_PIN_ENV]: sha256,
    } as NodeJS.ProcessEnv;
    const unchecked = selectVerifiedOabcSwapHelperCandidate([helper], baseEnv);
    assert.equal(unchecked.ok, true, JSON.stringify(unchecked));
    for (const flag of ['1', 'true']) {
      const env = { ...baseEnv, [OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL_ENV]: flag } as NodeJS.ProcessEnv;
      const strict = selectVerifiedOabcSwapHelperCandidate([helper], env);
      assert.equal(strict.ok, false, JSON.stringify(strict));
      if (!strict.ok) assert.equal(strict.reason, 'helper-unsafe', flag);
      const preflight = await preflightOabcSwapHelper({
        runner: runOabcSwapHelper,
        env,
        homeRoot: base,
      });
      assert.equal(preflight.ok, false, JSON.stringify(preflight));
      if (!preflight.ok) {
        assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
        assert.equal(preflight.reason, 'helper-unsafe', flag);
      }
    }
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('protected-install Windows probe evaluation checks token groups, privileged owners and every ancestor', () => {
  const userSid = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
  const domainUsersGroupSid = 'S-1-5-21-1111111111-2222222222-3333333333-513';
  const perfLogGroupSid = 'S-1-5-32-559';
  const systemSid = 'S-1-5-18';
  const adminsGroupSid = 'S-1-5-32-544';
  const trustedInstallerSid = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';
  const groupSids = [userSid, 'S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4', domainUsersGroupSid, perfLogGroupSid];
  const readOnly = [
    { sid: systemSid, allow: true, inheritOnly: false, rights: 0x1f01ffn },
    { sid: adminsGroupSid, allow: true, inheritOnly: false, rights: 0x1f01ffn },
    { sid: 'S-1-5-32-545', allow: true, inheritOnly: false, rights: 0x1200a9n },
  ];
  const safeRecord = (ownerSid = trustedInstallerSid) => ({ ok: true as const, ownerSid, aces: readOnly });
  const kinds5 = ['file', 'directory', 'directory', 'directory', 'directory'] as const;
  const safeChain = () => [safeRecord(), safeRecord(), safeRecord(), safeRecord(), safeRecord()];

  // Verified protected install: privileged owners, read-only ACEs on every path.
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({ userSid, groupSids, paths: safeChain() }, kinds5),
    true,
  );
  // An inheritable (inherit-only) ACE does not apply to the object itself.
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({
      userSid,
      groupSids,
      paths: [
        { ok: true, ownerSid: trustedInstallerSid, aces: [{ sid: perfLogGroupSid, allow: true, inheritOnly: true, rights: 0x2n }] },
        ...safeChain().slice(1),
      ],
    }, kinds5),
    true,
  );

  // Non-privileged owner (neither privileged OS SID nor current user) fails closed.
  const nonPrivilegedOwnerChain = safeChain();
  nonPrivilegedOwnerChain[0] = safeRecord(domainUsersGroupSid) as typeof nonPrivilegedOwnerChain[0];
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({ userSid, groupSids, paths: nonPrivilegedOwnerChain }, kinds5),
    false,
  );
  // Current-user owner fails closed.
  const userOwnedChain = safeChain();
  userOwnedChain[2] = safeRecord(userSid) as typeof userOwnedChain[2];
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({ userSid, groupSids, paths: userOwnedChain }, kinds5),
    false,
  );
  // Owner that is an enabled token group (e.g. elevated Administrators) fails closed.
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({
      userSid,
      groupSids: [...groupSids, adminsGroupSid],
      paths: safeChain(),
    }, kinds5),
    false,
  );

  // Token-group ACL: a group in the current token (not in the broad list) has Allow write.
  const tokenGroupAclChain = safeChain();
  tokenGroupAclChain[0] = {
    ok: true,
    ownerSid: trustedInstallerSid,
    aces: [...readOnly, { sid: perfLogGroupSid, allow: true, inheritOnly: false, rights: 0x2n }],
  } as typeof tokenGroupAclChain[0];
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({ userSid, groupSids, paths: tokenGroupAclChain }, kinds5),
    false,
  );

  // Writable ancestor beyond the immediate parent fails closed.
  const writableAncestorChain = safeChain();
  writableAncestorChain[3] = {
    ok: true,
    ownerSid: trustedInstallerSid,
    aces: [...readOnly, { sid: domainUsersGroupSid, allow: true, inheritOnly: false, rights: 0x40n }],
  } as typeof writableAncestorChain[3];
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({ userSid, groupSids, paths: writableAncestorChain }, kinds5),
    false,
  );
  // Directory-only AppendData/AddSubdirectory (0x4) on the volume root alone is not a replacement right.
  const rootAppendOnlyChain = safeChain();
  rootAppendOnlyChain[4] = {
    ok: true,
    ownerSid: trustedInstallerSid,
    aces: [...readOnly, { sid: 'S-1-5-11', allow: true, inheritOnly: false, rights: 0x4n }],
  } as typeof rootAppendOnlyChain[4];
  assert.equal(
    evaluateOabcWindowsProtectedInstallProbe({ userSid, groupSids, paths: rootAppendOnlyChain }, kinds5),
    true,
  );

  // Probe parser accepts a well-formed transcript and fails closed on malformed records.
  const transcript = [
    `IDENTITY|${userSid}|${groupSids.join(',')}`,
    `PATH|0|OK|${trustedInstallerSid}`,
    `ACE|0|1|0|2032127|${systemSid}`,
    'PATH|1|OK|S-1-5-18',
    'PATH|2|ERR',
  ].join('\n');
  const parsed = parseOabcWindowsAclProbeOutput(transcript, 3);
  assert.notEqual(parsed, null);
  if (parsed) {
    assert.equal(parsed.userSid, userSid);
    assert.deepEqual(parsed.groupSids, groupSids);
    assert.equal(parsed.paths.length, 3);
    assert.equal(evaluateOabcWindowsProtectedInstallProbe(parsed, ['file', 'directory', 'directory']), false);
  }
  assert.equal(parseOabcWindowsAclProbeOutput(transcript.replace('PATH|2|ERR', ''), 3), null);
  assert.equal(parseOabcWindowsAclProbeOutput(`${transcript}\nACE|9|1|0|2|${systemSid}`, 3), null);
  assert.equal(parseOabcWindowsAclProbeOutput('IDENTITY|not-a-sid|S-1-5-11', 1), null);
});

test('ACL probe script restricts PSModulePath to system modules and module-qualifies every cmdlet', () => {
  const script = buildOabcWindowsAclProbeScript();
  const modulePathAssignment = '$env:PSModulePath = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\Modules;$env:SystemRoot\\System32"';
  const assignmentIndex = script.indexOf(modulePathAssignment);
  assert.ok(assignmentIndex >= 0, 'ACL probe must assign a fixed system-only PSModulePath');
  assert.equal(script.split(modulePathAssignment).length - 1, 1, 'ACL probe must set PSModulePath once');
  for (const cmdlet of [
    'Microsoft.PowerShell.Utility\\ConvertFrom-Json',
    'Microsoft.PowerShell.Utility\\Write-Output',
    'Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $p',
  ]) {
    const index = script.indexOf(cmdlet, assignmentIndex);
    assert.ok(index > assignmentIndex, `expected ${cmdlet} after the PSModulePath assignment`);
  }
  const unqualified = /(^|[^\\A-Za-z0-9_-])(?:ConvertFrom-Json|Write-Output|Get-Acl)\b/;
  assert.equal(unqualified.test(script), false, 'ACL probe must not call an unqualified cmdlet');
  const unqualifiedAtStart = /(?:^|[;\s])(?:Microsoft\.PowerShell\.[A-Za-z]+\\)?(?:Get-Acl|ConvertFrom-Json|Write-Output)\b/g;
  const calls = script.match(unqualifiedAtStart) ?? [];
  assert.ok(calls.length > 0, 'ACL probe must invoke its expected cmdlets');
  for (const call of calls) {
    assert.match(call, /Microsoft\.PowerShell\.(?:Utility|Security)\\/, `unqualified cmdlet invocation: ${call}`);
  }
});

test('optional protected-install check accepts a verified protected Windows system path', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows ACL probe only');
  const systemRoot = process.env.SystemRoot;
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:[\\/]/.test(systemRoot)) {
    return t.skip('no drive-qualified SystemRoot for the protected Windows path fixture');
  }
  const helper = path.win32.join(systemRoot, 'System32', 'cmd.exe');
  let sha256: string;
  try {
    sha256 = sha256Hex(readFileSync(helper));
  } catch {
    return t.skip('System32 cmd.exe is not readable on this machine');
  }
  const env = {
    ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
    [OABC_SWAP_HELPER_PIN_ENV]: sha256,
    [OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL_ENV]: '1',
  } as NodeJS.ProcessEnv;
  const selected = selectVerifiedOabcSwapHelperCandidate([helper], env);
  assert.equal(selected.ok, true, JSON.stringify(selected));
  if (selected.ok) assert.equal(selected.path.toLowerCase(), helper.toLowerCase());
});

test('protected-install path collection walks every helper and manifest ancestor', async () => {
  const base = await createSuiteTempDir('oabc-helper-ancestors-');
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const helper = path.join(base, 'level1', 'level2', 'level3', helperName);
    mkdirSync(path.dirname(helper), { recursive: true });
    writeFileSync(helper, 'MZ synthetic helper bytes');
    const keyOf = (entryPath: string): string => (
      process.platform === 'win32' ? path.resolve(entryPath).toLowerCase() : path.resolve(entryPath)
    );
    const expectedHelperChain: string[] = [];
    for (let current = path.resolve(helper); ; current = path.dirname(current)) {
      expectedHelperChain.push(current);
      if (path.dirname(current) === current) break;
    }
    const withEnvPin = collectOabcProtectedInstallEntries(helper, {
      [OABC_SWAP_HELPER_PIN_ENV]: sha256Hex(readFileSync(helper)),
    } as NodeJS.ProcessEnv);
    const pinKeys = new Set(withEnvPin.map((entry) => keyOf(entry.path)));
    for (const ancestor of expectedHelperChain) assert.equal(pinKeys.has(keyOf(ancestor)), true, ancestor);
    assert.equal(withEnvPin[0].kind, 'file');
    assert.equal(withEnvPin[1].kind, 'directory');
    assert.equal(withEnvPin.some((entry) => entry.path.endsWith('oabc-swap-helper-pin.json')), false);

    const manifest = path.join(base, 'manifest-dir', 'nested', 'oabc-swap-helper-pin.json');
    const withManifest = collectOabcProtectedInstallEntries(helper, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifest,
    } as NodeJS.ProcessEnv);
    const manifestKeys = new Set(withManifest.map((entry) => keyOf(entry.path)));
    for (const ancestor of expectedHelperChain) assert.equal(manifestKeys.has(keyOf(ancestor)), true, ancestor);
    for (let current = path.resolve(manifest); ; current = path.dirname(current)) {
      assert.equal(manifestKeys.has(keyOf(current)), true, current);
      if (path.dirname(current) === current) break;
    }

    // Strict mode rejects the writable temp chain including higher ancestors.
    const helperSha = sha256Hex(readFileSync(helper));
    const strict = selectVerifiedOabcSwapHelperCandidate([helper], {
      ORCA_CONSOLE_OABC_SWAP_HELPER: helper,
      [OABC_SWAP_HELPER_PIN_ENV]: helperSha,
      [OABC_SWAP_HELPER_REQUIRE_PROTECTED_INSTALL_ENV]: '1',
    } as NodeJS.ProcessEnv);
    assert.equal(strict.ok, false, JSON.stringify(strict));
    if (!strict.ok) assert.equal(strict.reason, 'helper-unsafe');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('mismatched swap helper hash fails closed before checkpoint marker or prepared transaction', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-pin-mismatch-');
  const helperBase = await createSuiteTempDir('oabc-helper-pin-tx-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousPin = process.env[OABC_SWAP_HELPER_PIN_ENV];
  const previousPinFile = process.env[OABC_SWAP_HELPER_PIN_FILE_ENV];
  try {
    const helper = path.join(helperBase, process.platform === 'win32' ? 'orca-console.exe' : 'orca-console');
    writeFileSync(helper, 'MZ synthetic helper bytes');
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = helper;
    process.env[OABC_SWAP_HELPER_PIN_ENV] = '0'.repeat(64);
    delete process.env[OABC_SWAP_HELPER_PIN_FILE_ENV];

    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-pin1', ['SOUL.md']);
      const preflight = await preflightOabcSwapHelper({ runner: runOabcSwapHelper, homeRoot: fixture.home });
      assert.equal(preflight.ok, false, JSON.stringify(preflight));
      if (!preflight.ok) {
        assert.equal(preflight.code, 'SWAP_HELPER_UNAVAILABLE');
        assert.equal(preflight.reason, 'helper-unverified');
      }
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul'))],
        runner: runOabcSwapHelper,
      });
      assert.equal(outcome.code, 'helper-unavailable', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'helper-unverified');
      assert.equal(outcome.marker, null);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);

      const preparedOutcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul'))],
        runner: runOabcSwapHelper,
        preparedHelper: { path: helper, source: 'env' },
      });
      assert.equal(preparedOutcome.code, 'helper-unavailable', JSON.stringify(preparedOutcome));
      assert.equal(preparedOutcome.reason, 'helper-unverified');
      assert.equal(preparedOutcome.marker, null);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
    });
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousPin === undefined) delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_ENV] = previousPin;
    if (previousPinFile === undefined) delete process.env[OABC_SWAP_HELPER_PIN_FILE_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_FILE_ENV] = previousPinFile;
    await cleanupSuiteTempDir(helperBase);
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('local P3 auto-resolution skips an unpinned or mismatched release candidate and chooses pinned debug', async () => {
  const base = await createSuiteTempDir('oabc-helper-auto-select-');
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const releaseHelper = path.join(base, 'src-tauri', 'target', 'release', helperName);
    const debugHelper = path.join(base, 'src-tauri', 'target', 'debug', helperName);
    mkdirSync(path.dirname(releaseHelper), { recursive: true });
    mkdirSync(path.dirname(debugHelper), { recursive: true });
    writeFileSync(releaseHelper, 'MZ stale release helper');
    writeFileSync(debugHelper, 'MZ pinned debug helper');
    if (process.platform !== 'win32') {
      fs.chmodSync(releaseHelper, 0o755);
      fs.chmodSync(debugHelper, 0o755);
    }
    const releaseSha = sha256Hex('MZ stale release helper');
    const debugSha = sha256Hex('MZ pinned debug helper');
    const candidates = [releaseHelper, debugHelper];
    const manifestPath = path.join(base, 'oabc-swap-helper-pin.json');
    const writePins = (helpers: readonly { name: string; sha256: string }[]): void => {
      writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, helpers }));
    };

    // Release exists and passes path trust, but its bytes are unpinned; debug matches the manifest pin.
    writePins([{ name: helperName, sha256: debugSha }]);
    const manifestSelected = selectVerifiedOabcSwapHelperCandidate(candidates, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(manifestSelected.ok, true, JSON.stringify(manifestSelected));
    if (manifestSelected.ok) {
      assert.equal(manifestSelected.source, 'auto');
      assert.equal(manifestSelected.path.toLowerCase(), debugHelper.toLowerCase());
    }

    // Release mismatches the explicit pin; debug still matches and is selected.
    const envSelected = selectVerifiedOabcSwapHelperCandidate(candidates, {
      [OABC_SWAP_HELPER_PIN_ENV]: debugSha,
    } as NodeJS.ProcessEnv);
    assert.equal(envSelected.ok, true, JSON.stringify(envSelected));
    if (envSelected.ok) assert.equal(envSelected.path.toLowerCase(), debugHelper.toLowerCase());

    // A matching release pin keeps release first.
    writePins([{ name: helperName, sha256: releaseSha }]);
    const releaseSelected = selectVerifiedOabcSwapHelperCandidate(candidates, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(releaseSelected.ok, true, JSON.stringify(releaseSelected));
    if (releaseSelected.ok) assert.equal(releaseSelected.path.toLowerCase(), releaseHelper.toLowerCase());

    // No candidate passes both path trust and pin verification: fail closed with helper-unverified.
    writePins([]);
    const noneSelected = selectVerifiedOabcSwapHelperCandidate(candidates, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(noneSelected.ok, false, JSON.stringify(noneSelected));
    if (!noneSelected.ok) assert.equal(noneSelected.reason, 'helper-unverified');

    writePins([{ name: helperName, sha256: 'f'.repeat(64) }]);
    const mismatchSelected = selectVerifiedOabcSwapHelperCandidate(candidates, {
      [OABC_SWAP_HELPER_PIN_FILE_ENV]: manifestPath,
    } as NodeJS.ProcessEnv);
    assert.equal(mismatchSelected.ok, false, JSON.stringify(mismatchSelected));
    if (!mismatchSelected.ok) assert.equal(mismatchSelected.reason, 'helper-unverified');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('prepared transaction re-verifies full ancestor policy and refuses a redirected helper', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-prepared-reparse-');
  const helperBase = await createSuiteTempDir('oabc-helper-prepared-link-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousPin = process.env[OABC_SWAP_HELPER_PIN_ENV];
  const previousPinFile = process.env[OABC_SWAP_HELPER_PIN_FILE_ENV];
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const realDir = path.join(helperBase, 'real');
    mkdirSync(realDir, { recursive: true });
    const realHelper = path.join(realDir, helperName);
    writeFileSync(realHelper, 'MZ synthetic helper bytes');
    if (process.platform !== 'win32') fs.chmodSync(realHelper, 0o755);
    const linkedDir = path.join(helperBase, 'linked');
    try {
      fs.symlinkSync(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      return;
    }
    const linkedHelper = path.join(linkedDir, helperName);
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = linkedHelper;
    process.env[OABC_SWAP_HELPER_PIN_ENV] = sha256Hex(readFileSync(realHelper));
    delete process.env[OABC_SWAP_HELPER_PIN_FILE_ENV];
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-link1', ['SOUL.md']);
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes: [changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul'))],
        runner: runOabcSwapHelper,
        preparedHelper: { path: linkedHelper, source: 'env' },
      });
      assert.equal(outcome.code, 'helper-unavailable', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'helper-unsafe');
      assert.equal(outcome.marker, null);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'old soul');
    });
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousPin === undefined) delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_ENV] = previousPin;
    if (previousPinFile === undefined) delete process.env[OABC_SWAP_HELPER_PIN_FILE_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_FILE_ENV] = previousPinFile;
    await cleanupSuiteTempDir(helperBase);
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('swap-helper pin script hashes from fd, rejects duplicates/redirects, and publishes atomically', async () => {
  const base = await createSuiteTempDir('oabc-helper-pin-script-');
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const helper = path.join(base, helperName);
    writeFileSync(helper, 'MZ helper v1');
    if (process.platform !== 'win32') fs.chmodSync(helper, 0o755);
    const manifest = path.join(base, 'oabc-swap-helper-pin.json');
    const script = path.resolve(__dirname, '..', 'scripts', 'oabc-swap-helper-pin.mjs');
    const run = (args: readonly string[]): string => execFileSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const expectFailure = (args: readonly string[], pattern: RegExp): void => {
      assert.throws(() => run(args), (error: unknown) => {
        const stderr = String((error as { stderr?: unknown }).stderr ?? '');
        assert.match(stderr, pattern);
        return true;
      });
    };

    const updated = run([helper, '--manifest', manifest]);
    const helperShaV1 = sha256Hex(readFileSync(helper));
    assert.match(updated, new RegExp(`OABC_SWAP_HELPER_PIN_UPDATED name=.* sha256=${helperShaV1} entries=1`));
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), {
      schemaVersion: 1,
      helpers: [{ name: helperName, sha256: helperShaV1 }],
    });
    assert.deepEqual(readdirSync(base).filter((name) => name.endsWith('.tmp') || name.endsWith('.lock')), []);
    assert.match(run([helper, '--manifest', manifest, '--check']), /OABC_SWAP_HELPER_PIN_OK/);

    writeFileSync(helper, 'MZ helper v2');
    if (process.platform !== 'win32') fs.chmodSync(helper, 0o755);
    expectFailure([helper, '--manifest', manifest, '--check'], /pin mismatch/);
    const updatedAgain = run([helper, '--manifest', manifest]);
    const helperShaV2 = sha256Hex(readFileSync(helper));
    assert.match(updatedAgain, new RegExp(`sha256=${helperShaV2} entries=1`));
    const afterUpdate = JSON.parse(readFileSync(manifest, 'utf8')) as { helpers: unknown[] };
    assert.equal(afterUpdate.helpers.length, 1, 'update replaces the existing basename entry');

    writeFileSync(manifest, JSON.stringify({
      schemaVersion: 1,
      helpers: [
        { name: helperName, sha256: helperShaV2 },
        { name: helperName, sha256: helperShaV2 },
      ],
    }));
    expectFailure([helper, '--manifest', manifest, '--check'], /duplicate/);

    // Redirected destination manifest directory is refused and publishes nothing.
    const realManifestDir = path.join(base, 'real-manifest-dir');
    mkdirSync(realManifestDir, { recursive: true });
    const linkedManifestDir = path.join(base, 'linked-manifest-dir');
    fs.symlinkSync(realManifestDir, linkedManifestDir, process.platform === 'win32' ? 'junction' : 'dir');
    expectFailure(
      [helper, '--manifest', path.join(linkedManifestDir, 'pin.json')],
      /redirect|symlink|real directory/i,
    );
    assert.equal(existsSync(path.join(realManifestDir, 'pin.json')), false);

    // Redirected helper path is refused.
    const realHelperDir = path.join(base, 'real-helper-dir');
    mkdirSync(realHelperDir, { recursive: true });
    const realHelper = path.join(realHelperDir, helperName);
    writeFileSync(realHelper, 'MZ redirected helper');
    if (process.platform !== 'win32') fs.chmodSync(realHelper, 0o755);
    const linkedHelperDir = path.join(base, 'linked-helper-dir');
    fs.symlinkSync(realHelperDir, linkedHelperDir, process.platform === 'win32' ? 'junction' : 'dir');
    expectFailure(
      [path.join(linkedHelperDir, helperName), '--manifest', manifest],
      /helper executable/,
    );

    // A symlinked manifest file itself is refused when the platform can create file symlinks.
    const targetManifest = path.join(realManifestDir, 'target-pin.json');
    writeFileSync(targetManifest, JSON.stringify({ schemaVersion: 1, helpers: [] }));
    const linkedManifestFile = path.join(base, 'linked-pin.json');
    try {
      fs.symlinkSync(targetManifest, linkedManifestFile, 'file');
      expectFailure([helper, '--manifest', linkedManifestFile], /pin manifest/);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('swap-helper pin script refuses a concurrent publisher while the per-manifest writer lock is held', async () => {
  const base = await createSuiteTempDir('oabc-helper-pin-lock-');
  try {
    const helperName = process.platform === 'win32' ? 'orca-console.exe' : 'orca-console';
    const helper = path.join(base, helperName);
    writeFileSync(helper, 'MZ helper v1');
    if (process.platform !== 'win32') fs.chmodSync(helper, 0o755);
    const manifest = path.join(base, 'oabc-swap-helper-pin.json');
    const script = path.resolve(__dirname, '..', 'scripts', 'oabc-swap-helper-pin.mjs');
    const lockedOriginal = JSON.stringify({ schemaVersion: 1, helpers: [] });
    writeFileSync(manifest, lockedOriginal);
    const lockPath = `${manifest}.lock`;
    writeFileSync(lockPath, 'held by another publisher');
    assert.throws(() => execFileSync(process.execPath, [script, helper, '--manifest', manifest], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }), (error: unknown) => {
      const stderr = String((error as { stderr?: unknown }).stderr ?? '');
      assert.match(stderr, /locked by another publisher/);
      return true;
    });
    assert.equal(readFileSync(manifest, 'utf8'), lockedOriginal);
    assert.equal(existsSync(lockPath), true, 'a lock held by another publisher must not be removed');

    fs.unlinkSync(lockPath);
    const afterUnlock = execFileSync(process.execPath, [script, helper, '--manifest', manifest], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.match(afterUnlock, /OABC_SWAP_HELPER_PIN_UPDATED/);
    assert.equal(existsSync(lockPath), false, 'a successful publisher removes its own lock');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('keep clears readable and unreadable markers, leaves files and siblings, and retains notice on I/O error', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-keep-');
  try {
    const dataDir = path.join(base, 'data');
    const home = path.join(base, 'home');
    mkdirSync(path.join(home, '.oabc-kept', 'checkpoint-keep1', 'f0'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(home, 'SOUL.md'), 'as is');
    writeFileSync(path.join(home, '.oabc-kept', 'checkpoint-keep1', 'f0', `1700000000000-${UUID_A}.part`), 'kept');
    const written = await writeOabcMarker(dataDir, BOT_ID, { backupId: 'checkpoint-keep1', manifestSha256: SHA_A });
    assert.equal(written.ok, true);
    const kept = await keepOabcInterruptedWrite({ dataDir, botId: BOT_ID });
    assert.deepEqual(kept, { ok: true, code: 'done', marker: null, text: OABC_WRITE_UNTOUCHED_TEXT });
    assert.equal((await readOabcMarker(dataDir, BOT_ID)).status, 'absent');
    assert.equal(readFileSync(path.join(home, 'SOUL.md'), 'utf8'), 'as is');
    assert.equal(readFileSync(path.join(home, '.oabc-kept', 'checkpoint-keep1', 'f0', `1700000000000-${UUID_A}.part`), 'utf8'), 'kept');

    const markerPath = path.join(dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
    mkdirSync(path.dirname(markerPath), { recursive: true });
    writeFileSync(markerPath, '{unreadable marker');
    assert.equal((await readOabcMarker(dataDir, BOT_ID)).status, 'invalid');
    const keptUnreadable = await keepOabcInterruptedWrite({ dataDir, botId: BOT_ID });
    assert.equal(keptUnreadable.ok, true);
    assert.equal(existsSync(markerPath), false);

    writeFileSync(markerPath, JSON.stringify({ v: 1, before: `checkpoint-keep1:${SHA_A}` }));
    const failed = await keepOabcInterruptedWrite({
      dataDir,
      botId: BOT_ID,
      hooks: {
        beforeMarkerUnlink: () => {
          throw new Error('simulated keep unlink failure');
        },
      },
    });
    assert.equal(failed.ok, false);
    if (failed.ok) return;
    assert.equal(failed.code, 'marker-removal-failed');
    assert.deepEqual(failed.marker, { v: 1, before: `checkpoint-keep1:${SHA_A}` });
    assert.equal(failed.text, OABC_WRITE_INTERRUPTED_TEXT);
    assert.equal(existsSync(markerPath), true);
    assert.equal(readFileSync(path.join(home, 'SOUL.md'), 'utf8'), 'as is');
    assert.equal((await keepOabcInterruptedWrite({ dataDir, botId: BOT_ID })).ok, true);
    assert.equal((await readOabcMarker(dataDir, BOT_ID)).status, 'absent');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('restore-first on an empty data folder creates oabc-write and leaves the rules store seedable', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-empty-dir-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    const { seedRulesStore } = await import('./oabc-rules-store');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-new5', ['SOUL.md']);
      const markerWrite = await writeOabcMarker(fixture.dataDir, BOT_ID, checkpoint);
      assert.equal(markerWrite.ok, true);
      assert.equal(existsSync(path.join(fixture.dataDir, 'oabc-write')), true);
      assert.equal(existsSync(path.join(fixture.dataDir, 'rules')), false);
    });
    const seeded = await seedRulesStore({ dataDir: fixture.dataDir });
    assert.equal(seeded.catalogSha256.length, 64);
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('missing or damaged rules store does not block keep', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-keep-rules-');
  try {
    const dataDir = path.join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    const written = await writeOabcMarker(dataDir, BOT_ID, { backupId: 'checkpoint-keep2', manifestSha256: SHA_B });
    assert.equal(written.ok, true);
    mkdirSync(path.join(dataDir, 'rules'), { recursive: true });
    writeFileSync(path.join(dataDir, 'rules', 'defaults-manifest.json'), '{damaged');
    const kept = await keepOabcInterruptedWrite({ dataDir, botId: BOT_ID });
    assert.equal(kept.ok, true);
    assert.equal((await readOabcMarker(dataDir, BOT_ID)).status, 'absent');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

test('final proof detects forward stage or kept layout changes and reports all candidate names', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-final-layout-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-final-layout', ['memory/first.md', 'SOUL.md']);
      let uuidCount = 0;
      const nextUuid = (): string => `00000000-0000-4000-8000-${String((uuidCount += 1)).padStart(12, '0')}`;
      const firstStage = `memory/.oabc-swap-stage-00000000-0000-4000-8000-000000000001.part`;
      const firstKept = `.oabc-kept/${checkpoint.backupId}/m0/${'1700000000000'}-00000000-0000-4000-8000-000000000002.part`;
      const changes = [
        changeFor(fixture.home, checkpoint, 'memory/first.md', 'write', Buffer.from('first new')),
        changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul')),
      ];
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes,
        now: () => ORIGINAL_TIME,
        uuid: nextUuid,
        runner: realRunner,
        hooks: {
          beforeHelperCall: (info) => {
            if (!info.reverse && info.path === 'SOUL.md') {
              writeFileSync(path.join(fixture.home, ...firstStage.split('/')), 'late stage');
              mkdirSync(path.dirname(path.join(fixture.home, ...firstKept.split('/'))), { recursive: true });
              writeFileSync(path.join(fixture.home, ...firstKept.split('/')), 'late kept');
            }
          },
        },
      });
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'final-verification-failed');
      for (const name of ['memory/first.md', 'SOUL.md', firstStage, firstKept]) {
        assert.ok(outcome.locations.includes(name), `missing location ${name} in ${JSON.stringify(outcome.locations)}`);
      }
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('rollback proof checks same-byte identity after reversal and reports all candidate names', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-rollback-identity-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    writeFileSync(path.join(fixture.home, 'notes.md'), 'old notes');
    writeFileSync(path.join(fixture.home, 'later.md'), 'old later');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-rollback-id', ['SOUL.md', 'notes.md', 'later.md']);
      let uuidCount = 0;
      const nextUuid = (): string => `00000000-0000-4000-8000-${String((uuidCount += 1)).padStart(12, '0')}`;
      const changes = [
        changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul')),
        changeFor(fixture.home, checkpoint, 'notes.md', 'write', Buffer.from('new notes')),
        changeFor(fixture.home, checkpoint, 'later.md', 'write', Buffer.from('new later')),
      ];
      const runner: OabcSwapHelperRunner = async (root, request) => {
        if (!request || request.op === 'swap' && request.target === 'later.md') {
          return { kind: 'called', raw: 0, last_error: 32 };
        }
        return realRunner(root, request);
      };
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes,
        now: () => ORIGINAL_TIME,
        uuid: nextUuid,
        runner,
        hooks: {
          beforeHelperCall: (info) => {
            if (info.reverse && info.path === 'SOUL.md') {
              const notes = path.join(fixture.home, 'notes.md');
              const temp = path.join(fixture.home, '.notes-substitute.tmp');
              writeFileSync(temp, 'old notes');
              rmSync(notes);
              renameSync(temp, notes);
            }
          },
        },
      });
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'original-layout-unproved');
      assert.ok(outcome.locations.includes('notes.md'));
      assert.ok(outcome.locations.includes('SOUL.md'));
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('B2 job lock contention returns busy without touching the marker, bot or packs', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-b2-busy-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-b2-lock', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      let contenderRan = false;
      const contender = await withOabcJobLock(fixture.dataDir, async () => {
        contenderRan = true;
        return 'should-not-run';
      });
      assert.equal(contender.ok, false);
      if (!contender.ok) {
        assert.equal(contender.busy, true);
        assert.equal(contender.code, 'LOCKED');
      }
      assert.equal(contenderRan, false);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('failed verifyChange stops without running reverse helpers and keeps the marker', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-verify-stop-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'old soul');
    writeFileSync(path.join(fixture.home, 'notes.md'), 'old notes');
    await withLocked(fixture.dataDir, async (lease) => {
      const checkpoint = await makeCheckpoint(fixture, lease, 'checkpoint-verify-stop', ['SOUL.md', 'notes.md']);
      let uuidCount = 0;
      const nextUuid = (): string => `00000000-0000-4000-8000-${String((uuidCount += 1)).padStart(12, '0')}`;
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const changes = [
        changeFor(fixture.home, checkpoint, 'SOUL.md', 'write', Buffer.from('new soul')),
        changeFor(fixture.home, checkpoint, 'notes.md', 'write', Buffer.from('new notes')),
      ];
      const outcome = await executeOabcWriteTransaction({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        markerMode: 'create',
        markerCheckpoint: checkpoint,
        changes,
        now: () => ORIGINAL_TIME,
        uuid: nextUuid,
        runner,
        verifyChange: async (_change, index) => (index === 1 ? { ok: false, reason: 'verify-failed' } : { ok: true }),
      });
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'verify-failed');
      assert.equal(helperCalls, 1);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'new soul');
      assert.equal(readFileSync(path.join(fixture.home, 'notes.md'), 'utf8'), 'old notes');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('applyOne rejects same-byte identity substitution at the destination precondition', async () => {
  const base = await createSuiteTempDir('oabc-bot-write-identity-');
  try {
    const home = path.join(base, 'home');
    mkdirSync(path.join(home, 'stage'), { recursive: true });
    const target = path.join(home, 'SOUL.md');
    writeFileSync(target, 'same bytes');
    const before = await readState(home, 'SOUL.md');
    assert.equal(before.kind, 'file');
    if (before.kind !== 'file') return;
    writeFileSync(path.join(home, '.substitute.tmp'), 'same bytes');
    rmSync(target);
    renameSync(path.join(home, '.substitute.tmp'), target);
    const after = await readState(home, 'SOUL.md');
    assert.equal(after.kind, 'file');
    if (after.kind !== 'file') return;
    assert.notEqual(after.identity, before.identity);
    assert.equal(after.sha256, before.sha256);
    writeFileSync(path.join(home, 'stage', '.oabc-swap-stage-one.part'), 'new bytes');
    let helperCalls = 0;
    const runner: OabcSwapHelperRunner = async (root, request) => {
      helperCalls += 1;
      return realRunner(root, request);
    };
    const result = await applyOne({
      root: path.resolve(home),
      kind: 'replace',
      target: 'SOUL.md',
      stage: 'stage/.oabc-swap-stage-one.part',
      kept: `.oabc-kept/${CHECKPOINT_ID}/f0/1700000000000-${UUID_A}.part`,
      payload: expectedText('new bytes'),
      oldBaseline: {
        kind: 'file',
        bytes: before.bytes,
        sha256: before.sha256,
        identity: before.identity,
      },
      runner,
    });
    assert.equal(result.decision, 'conflict');
    assert.equal(result.reason, 'precondition');
    assert.equal(helperCalls, 0);
    assert.equal(readFileSync(target, 'utf8'), 'same bytes');
  } finally {
    await cleanupSuiteTempDir(base);
  }
});

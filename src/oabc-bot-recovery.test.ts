import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './oabc-backup';
import { type BackupRootCapability } from './oabc-backup';
import { validateBackupFolder } from './oabc-backup-folder';
import {
  OABC_SWAP_HELPER_PIN_ENV,
  OABC_WRITE_DONE_TEXT,
  OABC_WRITE_HELPER_UNAVAILABLE_TEXT,
  OABC_WRITE_UNTOUCHED_TEXT,
  readOabcMarker,
  readState,
  runOabcSwapHelper,
  writeOabcMarker,
  type OabcMarker,
  type OabcSwapHelperRunner,
} from './oabc-bot-write';
import {
  createOabcFreshCheckpoint,
  executeOabcRecovery,
  verifyOabcCheckpointUnderLock,
  type OabcConfirmedDestination,
  type OabcRecoveryTarget,
  type OabcVerifiedCheckpoint,
} from './oabc-bot-recovery';
import { OABC_BUSY_TEXT, withOabcJobLock } from './oabc-write';
import { withProcessLock } from './oabc-locks';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

const CHECKPOINT_ID = 'checkpoint-0001';
const SHA_A = 'a'.repeat(64);
const BOT_ID = 'bot_fixture';
const ORIGINAL_TIME = 1_700_000_000_000;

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

let recoveryRustcAvailable: boolean | undefined;
function hasRecoveryRustc(): boolean {
  if (recoveryRustcAvailable !== undefined) return recoveryRustcAvailable;
  const probe = spawnSync('rustc', ['--version'], { stdio: 'ignore' });
  recoveryRustcAvailable = !probe.error && probe.status === 0;
  return recoveryRustcAvailable;
}

async function compileRecoveryProtocolHelper(base: string): Promise<string> {
  if (process.platform !== 'win32') throw new Error('protocol helper fixture requires Windows rustc');
  const source = path.join(base, 'swap-helper.rs');
  const exe = path.join(base, 'orca-console.exe');
  writeFileSync(source, [
    'use std::fs;',
    'use std::io::{self, Read, Write};',
    'use std::path::PathBuf;',
    'fn abs(root: &str, rel: &str) -> PathBuf { let mut p = PathBuf::from(root); for part in rel.split(\'/\') { p.push(part); } p }',
    'fn field(input: &str, name: &str) -> Option<String> { let needle = format!("\\"{}\\":\\"", name); let start = input.find(&needle)? + needle.len(); let end = input[start..].find(\'"\')? + start; Some(input[start..end].to_string()) }',
    'fn log(line: &str) { if let Ok(path) = std::env::var("OABC_TEST_HELPER_LOG") { if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) { let _ = writeln!(f, "{}", line); } } }',
    'fn reply(text: &str) { let _ = io::stdout().write_all(text.as_bytes()); let _ = io::stdout().write_all(b"\\n"); }',
    'fn main() {',
    '    let args: Vec<String> = std::env::args().collect();',
    '    let root = if args.len() == 3 && args[1] == "--oabc-file-swap" { args[2].clone() } else { String::new() };',
    '    let mut input = String::new();',
    '    let _ = io::stdin().read_to_string(&mut input);',
    '    if input.contains("__oabc_probe__") { log("probe"); reply("{\\"kind\\":\\"rejected\\",\\"reason\\":\\"invalid-json\\"}"); std::process::exit(1); }',
    '    if input.contains("\\"op\\":\\"swap\\"") {',
    '        log("op");',
    '        if let (Some(t), Some(s), Some(k)) = (field(&input, "target"), field(&input, "stage"), field(&input, "kept")) {',
    '            let (t, s, k) = (abs(&root, &t), abs(&root, &s), abs(&root, &k));',
    '            if t.exists() && s.exists() && !k.exists() && fs::rename(&t, &k).is_ok() && fs::rename(&s, &t).is_ok() {',
    '                reply("{\\"kind\\":\\"called\\",\\"raw\\":1,\\"last_error\\":null}"); return;',
    '            }',
    '        }',
    '        reply("{\\"kind\\":\\"called\\",\\"raw\\":0,\\"last_error\\":2}"); return;',
    '    }',
    '    if input.contains("\\"op\\":\\"move\\"") {',
    '        log("op");',
    '        if let (Some(s), Some(d)) = (field(&input, "source"), field(&input, "destination")) {',
    '            let (s, d) = (abs(&root, &s), abs(&root, &d));',
    '            if !d.exists() && s.exists() && fs::rename(&s, &d).is_ok() {',
    '                reply("{\\"kind\\":\\"called\\",\\"raw\\":1,\\"last_error\\":null}"); return;',
    '            }',
    '        }',
    '        reply("{\\"kind\\":\\"called\\",\\"raw\\":0,\\"last_error\\":2}"); return;',
    '    }',
    '    reply("{\\"kind\\":\\"rejected\\",\\"reason\\":\\"invalid-json\\"}");',
    '    std::process::exit(1);',
    '}',
  ].join('\n'));
  execFileSync('rustc', ['-O', '-C', 'panic=abort', '-C', 'strip=symbols', '-o', exe, source], {
    stdio: 'ignore', timeout: 60_000,
  });
  return exe;
}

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
function sameBotRecoveryTarget(paths: readonly string[]): OabcRecoveryTarget {
  return {
    mappings: paths.map((entry) => ({ from: entry, to: entry })),
    botBinding: { mode: 'same-bot', destinationBotId: BOT_ID },
  };
}
async function confirmedFromHome(home: string, paths: readonly string[]): Promise<OabcConfirmedDestination[]> {
  const entries: OabcConfirmedDestination[] = [];
  for (const relative of paths) {
    const state = await readState(home, relative);
    if (state.kind === 'absent') entries.push({ path: relative, expected: { kind: 'absent' } });
    else if (state.kind === 'file') {
      entries.push({
        path: relative,
        expected: { kind: 'file', bytes: state.bytes, sha256: state.sha256, identity: state.identity },
      });
    } else throw new Error(`unexpected confirmed state ${state.kind}`);
  }
  return entries;
}
function markerFor(checkpoint: OabcVerifiedCheckpoint): OabcMarker {
  return { v: 1, before: `${checkpoint.backupId}:${checkpoint.manifestSha256}` };
}
async function makeCheckpoint(
  fixture: BackupFixture,
  lease: import('./oabc-locks').LockLease,
  backupId: string,
  touchedPaths: readonly string[],
  now = ORIGINAL_TIME,
): Promise<OabcVerifiedCheckpoint> {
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

async function readFreshManifestSha(
  fixture: BackupFixture,
  lease: import('./oabc-locks').LockLease,
  backupId: string,
): Promise<string> {
  // The snapshot API does not expose a digest lookup without expected digest; read the manifest hash file via verify.
  const { verifyBackupSnapshot } = await import('./oabc-backup');
  const verified = await verifyBackupSnapshot({
    capability: fixture.capability,
    category: 'pre-change',
    backupId,
  });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  if (!verified.ok) throw new Error('fresh checkpoint verify failed');
  const owned = await lease.assertOwned();
  assert.equal(owned, true);
  return verified.manifestSha256;
}

test('named recovery restores, explicitly removes an originally absent path and keeps original indices', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-named-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig1', ['SOUL.md', 'memory/extra.md']);
      assert.deepEqual(original.manifest.files.map((entry) => entry.path), ['SOUL.md']);
      assert.deepEqual(original.manifest.missingOptional, ['memory/extra.md']);
      const written = await writeOabcMarker(fixture.dataDir, BOT_ID, original);
      assert.equal(written.ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      writeFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'interrupted extra');
      mkdirSync(path.join(fixture.dataDir, 'rules'), { recursive: true });
      writeFileSync(path.join(fixture.dataDir, 'rules', 'defaults-manifest.json'), '{damaged');
      const seenMarkers: OabcMarker[] = [];
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'], removePaths: ['memory/extra.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md', 'memory/extra.md']),
        freshBackupId: 'checkpoint-frs1',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
        hooks: {
          afterHelperCall: () => {
            const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
            seenMarkers.push(JSON.parse(readFileSync(markerPath, 'utf8')) as OabcMarker);
          },
        },
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(outcome.marker, null);
      assert.equal(outcome.text, OABC_WRITE_DONE_TEXT);
      assert.equal(seenMarkers.length, 2);
      assert.deepEqual(seenMarkers[0], markerFor(original));
      assert.deepEqual(seenMarkers[1], markerFor(original));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v1');
      assert.equal(existsSync(path.join(fixture.home, 'memory', 'extra.md')), false);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const keptOriginalF = path.join(fixture.home, '.oabc-kept', original.backupId, 'f0');
      const keptOriginalM = path.join(fixture.home, '.oabc-kept', original.backupId, 'm0');
      assert.equal(readdirSync(keptOriginalF).length, 1);
      assert.equal(readdirSync(keptOriginalM).length, 1);
      assert.equal(readFileSync(path.join(keptOriginalF, readdirSync(keptOriginalF)[0]), 'utf8'), 'v2');
      assert.equal(readFileSync(path.join(keptOriginalM, readdirSync(keptOriginalM)[0]), 'utf8'), 'interrupted extra');
      const freshVerified = await verifyOabcCheckpointUnderLock({
        capability: fixture.capability,
        backupId: 'checkpoint-frs1',
        manifestSha256: (await readFreshManifestSha(fixture, lease, 'checkpoint-frs1')),
        operationLock: lease,
      });
      assert.equal(freshVerified.ok, true);
      if (!freshVerified.ok) return;
      const freshSoul = freshVerified.checkpoint.manifest.files.find((entry) => entry.path === 'SOUL.md');
      const freshExtra = freshVerified.checkpoint.manifest.files.find((entry) => entry.path === 'memory/extra.md');
      assert.equal(freshSoul?.sha256, sha256Hex('v2'));
      assert.equal(freshExtra?.sha256, sha256Hex('interrupted extra'));
      assert.deepEqual(freshVerified.checkpoint.manifest.missingOptional, []);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('restore-other uses fresh checkpoint index for a path the original checkpoint does not list', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-extra-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig2', ['SOUL.md']);
      const written = await writeOabcMarker(fixture.dataDir, BOT_ID, original);
      assert.equal(written.ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      writeFileSync(path.join(fixture.home, 'memory', 'other.md'), 'wanted');
      const source = await makeCheckpoint(fixture, lease, 'pack-other-2', ['memory/other.md']);
      writeFileSync(path.join(fixture.home, 'memory', 'other.md'), 'current-other');
      const seenMarkers: OabcMarker[] = [];
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other',
        source: { category: 'pre-change', backupId: source.backupId, manifestSha256: source.manifestSha256 },
        target: sameBotRecoveryTarget(['memory/other.md']),
        selection: { restorePaths: ['memory/other.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['memory/other.md']),
        freshBackupId: 'checkpoint-frs2',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
        hooks: {
          afterHelperCall: () => {
            const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
            seenMarkers.push(JSON.parse(readFileSync(markerPath, 'utf8')) as OabcMarker);
          },
        },
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'other.md'), 'utf8'), 'wanted');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.deepEqual(seenMarkers, [markerFor(original)]);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const freshKeptDir = path.join(fixture.home, '.oabc-kept', 'checkpoint-frs2', 'f0');
      assert.equal(readdirSync(freshKeptDir).length, 1);
      assert.equal(readFileSync(path.join(freshKeptDir, readdirSync(freshKeptDir)[0]), 'utf8'), 'current-other');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', original.backupId)), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('unreadable original checkpoint lets restore-other use the fresh checkpoint for every path', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-unreadable-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'from-other');
    await withLocked(fixture.dataDir, async (lease) => {
      const source = await makeCheckpoint(fixture, lease, 'pack-other-3', ['SOUL.md']);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'current');
      const missingMarker = { backupId: 'checkpoint-gone1', manifestSha256: 'f'.repeat(64) };
      const markerWrite = await writeOabcMarker(fixture.dataDir, BOT_ID, missingMarker);
      assert.equal(markerWrite.ok, true);
      const seenMarkers: OabcMarker[] = [];
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other',
        source: { category: 'pre-change', backupId: source.backupId, manifestSha256: source.manifestSha256 },
        target: sameBotRecoveryTarget(['SOUL.md']),
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'fresh-unread1',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
        hooks: {
          afterHelperCall: () => {
            const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
            seenMarkers.push(JSON.parse(readFileSync(markerPath, 'utf8')) as OabcMarker);
          },
        },
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'from-other');
      assert.deepEqual(seenMarkers, [{ v: 1, before: `checkpoint-gone1:${'f'.repeat(64)}` }]);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const freshKeptDir = path.join(fixture.home, '.oabc-kept', 'fresh-unread1', 'f0');
      assert.equal(readdirSync(freshKeptDir).length, 1);
      assert.equal(readFileSync(path.join(freshKeptDir, readdirSync(freshKeptDir)[0]), 'utf8'), 'current');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', 'checkpoint-gone1')), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('failed recovery reverses earlier changes, keeps the original marker, and a second recovery keeps it', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-second-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig3', ['SOUL.md', 'memory/extra.md']);
      const written = await writeOabcMarker(fixture.dataDir, BOT_ID, original);
      assert.equal(written.ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      writeFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'extra');
      const failingRunner: OabcSwapHelperRunner = async (root, request) => {
        if (request.op === 'move' && request.source === 'memory/extra.md') {
          return { kind: 'called', raw: 0, last_error: 32 };
        }
        return realRunner(root, request);
      };
      const first = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'], removePaths: ['memory/extra.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md', 'memory/extra.md']),
        freshBackupId: 'checkpoint-frs3',
        now: () => ORIGINAL_TIME,
        runner: failingRunner,
      });
      assert.equal(first.code, 'untouched', JSON.stringify(first));
      assert.deepEqual(first.marker, markerFor(original));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'utf8'), 'extra');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      const firstFresh = await readFreshManifestSha(fixture, lease, 'checkpoint-frs3');
      assert.match(firstFresh, /^[0-9a-f]{64}$/);

      const seenMarkers: OabcMarker[] = [];
      const second = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs4',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
        hooks: {
          afterHelperCall: () => {
            const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
            seenMarkers.push(JSON.parse(readFileSync(markerPath, 'utf8')) as OabcMarker);
          },
        },
      });
      assert.equal(second.code, 'done', JSON.stringify(second));
      assert.deepEqual(seenMarkers, [markerFor(original)]);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v1');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const secondFresh = await readFreshManifestSha(fixture, lease, 'checkpoint-frs4');
      assert.match(secondFresh, /^[0-9a-f]{64}$/);
      assert.notEqual(firstFresh, secondFresh);
      const keptF = path.join(fixture.home, '.oabc-kept', original.backupId, 'f0');
      assert.ok(readdirSync(keptF).length >= 1);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('unreadable marker allows restore-other only and refuses named recovery without writes', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-badmarker-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'from-other');
    await withLocked(fixture.dataDir, async (lease) => {
      const source = await makeCheckpoint(fixture, lease, 'pack-other-4', ['SOUL.md']);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'current');
      const markerPath = path.join(fixture.dataDir, 'oabc-write', 'interrupted', `${BOT_ID}.json`);
      mkdirSync(path.dirname(markerPath), { recursive: true });
      writeFileSync(markerPath, '{broken marker');
      const named = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs5',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(named.code, 'conflict');
      assert.equal(named.reason, 'marker-unreadable');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'current');
      assert.equal(readFileSync(markerPath, 'utf8'), '{broken marker');
      const other = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other',
        source: { category: 'pre-change', backupId: source.backupId, manifestSha256: source.manifestSha256 },
        target: sameBotRecoveryTarget(['SOUL.md']),
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs6',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(other.code, 'done', JSON.stringify(other));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'from-other');
      assert.equal(existsSync(markerPath), false);
      const freshKeptDir = path.join(fixture.home, '.oabc-kept', 'checkpoint-frs6', 'f0');
      assert.equal(readdirSync(freshKeptDir).length, 1);
      assert.equal(readFileSync(path.join(freshKeptDir, readdirSync(freshKeptDir)[0]), 'utf8'), 'current');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('stop after a stage flush leaves the marker and target unchanged, and a second recovery succeeds', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-stage-stop-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-stop1', ['SOUL.md']);
      const written = await writeOabcMarker(fixture.dataDir, BOT_ID, original);
      assert.equal(written.ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      await assert.rejects(async () => {
        await executeOabcRecovery({
          dataDir: fixture.dataDir,
          homeRoot: fixture.home,
          botId: BOT_ID,
          capability: fixture.capability,
          operationLock: lease,
          mode: 'named',
          selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
          freshBackupId: 'checkpoint-frs7',
          now: () => ORIGINAL_TIME,
          runner: realRunner,
          hooks: {
            afterStageFlushed: () => {
              throw new Error('simulated stop after stage flush');
            },
          },
        });
      }, /simulated stop after stage flush/);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.deepEqual((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      const stoppedStages = readdirSync(fixture.home).filter((name) => name.startsWith('.oabc-swap-stage-'));
      assert.equal(stoppedStages.length, 1);
      const second = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs8',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(second.code, 'done', JSON.stringify(second));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v1');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('checkpoint preparation rejects excluded touched paths before opening them', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-excluded-');
  try {
    mkdirSync(path.join(fixture.home, 'data'), { recursive: true });
    const excluded = path.join(fixture.home, 'data', 'sessions.json');
    writeFileSync(excluded, '{"session":"fixture"}');
    await withLocked(fixture.dataDir, async (lease) => {
      const originalOpen = fs.promises.open;
      const opened: string[] = [];
      (fs.promises as unknown as { open: typeof originalOpen }).open = async (file: unknown, ...args: unknown[]) => {
        if (String(file).includes('sessions.json')) opened.push(String(file));
        return (originalOpen as (...callArgs: unknown[]) => Promise<unknown>)
          .call(fs.promises, file, ...args) as ReturnType<typeof originalOpen>;
      };
      try {
        const present = await createOabcFreshCheckpoint({
          capability: fixture.capability,
          homeRoot: fixture.home,
          botId: BOT_ID,
          backupId: 'checkpoint-excl1',
          touchedPaths: ['data/sessions.json'],
          operationLock: lease,
        });
        assert.equal(present.ok, false);
        if (!present.ok) assert.equal(present.reason, 'forbidden-path');
        assert.deepEqual(opened, []);
        rmSync(excluded);
        const absent = await createOabcFreshCheckpoint({
          capability: fixture.capability,
          homeRoot: fixture.home,
          botId: BOT_ID,
          backupId: 'checkpoint-excl2',
          touchedPaths: ['data/sessions.json'],
          operationLock: lease,
        });
        assert.equal(absent.ok, false);
        if (!absent.ok) assert.equal(absent.reason, 'forbidden-path');
        assert.deepEqual(opened, []);
      } finally {
        (fs.promises as unknown as { open: typeof originalOpen }).open = originalOpen;
      }
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('recovery rejects an original checkpoint that belongs to another bot', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-bot-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const created = await createOabcFreshCheckpoint({
        capability: fixture.capability,
        homeRoot: fixture.home,
        botId: 'bot_other',
        backupId: 'checkpoint-other1',
        touchedPaths: ['SOUL.md'],
        now: () => ORIGINAL_TIME,
        operationLock: lease,
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      if (!created.ok) return;
      const written = await writeOabcMarker(fixture.dataDir, BOT_ID, created.checkpoint);
      assert.equal(written.ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-bot1',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(outcome.code, 'conflict');
      assert.equal(outcome.reason, 'original-bot-mismatch');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('missing swap helper preflight stops recovery before a fresh checkpoint or marker change', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-helper-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousPin = process.env[OABC_SWAP_HELPER_PIN_ENV];
  const previousLocal = process.env.OABC_ENABLE_P3_LOCAL;
  try {
    delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    delete process.env.OABC_ENABLE_P3_LOCAL;
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-helper1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      const packsBefore = readdirSync(path.join(fixture.backup, 'pre-change')).sort();
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'], removePaths: [] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-helper1',
        now: () => ORIGINAL_TIME,
        runner: runOabcSwapHelper,
      });
      assert.equal(outcome.code, 'helper-unavailable', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'helper-missing');
      assert.equal(outcome.text, OABC_WRITE_HELPER_UNAVAILABLE_TEXT);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.deepEqual(readdirSync(path.join(fixture.backup, 'pre-change')).sort(), packsBefore);
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);

      const dummy = path.join(fixture.base, 'dummy-helper.exe');
      writeFileSync(dummy, 'MZ');
      process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = dummy;
      const unresponsive = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'], removePaths: [] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-helper2',
        now: () => ORIGINAL_TIME,
        runner: runOabcSwapHelper,
      });
      assert.equal(unresponsive.code, 'helper-unavailable', JSON.stringify(unresponsive));
      assert.equal(unresponsive.reason, 'helper-unverified');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.deepEqual(readdirSync(path.join(fixture.backup, 'pre-change')).sort(), packsBefore);
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept')), false);
    });
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousPin === undefined) delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_ENV] = previousPin;
    if (previousLocal === undefined) delete process.env.OABC_ENABLE_P3_LOCAL;
    else process.env.OABC_ENABLE_P3_LOCAL = previousLocal;
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('named recovery invokes the helper protocol probe exactly once and restores', async (t) => {
  if (process.platform !== 'win32') return t.skip('swap helper fixture requires Windows rustc');
  if (!hasRecoveryRustc()) return t.skip('rustc not available');
  const fixture = await makeBackupFixture('oabc-bot-write-recover-probe-once-');
  const helperBase = await createSuiteTempDir('oabc-recovery-probe-helper-');
  const previousHelper = process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
  const previousPin = process.env[OABC_SWAP_HELPER_PIN_ENV];
  const previousLog = process.env.OABC_TEST_HELPER_LOG;
  try {
    const helper = await compileRecoveryProtocolHelper(helperBase);
    const logPath = path.join(helperBase, 'helper.log');
    process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = helper;
    process.env[OABC_SWAP_HELPER_PIN_ENV] = sha256Hex(readFileSync(helper));
    process.env.OABC_TEST_HELPER_LOG = logPath;
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-probe1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'], removePaths: [] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-probe1',
        now: () => ORIGINAL_TIME,
        runner: runOabcSwapHelper,
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v1');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/);
      assert.equal(lines.filter((line) => line === 'probe').length, 1, JSON.stringify(lines));
      assert.equal(lines.filter((line) => line === 'op').length, 1, JSON.stringify(lines));
    });
  } finally {
    if (previousHelper === undefined) delete process.env.ORCA_CONSOLE_OABC_SWAP_HELPER;
    else process.env.ORCA_CONSOLE_OABC_SWAP_HELPER = previousHelper;
    if (previousPin === undefined) delete process.env[OABC_SWAP_HELPER_PIN_ENV];
    else process.env[OABC_SWAP_HELPER_PIN_ENV] = previousPin;
    if (previousLog === undefined) delete process.env.OABC_TEST_HELPER_LOG;
    else process.env.OABC_TEST_HELPER_LOG = previousLog;
    await cleanupSuiteTempDir(helperBase);
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('restore-other requires a confirmed target mapping and applies the verified restore plan', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-plan-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-plan', ['SOUL.md']);
      const source = await makeCheckpoint(fixture, lease, 'pack-other-plan1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'current');
      const base = {
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other' as const,
        source: { category: 'pre-change' as const, backupId: source.backupId, manifestSha256: source.manifestSha256 },
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      };
      const missing = await executeOabcRecovery({ ...base, freshBackupId: 'checkpoint-frs-plan1' });
      assert.equal(missing.code, 'conflict');
      assert.equal(missing.reason, 'target-mapping-required');
      const protectedMapping = await executeOabcRecovery({
        ...base,
        freshBackupId: 'checkpoint-frs-plan2',
        target: { mappings: [{ from: 'SOUL.md', to: 'auth' }], botBinding: { mode: 'same-bot', destinationBotId: BOT_ID } },
      });
      assert.equal(protectedMapping.code, 'conflict');
      assert.equal(protectedMapping.reason, 'restore-plan-protected-destination');
      const wrongBot = await executeOabcRecovery({
        ...base,
        freshBackupId: 'checkpoint-frs-plan3',
        target: { mappings: [{ from: 'SOUL.md', to: 'SOUL.md' }], botBinding: { mode: 'same-bot', destinationBotId: 'bot_other' } },
      });
      assert.equal(wrongBot.code, 'conflict');
      assert.equal(wrongBot.reason, 'restore-plan-bot-id-mismatch');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'current');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      const done = await executeOabcRecovery({
        ...base,
        freshBackupId: 'checkpoint-frs-plan4',
        target: sameBotRecoveryTarget(['SOUL.md']),
      });
      assert.equal(done.code, 'done', JSON.stringify(done));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v1');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('restore-other maps a cross-bot pack only with a confirmed replacement binding', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-cross-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'from other bot');
    await withLocked(fixture.dataDir, async (lease) => {
      const created = await createOabcFreshCheckpoint({
        capability: fixture.capability,
        homeRoot: fixture.home,
        botId: 'bot_other',
        botName: 'OtherBot',
        backupId: 'pack-cross-bot1',
        touchedPaths: ['SOUL.md'],
        now: () => ORIGINAL_TIME,
        operationLock: lease,
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      if (!created.ok) return;
      const missingMarker = { backupId: 'checkpoint-gone-cross', manifestSha256: SHA_A };
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, missingMarker)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'current local');
      const wrongDestination = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        botName: 'FixtureBot',
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other',
        source: {
          category: 'pre-change',
          backupId: created.checkpoint.backupId,
          manifestSha256: created.checkpoint.manifestSha256,
        },
        target: {
          mappings: [{ from: 'SOUL.md', to: 'SOUL.md' }],
          botBinding: { mode: 'same-bot', destinationBotId: 'bot_other' },
        },
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-cross-wrong',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(wrongDestination.code, 'conflict', JSON.stringify(wrongDestination));
      assert.equal(wrongDestination.reason, 'restore-plan-destination-mismatch');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'current local');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        botName: 'FixtureBot',
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other',
        source: {
          category: 'pre-change',
          backupId: created.checkpoint.backupId,
          manifestSha256: created.checkpoint.manifestSha256,
        },
        target: {
          mappings: [{ from: 'SOUL.md', to: 'SOUL.md' }],
          botBinding: { mode: 'replacement-bot', destinationBotId: BOT_ID, destinationBotName: 'FixtureBot' },
        },
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-cross1',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'from other bot');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('restore-other executes a confirmed non-identity source-to-destination mapping', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-map-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'destination-old');
    writeFileSync(path.join(fixture.home, 'memory', 'from.md'), 'mapped-v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-map1', ['SOUL.md']);
      const source = await makeCheckpoint(fixture, lease, 'pack-map1', ['memory/from.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'destination-now');
      writeFileSync(path.join(fixture.home, 'memory', 'from.md'), 'source-now');
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'other',
        source: { category: 'pre-change', backupId: source.backupId, manifestSha256: source.manifestSha256 },
        target: {
          mappings: [{ from: 'memory/from.md', to: 'memory/restored.md' }],
          botBinding: { mode: 'same-bot', destinationBotId: BOT_ID },
        },
        selection: { restorePaths: ['memory/from.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['memory/restored.md']),
        freshBackupId: 'checkpoint-frs-map1',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(outcome.marker, null);
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'restored.md'), 'utf8'), 'mapped-v1');
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'from.md'), 'utf8'), 'source-now');
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'destination-now');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('named removal-only recovery uses planner absence proof and the original index', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recover-remove-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-rem1', ['SOUL.md', 'memory/extra.md']);
      assert.deepEqual(original.manifest.missingOptional, ['memory/extra.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'extra-now');
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { removePaths: ['memory/extra.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['memory/extra.md']),
        freshBackupId: 'checkpoint-frs-rem1',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(outcome.code, 'done', JSON.stringify(outcome));
      assert.equal(existsSync(path.join(fixture.home, 'memory', 'extra.md')), false);
      const kept = path.join(fixture.home, '.oabc-kept', original.backupId, 'm0');
      assert.equal(readdirSync(kept).length, 1);
      assert.equal(readFileSync(path.join(kept, readdirSync(kept)[0]), 'utf8'), 'extra-now');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'absent');
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'memory', 'other.md'), 'not-originally-absent');
      const refused = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { removePaths: ['memory/other.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['memory/other.md']),
        freshBackupId: 'checkpoint-frs-rem2',
        now: () => ORIGINAL_TIME,
        runner: realRunner,
      });
      assert.equal(refused.code, 'conflict', JSON.stringify(refused));
      assert.equal(refused.reason, 'removal-absence-not-proven');
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'other.md'), 'utf8'), 'not-originally-absent');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      const categoryDir = path.join(fixture.backup, 'pre-change');
      const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
      assert.equal(names.some((name) => name.endsWith('--checkpoint-frs-rem2')), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('B1b snapshot lock contention returns busy without touching the marker, bot or packs', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-b1b-busy-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-b1b-lock', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      const lockRoot = path.join(fixture.backup, '.staging', 'locks');
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const held = await withProcessLock(
        { root: lockRoot, name: 'backup-snapshot', kind: 'process', label: 'snapshot', timeoutMs: 0 },
        async () => {
          const outcome = await executeOabcRecovery({
            dataDir: fixture.dataDir,
            homeRoot: fixture.home,
            botId: BOT_ID,
            capability: fixture.capability,
            operationLock: lease,
            mode: 'named',
            selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
            freshBackupId: 'checkpoint-frs-b1b1',
            now: () => ORIGINAL_TIME,
            runner,
          });
          assert.equal(outcome.code, 'busy', JSON.stringify(outcome));
          assert.equal(outcome.text, OABC_BUSY_TEXT);
          assert.deepEqual(outcome.marker, markerFor(original));
          assert.equal(helperCalls, 0);
          assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
          assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
          const categoryDir = path.join(fixture.backup, 'pre-change');
          const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
          assert.equal(names.some((name) => name.endsWith('--checkpoint-frs-b1b1')), false);
          assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', 'checkpoint-frs-b1b1')), false);
        },
      );
      assert.equal(held.ok, true);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('lease loss during recovery stops without running reverse helpers and keeps the marker', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-lease-stop-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    writeFileSync(path.join(fixture.home, 'notes.md'), 'n1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-lease-stop', ['SOUL.md', 'notes.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      writeFileSync(path.join(fixture.home, 'notes.md'), 'n2');
      let lost = false;
      let helperCalls = 0;
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => (lost ? false : lease.assertOwned()),
      };
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md', 'notes.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md', 'notes.md']),
        freshBackupId: 'checkpoint-frs-lease1',
        now: () => ORIGINAL_TIME,
        runner,
        hooks: {
          afterHelperCall: (info) => {
            if (!info.reverse && info.path === 'SOUL.md') lost = true;
          },
        },
      });
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'lock-not-owned');
      assert.equal(helperCalls, 1);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v1');
      assert.equal(readFileSync(path.join(fixture.home, 'notes.md'), 'utf8'), 'n2');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('transaction and recovery preconditions carry confirmed destination identity across substitution', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-identity-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'same bytes');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-ident', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      const before = await readState(fixture.home, 'SOUL.md');
      assert.equal(before.kind, 'file');
      if (before.kind !== 'file') return;
      let substituted = false;
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => {
          const owned = await lease.assertOwned();
          if (!owned) return false;
          const categoryDir = path.join(fixture.backup, 'pre-change');
          const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
          if (!substituted && names.some((name) => name.endsWith('--checkpoint-frs-ident1'))) {
            substituted = true;
            writeFileSync(path.join(fixture.home, '.identity-sub.tmp'), 'same bytes');
            rmSync(path.join(fixture.home, 'SOUL.md'));
            renameSync(path.join(fixture.home, '.identity-sub.tmp'), path.join(fixture.home, 'SOUL.md'));
          }
          return true;
        },
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-ident1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(substituted, true);
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'precondition');
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'same bytes');
      const after = await readState(fixture.home, 'SOUL.md');
      assert.equal(after.kind, 'file');
      if (after.kind !== 'file') return;
      assert.notEqual(after.identity, before.identity);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('substitution between confirmation and the fresh read conflicts before a fresh pack', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-confirm-fresh-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'same bytes');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-confirm1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      const confirmedDestinations = await confirmedFromHome(fixture.home, ['SOUL.md']);
      writeFileSync(path.join(fixture.home, '.identity-sub.tmp'), 'same bytes');
      rmSync(path.join(fixture.home, 'SOUL.md'));
      renameSync(path.join(fixture.home, '.identity-sub.tmp'), path.join(fixture.home, 'SOUL.md'));
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: lease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations,
        freshBackupId: 'checkpoint-frs-confirm1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'precondition');
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'same bytes');
      const categoryDir = path.join(fixture.backup, 'pre-change');
      const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
      assert.equal(names.some((name) => name.endsWith('--checkpoint-frs-confirm1')), false);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('failed proof recheck before publishing the fresh pack leaves no fresh pack or bot change', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-precheck-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-pre1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      let calls = 0;
      let corrupted = false;
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => {
          calls += 1;
          const owned = await lease.assertOwned();
          if (owned && calls === 4 && !corrupted) {
            corrupted = true;
            const categoryDir = path.join(fixture.backup, 'pre-change');
            const pack = readdirSync(categoryDir).find((name) => name.endsWith('--checkpoint-orig-pre1'));
            assert.ok(pack);
            writeFileSync(path.join(categoryDir, pack!, 'manifest.json'), '{broken');
          }
          return owned;
        },
      };
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-pre1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(corrupted, true);
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.match(outcome.reason ?? '', /^verify-/);
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      const categoryDir = path.join(fixture.backup, 'pre-change');
      const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
      assert.equal(names.some((name) => name.endsWith('--checkpoint-frs-pre1')), false);
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('first verification failure after fresh pack publish leaves bot files, marker and helper untouched', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-postcheck-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-post1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      let corrupted = false;
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => {
          const owned = await lease.assertOwned();
          if (!owned) return false;
          const categoryDir = path.join(fixture.backup, 'pre-change');
          const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
          if (!corrupted && names.some((name) => name.endsWith('--checkpoint-frs-post1'))) {
            corrupted = true;
            const pack = names.find((name) => name.endsWith('--checkpoint-orig-post1'));
            assert.ok(pack);
            writeFileSync(path.join(categoryDir, pack!, 'manifest.json'), '{broken');
          }
          return true;
        },
      };
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['SOUL.md']),
        freshBackupId: 'checkpoint-frs-post1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(corrupted, true);
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.match(outcome.reason ?? '', /^verify-/);
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      const categoryDir = path.join(fixture.backup, 'pre-change');
      const names = readdirSync(categoryDir);
      assert.equal(names.some((name) => name.endsWith('--checkpoint-frs-post1')), true);
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', original.backupId)), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('removal freshly rechecks the original checkpoint absence proof before removing', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-remove-proof-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-mproof1', ['SOUL.md', 'memory/extra.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'extra-now');
      let corrupted = false;
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => {
          const owned = await lease.assertOwned();
          if (!owned) return false;
          const categoryDir = path.join(fixture.backup, 'pre-change');
          const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
          if (!corrupted && names.some((name) => name.endsWith('--checkpoint-frs-mproof1'))) {
            corrupted = true;
            const pack = names.find((name) => name.endsWith('--checkpoint-orig-mproof1'));
            assert.ok(pack);
            writeFileSync(path.join(categoryDir, pack!, 'manifest.json'), '{broken');
          }
          return true;
        },
      };
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { removePaths: ['memory/extra.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['memory/extra.md']),
        freshBackupId: 'checkpoint-frs-mproof1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(corrupted, true);
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.match(outcome.reason ?? '', /^verify-/);
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'utf8'), 'extra-now');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', original.backupId)), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('fresh pack holding changed bytes conflicts before the transaction despite restored target', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-fresh-manifest-');
  try {
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-fm1', ['SOUL.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
      const confirmedDestinations = await confirmedFromHome(fixture.home, ['SOUL.md']);
      let calls = 0;
      let switched = false;
      let restored = false;
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => {
          calls += 1;
          const owned = await lease.assertOwned();
          if (!owned) return false;
          if (calls === 10) {
            writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v3');
            switched = true;
          }
          if (calls === 11) {
            writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v2');
            restored = true;
          }
          return true;
        },
      };
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { restorePaths: ['SOUL.md'] },
        confirmedDestinations,
        freshBackupId: 'checkpoint-frs-fm1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(switched, true);
      assert.equal(restored, true);
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.equal(outcome.reason, 'fresh-manifest-mismatch');
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'SOUL.md'), 'utf8'), 'v2');
      const afterState = await readState(fixture.home, 'SOUL.md');
      assert.equal(afterState.kind, 'file');
      const expectedLeaf = confirmedDestinations[0].expected;
      assert.equal(expectedLeaf.kind, 'file');
      if (afterState.kind === 'file' && expectedLeaf.kind === 'file') assert.equal(afterState.identity, expectedLeaf.identity);
      const categoryDir = path.join(fixture.backup, 'pre-change');
      const freshPack = readdirSync(categoryDir).find((name) => name.endsWith('--checkpoint-frs-fm1'));
      assert.ok(freshPack);
      const manifest = JSON.parse(readFileSync(path.join(categoryDir, freshPack!, 'manifest.json'), 'utf8')) as {
        files: Array<{ path: string; sha256: string }>;
      };
      assert.equal(manifest.files.find((entry) => entry.path === 'SOUL.md')?.sha256, sha256Hex(Buffer.from('v3')));
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', original.backupId)), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

test('removal rechecks the fresh checkpoint manifest alongside the original absence proof', async () => {
  const fixture = await makeBackupFixture('oabc-bot-write-recovery-remove-fresh-');
  try {
    mkdirSync(path.join(fixture.home, 'memory'), { recursive: true });
    writeFileSync(path.join(fixture.home, 'SOUL.md'), 'v1');
    await withLocked(fixture.dataDir, async (lease) => {
      const original = await makeCheckpoint(fixture, lease, 'checkpoint-orig-mfresh1', ['SOUL.md', 'memory/extra.md']);
      assert.equal((await writeOabcMarker(fixture.dataDir, BOT_ID, original)).ok, true);
      writeFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'extra-now');
      let freshSeen = 0;
      let corrupted = false;
      const wrappedLease: import('./oabc-locks').LockLease = {
        ...lease,
        assertOwned: async () => {
          const owned = await lease.assertOwned();
          if (!owned) return false;
          const categoryDir = path.join(fixture.backup, 'pre-change');
          const names = existsSync(categoryDir) ? readdirSync(categoryDir) : [];
          const freshPack = names.find((name) => name.endsWith('--checkpoint-frs-mfresh1'));
          if (freshPack) {
            freshSeen += 1;
            if (freshSeen === 2 && !corrupted) {
              corrupted = true;
              writeFileSync(path.join(categoryDir, freshPack, 'manifest.json'), '{broken');
            }
          }
          return true;
        },
      };
      let helperCalls = 0;
      const runner: OabcSwapHelperRunner = async (root, request) => {
        helperCalls += 1;
        return realRunner(root, request);
      };
      const outcome = await executeOabcRecovery({
        dataDir: fixture.dataDir,
        homeRoot: fixture.home,
        botId: BOT_ID,
        capability: fixture.capability,
        operationLock: wrappedLease,
        mode: 'named',
        selection: { removePaths: ['memory/extra.md'] },
        confirmedDestinations: await confirmedFromHome(fixture.home, ['memory/extra.md']),
        freshBackupId: 'checkpoint-frs-mfresh1',
        now: () => ORIGINAL_TIME,
        runner,
      });
      assert.equal(freshSeen >= 2, true);
      assert.equal(corrupted, true);
      assert.equal(outcome.code, 'conflict', JSON.stringify(outcome));
      assert.match(outcome.reason ?? '', /^verify-/);
      assert.equal(helperCalls, 0);
      assert.equal(readFileSync(path.join(fixture.home, 'memory', 'extra.md'), 'utf8'), 'extra-now');
      assert.equal((await readOabcMarker(fixture.dataDir, BOT_ID)).status, 'present');
      assert.equal(existsSync(path.join(fixture.home, '.oabc-kept', original.backupId)), false);
    });
  } finally {
    await cleanupSuiteTempDir(fixture.base);
  }
});

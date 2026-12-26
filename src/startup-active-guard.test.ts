import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store, NativeStagerUnavailableError, type NativeStagerConfig } from './store';
import { PathContainmentError } from './path-containment';

// Direct startup-migration regressions for the split A4 guards. These live in
// their own file so the active-only guard can be exercised by its own negative
// control without touching `src/server-v2.test.ts` (owned by another chunk).

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-console-startup-guard-'));
  dirs.push(dir);
  return dir;
}

const VALID_ID = 'abc123de-4444-4abc-8def-444444444444';
const UUID_LAYOUT = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

// An explicitly present `id` is never a legacy omission. Each category below
// must skip startup migration untouched; only an absent id gets a generated one.
const EXPLICITLY_INVALID_IDS: Array<{ label: string; id: unknown }> = [
  { label: 'a non-string id', id: 42 },
  { label: 'an empty-string id', id: '' },
  { label: 'a whitespace-only id', id: '   ' },
  { label: 'an invalid-layout id', id: 'not-a-uuid' },
];

/**
 * `lstat` the exact final path without following it. A dangling symlink still
 * counts as present because the link itself exists; only ENOENT is treated as
 * absence and every other failure rejects. An access-based check would follow
 * the link, so it cannot distinguish a dangling link from a missing file.
 */
async function physicalPathPresent(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Prove a path is a real directory before traversing it. Missing is allowed only
 * on ENOENT; a symlink or junction is rejected before it can redirect the walk,
 * and any other non-directory entry also fails closed. Node reports Windows
 * junctions as symbolic links from `lstat`, so the same check covers both.
 */
async function assertRealDirectory(target: string): Promise<boolean> {
  let stats: import('node:fs').Stats;
  try {
    stats = await fsp.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`refusing to traverse a symlink or junction: ${target}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`refusing to traverse a non-directory: ${target}`);
  }
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact direct layout `backups/pre-v2-<slug>/profiles/<saved filename>`, nothing nested or outside a pre-v2 backup. */
function savedProfileBackupPath(profileName: string): RegExp {
  return new RegExp(`^backups/pre-v2-[^/]+/profiles/${escapeRegExp(profileName)}$`);
}

/** The legacy active snapshot may only live at the root of a pre-v2 backup, never nested deeper. */
const ACTIVE_PROFILE_BACKUP_PATH = /^backups\/pre-v2-[^/]+\/active-profile\.json$/;

/**
 * Every file under the complete `backups/` root, as a `/`-separated path relative
 * to the data dir. Only regular files and directories are accepted: a symlink or
 * any other non-regular entry fails the inventory closed, so a same-name alias can
 * never satisfy a byte-identity assertion.
 */
async function backupInventory(dir: string): Promise<string[]> {
  const backupRoot = path.join(dir, 'backups');
  const files: string[] = [];
  const reject = (full: string): never => {
    throw new Error(`backup inventory rejected non-regular entry: ${path.relative(dir, full)}`);
  };
  // Nested read failures (permissions, traversal errors) are not swallowed: a
  // partial inventory could hide a missing or unexpected backup file.
  const walk = async (current: string): Promise<void> => {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(path.relative(dir, full).split(path.sep).join('/'));
      else reject(full);
    }
  };
  // Verify the root itself before walking it: a symlink/junction could point the
  // inventory at unrelated files, so it is rejected instead of followed.
  if (!(await assertRealDirectory(backupRoot))) return files;
  for (const entry of await fsp.readdir(backupRoot, { withFileTypes: true })) {
    const full = path.join(backupRoot, entry.name);
    if (entry.isDirectory()) await walk(full);
    else if (entry.isFile()) files.push(path.relative(dir, full).split(path.sep).join('/'));
    else reject(full);
  }
  return files.sort();
}

/** Every file inside every `backups/pre-v2-*` inventory, as a `/`-separated path relative to the data dir. */
async function preV2BackupInventory(dir: string): Promise<string[]> {
  const inventory = await backupInventory(dir);
  return inventory.filter((entry) => /^backups\/pre-v2-[^/]+\//.test(entry));
}

/** Inventory entries with this exact basename anywhere under any backup root, unrelated names and nesting included. */
async function backupEntriesNamed(dir: string, fileName: string): Promise<string[]> {
  const inventory = await backupInventory(dir);
  return inventory.filter((entry) => entry.split('/').pop() === fileName);
}

/**
 * Inventory entries whose file bytes equal `expected`, independent of basename
 * or nesting. A path-specific assertion cannot catch a stray copy saved under a
 * different name, so this content scan proves a skipped record never reached
 * any file under `backups/`.
 */
async function backupEntriesWithContent(dir: string, expected: string): Promise<string[]> {
  const target = Buffer.from(expected, 'utf8');
  const matches: string[] = [];
  for (const entry of await backupInventory(dir)) {
    if ((await readFile(path.join(dir, entry))).equals(target)) matches.push(entry);
  }
  return matches;
}

/** Fail-closed inventory entries whose relative path matches an exact backup layout. */
async function exactBackupEntries(dir: string, pattern: RegExp): Promise<string[]> {
  const inventory = await preV2BackupInventory(dir);
  return inventory.filter((entry) => pattern.test(entry));
}

/** Capture the bounded startup diagnostics written through `console.error`. */
async function captureConsoleError(run: () => Promise<void>): Promise<unknown[][]> {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => { calls.push(args); };
  try {
    await run();
  } finally {
    console.error = original;
  }
  return calls;
}

/**
 * A test native stager that implements the `--stage-pre-v2-backup` manifest
 * contract: it creates the dated/profiles directories and publishes every
 * supplied entry under its final name after an exclusive temp write. Tests that
 * are not about stager failure use this so the migration still completes; the
 * production code only ever calls a configured stager.
 */
async function createNativeStagerFixture(): Promise<NativeStagerConfig> {
  const scriptDir = await tempDataDir();
  const scriptPath = path.join(scriptDir, 'native-stager.cjs');
  await writeFile(scriptPath, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  try {",
    "    const manifest = JSON.parse(input);",
    "    const dated = path.join(manifest.dataDir, 'backups', manifest.datedDir);",
    "    const profiles = path.join(dated, 'profiles');",
    "    fs.mkdirSync(profiles, { recursive: true });",
    "    for (const entry of manifest.entries) {",
    "      const directory = entry.directory === 'profiles' ? profiles : dated;",
    "      const temp = path.join(directory, entry.tempName);",
    "      fs.writeFileSync(temp, Buffer.from(entry.contentsHex, 'hex'), { flag: 'wx' });",
    "      fs.renameSync(temp, path.join(directory, entry.fileName));",
    "    }",
    "    process.stdout.write(JSON.stringify({ ok: true }));",
    "  } catch {",
    "    process.stdout.write(JSON.stringify({ ok: false, error: 'STAGING_IO' }));",
    "    process.exitCode = 1;",
    "  }",
    "});",
  ].join('\n'), 'utf8');
  return { command: process.execPath, args: [scriptPath] };
}

test('P3-14 R14-L1: physical path presence treats a dangling link as present', async () => {
  const dir = await tempDataDir();
  const link = path.join(dir, 'active-profile.json');
  const missingTarget = path.join(dir, 'never-created');
  await fsp.symlink(missingTarget, link, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    assert.equal(await physicalPathPresent(link), true,
      'a dangling symlink/junction still exists as an entry and must not be reported absent');
  } finally {
    await fsp.rm(link, { recursive: true, force: true });
  }
  assert.equal(await physicalPathPresent(link), false, 'only a genuinely missing final path is absent');
});

test('P3-14 R14-L1: backup inventory rejects a symlinked or junctioned backups root', async () => {
  const dir = await tempDataDir();
  const outside = await tempDataDir();
  const outsideFile = path.join(outside, 'stray.json');
  await writeFile(outsideFile, '{}');
  const rootLink = path.join(dir, 'backups');
  await fsp.symlink(outside, rootLink, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(backupInventory(dir), /refusing to traverse a symlink or junction/,
      'a symlinked root is never followed');
  } finally {
    await fsp.rm(rootLink, { recursive: true, force: true });
  }
  assert.equal((await fsp.stat(outsideFile)).isFile(), true,
    'the linked target is left untouched');
});

test('P3-14 R14-L1: backup inventory rejects a non-directory backups root', async () => {
  const dir = await tempDataDir();
  await writeFile(path.join(dir, 'backups'), '{}');
  await assert.rejects(backupInventory(dir), /refusing to traverse a non-directory/,
    'a regular file at the backups root fails the inventory closed');
});

test('P3-14 A4: startup migration skips a malformed legacy active id and keeps the valid neighbor', async () => {
  const dir = await tempDataDir();
  const goodProfile = JSON.stringify({ name: 'Good Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  const badActive = JSON.stringify({ name: 'Bad Legacy Active', id: 'bad-active-id', departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), goodProfile);
  await writeFile(path.join(dir, 'active-profile.json'), badActive);

  const nativeStager = await createNativeStagerFixture();
  const store = new Store(dir, { nativeStager });
  await store.init();

  assert.equal(await readFile(path.join(dir, 'active-profile.json'), 'utf8'), badActive,
    'the malformed legacy active snapshot is skipped and left byte-identical');
  const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
  assert.equal(migrated.schemaVersion, 2, 'the valid legacy neighbor still migrates');
  assert.equal(migrated.id, VALID_ID, 'the valid neighbor keeps its id');
  assert.equal((await store.listProfiles()).length, 1, 'only the valid neighbor is listed');
  assert.equal(await store.activeProfile(), null,
    'a malformed legacy active id is treated as no active profile');
  const inventory = await preV2BackupInventory(dir);
  assert.deepEqual(inventory.filter((entry) => entry.endsWith('/active-profile.json')), [],
    'the malformed legacy active snapshot is never copied into a pre-v2 backup');
});

test('P3-14 A4: startup migration skips a malformed legacy profile id and keeps the valid neighbor', async () => {
  const dir = await tempDataDir();
  const badProfile = JSON.stringify({ name: 'Bad Legacy Profile', id: 'bad-profile-id', departments: {} }, null, 2);
  const goodProfile = JSON.stringify({ name: 'Good Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'bad.json'), badProfile);
  await writeFile(path.join(dir, 'profiles', 'good.json'), goodProfile);

  const nativeStager = await createNativeStagerFixture();
  const store = new Store(dir, { nativeStager });
  await store.init();

  assert.equal(await readFile(path.join(dir, 'profiles', 'bad.json'), 'utf8'), badProfile,
    'the malformed legacy profile is skipped and left byte-identical');
  const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
  assert.equal(migrated.schemaVersion, 2, 'the valid legacy neighbor still migrates');
  assert.equal(migrated.id, VALID_ID, 'the valid neighbor keeps its id');
  assert.equal((await store.listProfiles()).length, 1, 'only the valid neighbor is listed');
  assert.equal(await store.activeProfile(), null, 'no active profile was written');
});

for (const { label, id } of EXPLICITLY_INVALID_IDS) {
  test(`P3-14 R14-L1: startup skips a saved legacy profile with ${label} and keeps the valid neighbor`, async () => {
    const dir = await tempDataDir();
    const badProfile = JSON.stringify({ name: 'Bad Legacy Profile', id, departments: {} }, null, 2);
    const goodProfile = JSON.stringify({ name: 'Good Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
    await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
    await writeFile(path.join(dir, 'profiles', 'bad.json'), badProfile);
    await writeFile(path.join(dir, 'profiles', 'good.json'), goodProfile);

    const nativeStager = await createNativeStagerFixture();
    const store = new Store(dir, { nativeStager });
    await store.init();

    assert.equal(await readFile(path.join(dir, 'profiles', 'bad.json'), 'utf8'), badProfile,
      'an explicitly invalid legacy profile id is skipped and left byte-identical');
    assert.deepEqual(await exactBackupEntries(dir, savedProfileBackupPath('bad.json')), [],
      'the invalid record never reaches the exact pre-v2 profiles backup layout');
    assert.deepEqual(await backupEntriesNamed(dir, 'bad.json'), [],
      'the invalid record has no saved-profile copy anywhere under any backup root');
    assert.deepEqual(await backupEntriesWithContent(dir, badProfile), [],
      'no file anywhere under any backup root has bytes equal to the invalid saved record');
    const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
    assert.equal(migrated.schemaVersion, 2, 'the valid legacy neighbor still migrates');
    assert.equal(migrated.id, VALID_ID, 'the valid neighbor keeps its id');
    assert.equal((await store.listProfiles()).length, 1, 'only the valid neighbor is listed');
    assert.equal(await store.activeProfile(), null, 'no active profile was written');
    assert.equal(await physicalPathPresent(path.join(dir, 'active-profile.json')), false,
      'a saved-only invalid record never creates a physical active-profile.json');
  });

  test(`P3-14 R14-L1: startup skips a legacy active profile with ${label} and keeps the valid neighbor`, async () => {
    const dir = await tempDataDir();
    const goodProfile = JSON.stringify({ name: 'Good Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
    const badActive = JSON.stringify({ name: 'Bad Legacy Active', id, departments: {} }, null, 2);
    await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
    await writeFile(path.join(dir, 'profiles', 'good.json'), goodProfile);
    await writeFile(path.join(dir, 'active-profile.json'), badActive);

    const nativeStager = await createNativeStagerFixture();
    const store = new Store(dir, { nativeStager });
    const skipEvents = await captureConsoleError(() => store.init());

    assert.equal(await readFile(path.join(dir, 'active-profile.json'), 'utf8'), badActive,
      'an explicitly invalid legacy active id is skipped and left byte-identical');
    assert.deepEqual(skipEvents, [['legacy_active_migration_skipped', 'invalid_profile']],
      'exactly one bounded skip event with the expected reason is emitted');
    const logged = JSON.stringify(skipEvents);
    assert.equal(logged.includes('Bad Legacy Active'), false,
      'the skip event never includes the profile name');
    assert.equal(logged.includes(badActive), false,
      'the skip event never includes the raw profile data');
    const inventory = await preV2BackupInventory(dir);
    const goodCopies = await exactBackupEntries(dir, savedProfileBackupPath('good.json'));
    assert.equal(goodCopies.length, 1,
      'the valid neighbor is backed up exactly once at the exact pre-v2 profiles path');
    assert.deepEqual(inventory.filter((entry) => entry.endsWith('/active-profile.json')), [],
      'the invalid active record is absent from every pre-v2 backup inventory, nested paths included');
    assert.deepEqual(await backupEntriesNamed(dir, 'active-profile.json'), [],
      'the invalid active record has no copy anywhere under any backup root');
    assert.deepEqual(await backupEntriesWithContent(dir, badActive), [],
      'no file anywhere under any backup root has bytes equal to the invalid active record');
    const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
    assert.equal(migrated.schemaVersion, 2, 'the valid legacy neighbor still migrates');
    assert.equal(migrated.id, VALID_ID, 'the valid neighbor keeps its id');
    assert.equal((await store.listProfiles()).length, 1, 'only the valid neighbor is listed');
    assert.equal(await store.activeProfile(), null,
      'an explicitly invalid legacy active id is treated as no active profile');
  });
}

test('P3-14 R14-L1: startup migration still generates an id for a genuinely absent legacy id', async () => {
  const dir = await tempDataDir();
  const noIdProfile = JSON.stringify({ name: 'Legacy Without Id', departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'no-id.json'), noIdProfile);

  const nativeStager = await createNativeStagerFixture();
  const store = new Store(dir, { nativeStager });
  await store.init();

  const copies = await exactBackupEntries(dir, savedProfileBackupPath('no-id.json'));
  assert.equal(copies.length, 1,
    'the absent-id saved profile is backed up exactly once at the exact pre-v2 profiles path');
  assert.ok((await readFile(path.join(dir, copies[0]))).equals(Buffer.from(noIdProfile, 'utf8')),
    'the pre-v2 saved-profile backup is byte-identical to the original pre-migration content');

  const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'no-id.json'), 'utf8'));
  assert.equal(migrated.schemaVersion, 2, 'a genuinely absent id still migrates under the legacy policy');
  assert.match(migrated.id, UUID_LAYOUT, 'the legacy policy generates a valid UUID');
});

test('P3-14 R14-L1: startup migration generates a valid id for a genuinely absent legacy active id', async () => {
  const dir = await tempDataDir();
  const noIdActive = JSON.stringify({ name: 'Legacy Active Without Id', departments: {} }, null, 2);
  await writeFile(path.join(dir, 'active-profile.json'), noIdActive);

  const nativeStager = await createNativeStagerFixture();
  const store = new Store(dir, { nativeStager });
  await store.init();

  const migrated = JSON.parse(await readFile(path.join(dir, 'active-profile.json'), 'utf8'));
  assert.equal(migrated.schemaVersion, 2,
    'a genuinely absent active id still migrates under the legacy policy');
  assert.match(migrated.id, UUID_LAYOUT, 'the legacy policy generates a valid UUID');
  assert.equal((await store.activeProfile())?.id, migrated.id,
    'the migrated active snapshot remains readable with the generated id');
  const directBackups = await exactBackupEntries(dir, ACTIVE_PROFILE_BACKUP_PATH);
  assert.equal(directBackups.length, 1,
    'the readable legacy active snapshot is backed up exactly once at the direct pre-v2 backup root');
  const activeBackups = await backupEntriesNamed(dir, 'active-profile.json');
  assert.deepEqual(activeBackups, directBackups,
    'no duplicate or nested active-profile backup exists anywhere in the complete backup inventory');
  assert.ok((await readFile(path.join(dir, directBackups[0]))).equals(Buffer.from(noIdActive, 'utf8')),
    'the pre-v2 active backup is byte-identical to the original pre-migration content');
});

test('P3-14 R14 startup containment: a junctioned backups root is rejected before any outside write', async () => {
  const dir = await tempDataDir();
  const outside = await tempDataDir();
  const sentinelPath = path.join(outside, 'sentinel.json');
  const sentinelBytes = '{"sentinel":"keep"}\n';
  await writeFile(sentinelPath, sentinelBytes);
  const legacyProfile = JSON.stringify({ name: 'Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);
  const linkedBackups = path.join(dir, 'backups');
  await fsp.symlink(outside, linkedBackups, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const nativeStager = await createNativeStagerFixture();
    const store = new Store(dir, { nativeStager });
    await assert.rejects(store.init(), PathContainmentError,
      'a linked/reparse backups root fails startup closed instead of redirecting the backup write');
    assert.equal(await readFile(sentinelPath, 'utf8'), sentinelBytes,
      'the outside sentinel content is unchanged');
    assert.deepEqual(await fsp.readdir(outside), ['sentinel.json'],
      'no pre-v2 backup directory or file is created outside the data dir');
    assert.equal(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'), legacyProfile,
      'the legacy record keeps its bytes because the migration aborts before writing anything');
  } finally {
    await fsp.rm(linkedBackups, { recursive: true, force: true });
  }
});

test('P3-14 R14 startup containment: a dangling linked backups root is rejected without creating its target', async () => {
  const dir = await tempDataDir();
  const outsideTarget = path.join(await tempDataDir(), 'never-created');
  const legacyProfile = JSON.stringify({ name: 'Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);
  const linkedBackups = path.join(dir, 'backups');
  await fsp.symlink(outsideTarget, linkedBackups, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const nativeStager = await createNativeStagerFixture();
    const store = new Store(dir, { nativeStager });
    await assert.rejects(store.init(), PathContainmentError,
      'a dangling linked backups root fails startup closed');
    assert.equal(await physicalPathPresent(outsideTarget), false,
      'the mkdir never materialises the outside target directory');
    assert.equal(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'), legacyProfile,
      'the legacy record keeps its bytes');
  } finally {
    await fsp.rm(linkedBackups, { recursive: true, force: true });
  }
});

test('P3-14 R14 startup containment: standalone legacy startup without a native stager fails closed before any write', async () => {
  const dir = await tempDataDir();
  const outside = await tempDataDir();
  const outsideSentinel = path.join(outside, 'sentinel.json');
  const sentinelBytes = '{"sentinel":"keep"}\n';
  await writeFile(outsideSentinel, sentinelBytes);
  const legacySettings = JSON.stringify({ optionsPath: 'options.json', coordinatorProvider: 'claude' }, null, 2);
  const legacyProfile = JSON.stringify({ name: 'Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  const legacyActive = JSON.stringify({ name: 'Legacy Active', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'settings.json'), legacySettings);
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);
  await writeFile(path.join(dir, 'active-profile.json'), legacyActive);
  await fsp.mkdir(path.join(dir, 'backups', 'pre-v2-existing'), { recursive: true });
  await writeFile(path.join(dir, 'backups', 'pre-v2-existing', 'settings.json'), '{"existing":"backup"}\n');

  const beforeBackups = await backupInventory(dir);
  const beforeRootEntries = (await fsp.readdir(dir)).sort();
  const beforeProfileEntries = (await fsp.readdir(path.join(dir, 'profiles'))).sort();

  const previousStager = process.env.ORCA_CONSOLE_NATIVE_STAGER;
  delete process.env.ORCA_CONSOLE_NATIVE_STAGER;
  try {
    await assert.rejects(new Store(dir).init(), (error: unknown) => {
      assert.ok(error instanceof NativeStagerUnavailableError,
        'standalone startup without a native stager is refused with the bounded error');
      assert.equal((error as Error).message, 'NATIVE_STAGER_UNAVAILABLE');
      assert.equal((error as Error).message.includes(dir), false,
        'the refusal message carries no data path');
      return true;
    });
  } finally {
    if (previousStager === undefined) delete process.env.ORCA_CONSOLE_NATIVE_STAGER;
    else process.env.ORCA_CONSOLE_NATIVE_STAGER = previousStager;
  }

  assert.equal(await readFile(path.join(dir, 'settings.json'), 'utf8'), legacySettings,
    'the legacy settings record keeps its exact bytes');
  assert.equal(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'), legacyProfile,
    'the legacy saved profile keeps its exact bytes');
  assert.equal(await readFile(path.join(dir, 'active-profile.json'), 'utf8'), legacyActive,
    'the legacy active snapshot keeps its exact bytes');
  assert.deepEqual(await backupInventory(dir), beforeBackups,
    'the complete backup inventory is unchanged, including the pre-existing copy');
  assert.deepEqual((await fsp.readdir(dir)).sort(), beforeRootEntries,
    'no new data-root entry (including any backup directory) is created');
  assert.deepEqual((await fsp.readdir(path.join(dir, 'profiles'))).sort(), beforeProfileEntries,
    'no profile-side entry is created or replaced');
  assert.equal(await readFile(outsideSentinel, 'utf8'), sentinelBytes,
    'the outside sentinel is unchanged');
  assert.deepEqual(await fsp.readdir(outside), ['sentinel.json'],
    'no pathname write reaches outside the data directory');
});

test('P3-14 R14 startup containment: an already-v2 startup needs no native stager', async () => {
  const dir = await tempDataDir();
  const legacyProfile = JSON.stringify({ name: 'Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  const legacyActive = JSON.stringify({ name: 'Legacy Active', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);
  await writeFile(path.join(dir, 'active-profile.json'), legacyActive);

  const nativeStager = await createNativeStagerFixture();
  await new Store(dir, { nativeStager }).init();
  const migratedProfile = await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8');
  const migratedActive = await readFile(path.join(dir, 'active-profile.json'), 'utf8');
  const backups = await backupInventory(dir);

  // No pre-v2 backup is required now, so the standalone process may continue.
  await new Store(dir, { nativeStager: null }).init();

  assert.equal(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'), migratedProfile,
    'the v2 profile is byte-identical after a stager-less startup');
  assert.equal(await readFile(path.join(dir, 'active-profile.json'), 'utf8'), migratedActive,
    'the v2 active snapshot is byte-identical after a stager-less startup');
  assert.deepEqual(await backupInventory(dir), backups,
    'an already-v2 startup creates no new backup and preserves the existing inventory');
});


test('P3-14 R14 startup containment: an ordinary in-root backup directory still migrates', async () => {
  const dir = await tempDataDir();
  const legacyProfile = JSON.stringify({ name: 'Legacy Neighbor', id: VALID_ID, departments: {} }, null, 2);
  const legacyActive = JSON.stringify({ name: 'Legacy Active', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'backups'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);
  await writeFile(path.join(dir, 'active-profile.json'), legacyActive);

  const nativeStager = await createNativeStagerFixture();
  const store = new Store(dir, { nativeStager });
  await store.init();

  const profileCopies = await exactBackupEntries(dir, savedProfileBackupPath('good.json'));
  assert.equal(profileCopies.length, 1, 'the valid legacy profile is still backed up in-root exactly once');
  assert.ok((await readFile(path.join(dir, profileCopies[0]))).equals(Buffer.from(legacyProfile, 'utf8')),
    'the in-root saved-profile backup keeps the original bytes');
  const activeCopies = await exactBackupEntries(dir, ACTIVE_PROFILE_BACKUP_PATH);
  assert.equal(activeCopies.length, 1, 'the valid legacy active snapshot is still backed up in-root exactly once');
  assert.ok((await readFile(path.join(dir, activeCopies[0]))).equals(Buffer.from(legacyActive, 'utf8')),
    'the in-root active backup keeps the original bytes');
  const migratedProfile = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
  const migratedActive = JSON.parse(await readFile(path.join(dir, 'active-profile.json'), 'utf8'));
  assert.equal(migratedProfile.schemaVersion, 2, 'the ordinary valid legacy profile still migrates');
  assert.equal(migratedActive.schemaVersion, 2, 'the ordinary valid legacy active snapshot still migrates');
});

test('P3-14 R14 startup containment: the native stager receives the exact source bytes and dated plan', async () => {
  const dir = await tempDataDir();
  const scriptDir = await tempDataDir();
  const manifestPath = path.join(scriptDir, 'manifest.json');
  const scriptPath = path.join(scriptDir, 'stager.cjs');
  await writeFile(scriptPath, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.argv[2], input);",
    "  const manifest = JSON.parse(input);",
    "  const dated = path.join(manifest.dataDir, 'backups', manifest.datedDir);",
    "  const profiles = path.join(dated, 'profiles');",
    "  fs.mkdirSync(profiles, { recursive: true });",
    "  for (const entry of manifest.entries) {",
    "    const directory = entry.directory === 'profiles' ? profiles : dated;",
    "    const temp = path.join(directory, entry.tempName);",
    "    fs.writeFileSync(temp, Buffer.from(entry.contentsHex, 'hex'), { flag: 'wx' });",
    "    fs.renameSync(temp, path.join(directory, entry.fileName));",
    "  }",
    "  process.stdout.write(JSON.stringify({ ok: true }));",
    "});",
  ].join('\n'));
  const legacyProfile = JSON.stringify({ name: 'Native Legacy Profile', id: VALID_ID, departments: {} }, null, 2);
  const legacyActive = JSON.stringify({ name: 'Native Legacy Active', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);
  await writeFile(path.join(dir, 'active-profile.json'), legacyActive);

  const store = new Store(dir, {
    nativeStager: { command: process.execPath, args: [scriptPath, manifestPath] },
  });
  await store.init();

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    dataDir: string;
    rootDev: string;
    rootIno: string;
    datedDir: string;
    entries: Array<{ directory: string; fileName: string; tempName: string; contentsHex: string }>;
  };
  assert.equal(manifest.dataDir, path.resolve(dir));
  const rootStats = await fsp.lstat(dir, { bigint: true });
  assert.equal(manifest.rootDev, rootStats.dev.toString(),
    'the native stager receives the exact root dev as decimal text');
  assert.equal(manifest.rootIno, rootStats.ino.toString(),
    'the native stager receives the exact root inode as decimal text');
  assert.match(manifest.datedDir, /^pre-v2-[0-9]{8}-[0-9]{6}-[0-9]{3}$/);
  const profileEntry = manifest.entries.find((entry) => entry.fileName === 'good.json');
  assert.ok(profileEntry, 'the saved-profile backup is planned');
  assert.equal(profileEntry.directory, 'profiles');
  assert.equal(Buffer.from(profileEntry.contentsHex, 'hex').equals(Buffer.from(legacyProfile, 'utf8')), true,
    'the planned profile backup is byte-identical to the legacy source');
  const activeEntry = manifest.entries.find((entry) => entry.fileName === 'active-profile.json');
  assert.ok(activeEntry, 'the active backup is planned');
  assert.equal(activeEntry.directory, 'root');
  assert.equal(Buffer.from(activeEntry.contentsHex, 'hex').equals(Buffer.from(legacyActive, 'utf8')), true,
    'the planned active backup is byte-identical to the legacy source');
  for (const entry of manifest.entries) {
    assert.equal(path.basename(entry.tempName), entry.tempName, 'each temp name is a single component');
    assert.match(entry.tempName, /\.tmp$/);
  }
  const profileCopies = await exactBackupEntries(dir, savedProfileBackupPath('good.json'));
  assert.equal(profileCopies.length, 1, 'the configured stager publishes the profile backup exactly once');
  assert.ok((await readFile(path.join(dir, profileCopies[0]))).equals(Buffer.from(legacyProfile, 'utf8')),
    'the native-published profile backup is byte-identical to the legacy source');
  const activeCopies = await exactBackupEntries(dir, ACTIVE_PROFILE_BACKUP_PATH);
  assert.equal(activeCopies.length, 1, 'the configured stager publishes the active backup exactly once');
  assert.ok((await readFile(path.join(dir, activeCopies[0]))).equals(Buffer.from(legacyActive, 'utf8')),
    'the native-published active backup is byte-identical to the legacy source');
  assert.deepEqual((await backupInventory(dir)).filter((entry) => entry.endsWith('.tmp')), [],
    'configured native staging leaves no temp file behind');
  const migrated = JSON.parse(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'));
  assert.equal(migrated.schemaVersion, 2, 'the migration still runs after native staging');
});

test('P3-14 R14 startup containment: a native staging containment failure aborts before any live write', async () => {
  const dir = await tempDataDir();
  const scriptDir = await tempDataDir();
  const scriptPath = path.join(scriptDir, 'stager-fail.cjs');
  await writeFile(scriptPath, [
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    "  process.stdout.write(JSON.stringify({ ok: false, error: 'PATH_CONTAINMENT' }));",
    "  process.exitCode = 1;",
    "});",
  ].join('\n'));
  const legacyProfile = JSON.stringify({ name: 'Native Legacy Profile', id: VALID_ID, departments: {} }, null, 2);
  await fsp.mkdir(path.join(dir, 'profiles'), { recursive: true });
  await writeFile(path.join(dir, 'profiles', 'good.json'), legacyProfile);

  const store = new Store(dir, {
    nativeStager: { command: process.execPath, args: [scriptPath] },
  });
  await assert.rejects(store.init(), PathContainmentError,
    'a native containment failure is surfaced as the same fail-closed error');
  assert.equal(await readFile(path.join(dir, 'profiles', 'good.json'), 'utf8'), legacyProfile,
    'the legacy file keeps its exact bytes');
  assert.equal(await physicalPathPresent(path.join(dir, 'backups')), false,
    'no backup destination is presented after the native abort');
});

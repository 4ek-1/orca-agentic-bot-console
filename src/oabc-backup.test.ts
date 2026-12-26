import { afterEach, test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BackupFileEntry,
  BackupManifest,
  BackupRootCapability,
  CreateBackupSnapshotOptions,
  SnapshotFileInput,
} from './oabc-backup';
import {
  loadBackupModuleWithSyntheticAcl,
  withInjectedWriteFailure,
} from './oabc-backup-test-support';
import { acquireProcessLock } from './oabc-locks';
import type { LockLease } from './oabc-locks';

const {
  BACKUP_CATEGORIES,
  BACKUP_MANIFEST_FILE,
  BACKUP_MANIFEST_HASH_FILE,
  BACKUP_PAYLOAD_DIR,
  BACKUP_STAGING_DIR,
  BACKUP_MAX_ENTRIES,
  BACKUP_MAX_FILE_BYTES,
  BACKUP_MAX_TOTAL_BYTES,
  BACKUP_MAX_MANIFEST_BYTES,
  BACKUP_SECRET_SCANNER_REVISION,
  addSecretApproval,
  canonicalManifestJson,
  createBackupSnapshot,
  createBotBackupPack,
  createBotTouchedPack,
  createSecretApproval,
  isBackupExcludedPath,
  isBackupRootCapability,
  isOabcReservedEntryName,
  isSecretFindingApproved,
  loadSecretApprovalStore,
  manifestSha256,
  maskSecretLines,
  parseBackupManifest,
  parseSecretApprovalStore,
  portablePathAliasKey,
  previewBotBackupHome,
  projectPortableManifest,
  revokeSecretApproval,
  readVerifiedBackupFile,
  openVerifiedBackupReader,
  reverifyLocalCopyUnderLock,
  saveSecretApprovalStore,
  scanBotBackupHome,
  scanSecretPathLabel,
  scanSecretText,
  serializeSecretApprovalStore,
  serializeSnapshotFiles,
  sha256Hex,
  validateBackupRoot,
  validatePortableRelativePath,
  verifyBackupSnapshot,
  verifyPayloadInventory,
  verifySnapshotDirectory,
} = loadBackupModuleWithSyntheticAcl();

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmpDir(prefix = 'orca-backup-'): Promise<string> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function protectedRootsFor(root: string) {
  const volumeRoot = path.parse(root).root;
  return {
    botHomes: [path.join(volumeRoot, 'orca-protected-bots')],
    install: [path.join(volumeRoot, 'orca-protected-install')],
    sharedOrSynced: [],
    checkout: [path.join(volumeRoot, 'orca-protected-checkout')],
  };
}

async function syntheticCapability(root: string): Promise<BackupRootCapability> {
  const result = await validateBackupRoot({ root, protectedRoots: protectedRootsFor(root) });
  if (!result.ok) throw new Error(result.reason);
  return result.capability;
}

function operationLease(assertOwned: () => Promise<boolean>): LockLease {
  return { assertOwned } as LockLease;
}

function manifest(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    backupId: 'a'.repeat(32),
    category: 'daily-bots',
    createdAt: '2026-12-07T03:00:00.000Z',
    reason: 'synthetic daily snapshot',
    source: { kind: 'local' },
    bytes: 5,
    files: [{ path: 'bots/notes.md', bytes: 5, sha256: sha256Hex('hello') }],
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: 'stable',
    ...overrides,
  };
}

function file(pathname: string, content: string | Buffer, kind: SnapshotFileInput['kind'] = 'markdown'): SnapshotFileInput {
  return { kind, path: pathname, content };
}

// ---------------------------------------------------------------------------
// Portable paths
// ---------------------------------------------------------------------------

test('portable paths accept normalized relative spellings and reject aliases/traversal', () => {
  const accepted = ['notes.md', 'bots/one/SKILL.md', 'sunday/readings/latest.json'];
  for (const value of accepted) {
    const parsed = validatePortableRelativePath(value);
    assert.equal(parsed.ok, true, value);
  }
  const rejected: Array<[unknown, string]> = [
    ['', 'empty-path'],
    ['/abs/path.md', 'not-relative'],
    ['C:/x.md', 'drive-letter'],
    ['a\\b.md', 'backslash'],
    ['a//b.md', 'empty-segment'],
    ['a/../b.md', 'traversal'],
    ['a/b.md:stream', 'ads-stream'],
    ['a/b.', 'trailing-dot-space'],
    ['a/CON.md', 'reserved-name'],
    ['a/PROGRA~1.md', 'short-name'],
    ['a/\u0001b.md', 'control-character'],
    ['cafe\u0301/x.md', 'not-nfc'],
  ];
  for (const [input, reason] of rejected) {
    const parsed = validatePortableRelativePath(input);
    assert.equal(parsed.ok, false, String(input));
    if (!parsed.ok) assert.equal(parsed.reason, reason, String(input));
  }
  assert.equal(portablePathAliasKey('A/É.md'), portablePathAliasKey('a/é.md'));
});

// ---------------------------------------------------------------------------
// Manifest schema / canonical hash
// ---------------------------------------------------------------------------

test('manifest parses a valid schema-1 document and canonicalizes file order', () => {
  const first = parseBackupManifest(manifest());
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.manifest.files.length, 1);

  const reordered = parseBackupManifest(manifest({
    bytes: 10,
    files: [
      { path: 'z/last.md', bytes: 5, sha256: sha256Hex('hello') },
      { path: 'a/first.md', bytes: 5, sha256: sha256Hex('world') },
    ],
  }));
  assert.equal(reordered.ok, true);
  if (!reordered.ok) return;
  const swapped = parseBackupManifest(manifest({
    bytes: 10,
    files: [
      { path: 'a/first.md', bytes: 5, sha256: sha256Hex('world') },
      { path: 'z/last.md', bytes: 5, sha256: sha256Hex('hello') },
    ],
  }));
  assert.equal(swapped.ok, true);
  if (!swapped.ok) return;
  assert.equal(canonicalManifestJson(reordered.manifest), canonicalManifestJson(swapped.manifest));
  assert.equal(manifestSha256(reordered.manifest), manifestSha256(swapped.manifest));
  assert.match(manifestSha256(reordered.manifest), /^[a-f0-9]{64}$/);
});

test('manifest rejects unsupported fields, enums, timestamps, sizes and duplicate/case/Unicode aliases', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ schemaVersion: 2 }, 'schema-version'],
    [{ backupId: 'BAD ID' }, 'backup-id'],
    [{ category: 'nightly' }, 'category'],
    [{ createdAt: '2026-12-07T03:00:00Z' }, 'created-at'],
    [{ reason: '' }, 'reason'],
    [{ source: { kind: 'cloud' } }, 'source'],
    [{ bytes: 6 }, 'bytes'],
    [{ files: [] }, 'files'],
    [{ files: [{ path: '/abs.md', bytes: 5, sha256: sha256Hex('hello') }] }, 'file-path'],
    [{ files: [{ path: 'a/../b.md', bytes: 5, sha256: sha256Hex('hello') }] }, 'file-path'],
    [{ files: [{ path: 'notes.md', bytes: 5, sha256: 'ABC' }] }, 'file-hash'],
    [{ exporterVersion: 'bad version!' }, 'exporter-version'],
    [{ consistency: 'unknown' }, 'consistency'],
    [{ unknownField: true }, 'unknown-field'],
    [{ files: [{ path: 'notes.md', bytes: 5, sha256: sha256Hex('hello'), extra: 1 }] }, 'unknown-field'],
    [{ source: { kind: 'local', rootPath: 'C:\\x' } }, 'source'],
    [{ local: { rootPath: 'relative' } }, 'local'],
  ];
  for (const [override, reason] of cases) {
    const parsed = parseBackupManifest(manifest(override));
    assert.equal(parsed.ok, false, JSON.stringify(override));
    if (!parsed.ok) assert.equal(parsed.reason, reason, JSON.stringify(override));
  }

  const duplicate = parseBackupManifest(manifest({
    bytes: 10,
    files: [
      { path: 'bots/Notes.md', bytes: 5, sha256: sha256Hex('hello') },
      { path: 'bots/notes.md', bytes: 5, sha256: sha256Hex('hello') },
    ],
  }));
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.reason, 'duplicate-path');

  const unicodeAlias = parseBackupManifest(manifest({
    bytes: 10,
    files: [
      { path: 'caf\u00e9/x.md', bytes: 5, sha256: sha256Hex('hello') },
      { path: 'cafe\u0301/x.md', bytes: 5, sha256: sha256Hex('hello') },
    ],
  }));
  assert.equal(unicodeAlias.ok, false);
  if (!unicodeAlias.ok) assert.equal(unicodeAlias.reason, 'file-path');
});

test('manifest enforces partial consistency and strips local metadata from portable export', () => {
  const withMissing = parseBackupManifest(manifest({
    missingOptional: ['bots/optional.md'],
  }));
  assert.equal(withMissing.ok, false);
  if (!withMissing.ok) assert.equal(withMissing.reason, 'consistency');

  const partial = parseBackupManifest(manifest({
    missingOptional: ['bots/optional.md'],
    consistency: 'partial',
    local: { rootPath: path.resolve(os.tmpdir(), 'synthetic-bot-home'), machineId: 'machine-1' },
  }));
  assert.equal(partial.ok, true);
  if (!partial.ok) return;
  assert.equal(partial.manifest.consistency, 'partial');
  assert.ok(partial.manifest.local?.rootPath);

  const portable = projectPortableManifest(partial.manifest);
  assert.equal('local' in portable, false);
  assert.notEqual(manifestSha256(portable), manifestSha256(partial.manifest));
});

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

test('payload inventory requires an exact match with no size, hash or alias drift', () => {
  const files: BackupFileEntry[] = [
    { path: 'a/one.md', bytes: 5, sha256: sha256Hex('hello') },
    { path: 'b/two.txt', bytes: 5, sha256: sha256Hex('world') },
  ];
  assert.equal(verifyPayloadInventory(files, [...files]).ok, true);

  const missing = verifyPayloadInventory(files, [files[0]]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'missing-file');

  const extra = verifyPayloadInventory(files, [...files, { path: 'c/three.md', bytes: 1, sha256: sha256Hex('x') }]);
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.reason, 'unexpected-file');

  const sized = verifyPayloadInventory(files, [{ ...files[0], bytes: 6 }, files[1]]);
  assert.equal(sized.ok, false);
  if (!sized.ok) assert.equal(sized.reason, 'size-mismatch');

  const hashed = verifyPayloadInventory(files, [{ ...files[0], sha256: sha256Hex('other') }, files[1]]);
  assert.equal(hashed.ok, false);
  if (!hashed.ok) assert.equal(hashed.reason, 'hash-mismatch');

  const caseAlias = verifyPayloadInventory(files, [files[0], files[1], { ...files[0], path: 'A/ONE.md' }]);
  assert.equal(caseAlias.ok, false);
  if (!caseAlias.ok) assert.equal(caseAlias.reason, 'duplicate-path');
});

// ---------------------------------------------------------------------------
// Content filter
// ---------------------------------------------------------------------------

test('serializer accepts only supported kinds and rewrites settings through the allowlist', () => {
  const accepted = serializeSnapshotFiles([
    file('bots/one/notes.md', '# Notes\nsafe memory text\n'),
    file('bots/one/extra.txt', 'plain text\n', 'text'),
    file('bots/one/settings.json', JSON.stringify({
      language: 'th',
      theme: 'dark',
      notifications: { backupFailure: true, all: false },
      backup: { enabled: true, time: '03:00', cadenceDays: 1, dailyKeepDays: 14 },
    }), 'settings-json'),
  ]);
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.files.length, 3);
  const settings = accepted.files.find((entry) => entry.kind === 'settings-json');
  assert.ok(settings);
  const parsed = JSON.parse(settings.buffer.toString('utf8'));
  assert.deepEqual(Object.keys(parsed), ['backup', 'language', 'notifications', 'theme']);
  assert.equal(parsed.backup.dailyKeepDays, 14);
  assert.equal(accepted.bytes, accepted.files.reduce((total, entry) => total + entry.bytes, 0));
});

test('serializer fails closed on unsafe kinds, names, bytes, settings and secrets', () => {
  const cases: Array<[SnapshotFileInput | null, string]> = [
    [null, 'invalid-input'],
    [{ kind: 'binary' as never, path: 'a.bin', content: 'x' }, 'unsupported-kind'],
    [file('bots/.env', 'SAFE=1', 'text'), 'forbidden-path'],
    [file('bots/sessions.json', '{}', 'settings-json'), 'forbidden-path'],
    [file('bots/credentials.md', 'none'), 'forbidden-path'],
    [file('bots/private-token.txt', 'none', 'text'), 'forbidden-path'],
    [file('bots/notes.md', 'x', 'text'), 'forbidden-path'],
    [file('bots/notes.log', 'x', 'text'), 'forbidden-path'],
    [file('bots/notes.md', Buffer.from([0xff, 0xfe, 0x00]), 'markdown'), 'unscannable-content'],
    [file('bots/notes.md', 'bad\u0000byte'), 'unscannable-content'],
    [file('bots/notes.md', 'password: hunter2hunter2'), 'detected-secret'],
    [file('bots/notes.md', '-----BEGIN RSA PRIVATE KEY-----'), 'detected-secret'],
    [file('bots/notes.md', 'AKIAABCDEFGHIJKLMNOP'), 'detected-secret'],
    [file('bots/notes.md', 'ghp_' + 'a'.repeat(30)), 'detected-secret'],
    [file('bots/notes.md', 'sk-' + 'a'.repeat(30)), 'detected-secret'],
    [file('bots/settings.json', '{"unknown":true}', 'settings-json'), 'settings-not-allowed'],
    [file('bots/settings.json', '{"backup":{"dailyKeepDays":0}}', 'settings-json'), 'settings-not-allowed'],
    [file('bots/settings.json', '{not json', 'settings-json'), 'json-invalid'],
    [file('bots/settings.json', '{"language":"en","language":"th"}', 'settings-json'), 'json-invalid'],
    [file('bots/notes.md', 'a'.repeat(8 * 1024 * 1024 + 1)), 'too-large'],
  ];
  for (const [input, reason] of cases) {
    const result = serializeSnapshotFiles(input === null ? (null as never) : [input]);
    assert.equal(result.ok, false, JSON.stringify(input)?.slice(0, 80));
    if (!result.ok) assert.equal(result.reason, reason, JSON.stringify(input)?.slice(0, 80));
  }

  const duplicate = serializeSnapshotFiles([
    file('bots/Notes.md', 'one'),
    file('bots/notes.md', 'two'),
  ]);
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.reason, 'duplicate-path');

  const unicodeAlias = serializeSnapshotFiles([
    file('bots/caf\u00e9.md', 'one'),
    file('bots/cafe\u0301.md', 'two'),
  ]);
  assert.equal(unicodeAlias.ok, false);
  if (!unicodeAlias.ok) assert.equal(unicodeAlias.reason, 'invalid-path');
});

// ---------------------------------------------------------------------------
// Root capability
// ---------------------------------------------------------------------------

test('only exact in-process capabilities grant a backup root', async () => {
  const root = await tmpDir();
  const other = await tmpDir();

  const protectedRoots = protectedRootsFor(root);
  // Missing or malformed protected-root sets cannot mint a capability.
  const missingProtected = await validateBackupRoot({ root } as never);
  assert.equal(missingProtected.ok, false);
  if (!missingProtected.ok) assert.equal(missingProtected.reason, 'invalid-root');
  const flatProtected = await validateBackupRoot({ root, protectedRoots: [root] } as never);
  assert.equal(flatProtected.ok, false);
  if (!flatProtected.ok) assert.equal(flatProtected.reason, 'invalid-root');
  const emptyProtected = await validateBackupRoot({
    root,
    protectedRoots: { botHomes: [], install: protectedRoots.install, sharedOrSynced: [], checkout: protectedRoots.checkout },
  });
  assert.equal(emptyProtected.ok, false);
  if (!emptyProtected.ok) assert.equal(emptyProtected.reason, 'invalid-root');

  // Unknown fields (legacy ACL injection) are rejected, not used.
  const booleanProof = await validateBackupRoot({ root, protectedRoots, aclInspector: true } as never);
  assert.equal(booleanProof.ok, false);
  if (!booleanProof.ok) assert.equal(booleanProof.reason, 'invalid-root');

  const callerFunction = await validateBackupRoot({
    root,
    protectedRoots,
    aclInspector: () => ({ ok: true, ownerOnly: true, source: 'native' }),
  } as never);
  assert.equal(callerFunction.ok, false);
  if (!callerFunction.ok) assert.equal(callerFunction.reason, 'invalid-root');

  const missingRoot = await validateBackupRoot({ root: path.join(root, 'missing'), protectedRoots });
  assert.equal(missingRoot.ok, false);
  if (!missingRoot.ok) assert.equal(missingRoot.reason, 'root-missing');

  const granted = await syntheticCapability(root);
  assert.equal(isBackupRootCapability(granted), true);
  assert.equal(granted.aclSource, 'native-dacl');
  // The registry accepts only the exact frozen object it granted.
  assert.equal(isBackupRootCapability({ ...granted }), false);
  assert.equal(isBackupRootCapability(JSON.parse(JSON.stringify(granted))), false);
  assert.equal(isBackupRootCapability({ ...granted, root: other }), false);
  assert.equal(isBackupRootCapability({
    root,
    volumeRoot: path.parse(root).root,
    aclSource: 'native-dacl',
    validatedAt: Date.now(),
  }), false);
});

// ---------------------------------------------------------------------------
// Snapshot creation
// ---------------------------------------------------------------------------

const snapshotFiles = (): SnapshotFileInput[] => [
  file('bots/one/SOUL.md', '# SOUL\nBe helpful.\n'),
  file('bots/one/notes.txt', 'memory: calm\n', 'text'),
  file('bots/one/settings.json', '{"language":"en","theme":"system"}', 'settings-json'),
];

async function create(root: string, overrides: Partial<CreateBackupSnapshotOptions> = {}) {
  const capability = await syntheticCapability(root);
  return createBackupSnapshot({
    capability,
    category: 'daily-bots',
    reason: 'synthetic daily snapshot',
    files: snapshotFiles(),
    backupId: 'a'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
    ...overrides,
  });
}

test('snapshot creation stages, verifies and publishes a canonical manifest', async () => {
  const root = await tmpDir();
  const created = await create(root);
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;

  assert.equal(created.files, 3);
  assert.equal(created.manifest.consistency, 'stable');
  assert.equal(path.dirname(created.directory), path.join(root, 'daily-bots'));
  for (const entry of await readdir(created.directory)) {
    assert.ok([BACKUP_MANIFEST_FILE, BACKUP_MANIFEST_HASH_FILE, BACKUP_PAYLOAD_DIR].includes(entry));
  }
  const manifestBytes = await readFile(path.join(created.directory, BACKUP_MANIFEST_FILE));
  assert.equal(sha256Hex(manifestBytes), created.manifestSha256);
  assert.equal((await readFile(path.join(created.directory, BACKUP_MANIFEST_HASH_FILE), 'utf8')).trim(), created.manifestSha256);
  assert.equal(manifestBytes.toString('utf8'), canonicalManifestJson(created.manifest));

  const stagedEntries = await readdir(path.join(root, BACKUP_STAGING_DIR));
  assert.deepEqual(stagedEntries.filter((name) => name.endsWith('.partial')), []);

  const capability = await syntheticCapability(root);
  const verified = await verifyBackupSnapshot({
    capability,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.manifest.bytes, created.bytes);

  await assert.rejects(
    verifySnapshotDirectory(capability, path.join(root, 'missing-snapshot')),
    (error: Error & { reason?: string }) => error.name === 'SnapshotEngineError',
  );
  const directlyVerified = await verifySnapshotDirectory(capability, created.directory);
  assert.equal(directlyVerified.manifest.backupId, 'a'.repeat(32));
});

test('snapshot creation never overwrites an existing snapshot or removes known-good data', async () => {
  const root = await tmpDir();
  const first = await create(root);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const firstManifest = await readFile(path.join(first.directory, BACKUP_MANIFEST_FILE));
  const firstPayload = await readFile(path.join(first.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'notes.txt'));

  const second = await create(root);
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.code, 'TARGET_EXISTS');
  assert.equal(second.stagedCleaned, true);

  assert.equal((await readFile(path.join(first.directory, BACKUP_MANIFEST_FILE))).equals(firstManifest), true);
  assert.equal((await readFile(path.join(first.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'notes.txt'))).equals(firstPayload), true);
});

test('a rejected payload creates no staging attempt and preserves prior snapshots', async () => {
  const root = await tmpDir();
  const first = await create(root);
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const rejected = await create(root, {
    backupId: 'b'.repeat(32),
    files: [file('bots/one/sessions.json', '{"token":"x"}', 'settings-json')],
  });
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.code, 'FILTER_REJECTED');
  assert.equal(rejected.reason, 'forbidden-path');

  assert.equal(fs.existsSync(path.join(root, 'daily-bots', '2026-12-07T03-00-00Z--daily-bots--' + 'b'.repeat(32))), false);
  const stagedEntries = await readdir(path.join(root, BACKUP_STAGING_DIR));
  assert.deepEqual(stagedEntries.filter((name) => name.endsWith('.partial')), []);

  const capability = await syntheticCapability(root);
  const verified = await verifyBackupSnapshot({
    capability,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  assert.equal(verified.ok, true);
});

test('forged capabilities and legacy ACL options are rejected', async () => {
  const root = await tmpDir();
  const capability = await syntheticCapability(root);
  const forged = await createBackupSnapshot({
    capability: { root, volumeRoot: path.parse(root).root, aclSource: 'native-dacl', validatedAt: Date.now() },
    category: 'daily-bots',
    reason: 'synthetic',
    files: snapshotFiles(),
    backupId: 'c'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(forged.ok, false);
  if (!forged.ok) assert.equal(forged.code, 'ROOT_CAPABILITY_REQUIRED');

  const cloned = await createBackupSnapshot({
    capability: { ...capability },
    category: 'daily-bots',
    reason: 'synthetic',
    files: snapshotFiles(),
    backupId: 'c'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(cloned.ok, false);
  if (!cloned.ok) assert.equal(cloned.code, 'ROOT_CAPABILITY_REQUIRED');

  const serialized = await createBackupSnapshot({
    capability: JSON.parse(JSON.stringify(capability)) as BackupRootCapability,
    category: 'daily-bots',
    reason: 'synthetic',
    files: snapshotFiles(),
    backupId: 'c'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(serialized.ok, false);
  if (!serialized.ok) assert.equal(serialized.code, 'ROOT_CAPABILITY_REQUIRED');

  const legacyCreate = await createBackupSnapshot({
    capability,
    category: 'daily-bots',
    reason: 'synthetic',
    files: snapshotFiles(),
    backupId: 'c'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
    allowSyntheticAcl: true,
  } as never);
  assert.equal(legacyCreate.ok, false);
  if (!legacyCreate.ok) assert.equal(legacyCreate.code, 'INVALID_INPUT');

  const legacyVerify = await verifyBackupSnapshot({
    capability,
    category: 'daily-bots',
    backupId: 'c'.repeat(32),
    allowSyntheticAcl: true,
  } as never);
  assert.equal(legacyVerify.ok, false);
  if (!legacyVerify.ok) assert.equal(legacyVerify.code, 'INVALID_INPUT');
});

test('snapshot creation honours the process lock and cleans only its own failed attempt', async () => {
  const root = await tmpDir();
  const capability = await syntheticCapability(root);
  const lockRoot = path.join(root, BACKUP_STAGING_DIR, 'locks');
  await mkdir(lockRoot, { recursive: true });
  const held = await acquireProcessLock({ root: lockRoot, name: 'backup-snapshot', timeoutMs: 0 });
  assert.equal(held.ok, true);
  if (!held.ok) return;
  const blocked = await create(root);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'LOCKED');
  const released = await held.lease.release();
  assert.equal(released.ok, true);

  const first = await create(root);
  assert.equal(first.ok, true);
  if (!first.ok) return;

  // A failure injected after the attempt directory exists must clean only that
  // attempt; the known-good snapshot and unrelated staging entries survive.
  const stagingDir = path.join(root, BACKUP_STAGING_DIR);
  await mkdir(path.join(stagingDir, 'unrelated'), { recursive: true });
  await writeFile(path.join(stagingDir, 'unrelated', 'keep.txt'), 'keep', 'utf8');
  const failed = await withInjectedWriteFailure(() => create(root, {
    backupId: 'd'.repeat(32),
  }));
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.code, 'WRITE_FAILED');
    assert.equal(failed.stagedCleaned, true);
  }
  const stagedEntries = await readdir(stagingDir);
  assert.deepEqual(stagedEntries.filter((name) => name.endsWith('.partial')), []);
  assert.ok(stagedEntries.includes('unrelated'));
  assert.equal(await readFile(path.join(stagingDir, 'unrelated', 'keep.txt'), 'utf8'), 'keep');

  const capabilityAfter = await syntheticCapability(root);
  const verified = await verifyBackupSnapshot({
    capability: capabilityAfter,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  assert.equal(verified.ok, true);
  assert.ok(capability);
});

test('missing optional files produce a partial manifest without failing the snapshot', async () => {
  const root = await tmpDir();
  const created = await create(root, {
    missingOptional: ['bots/one/optional-memory.md'],
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.manifest.consistency, 'partial');
  assert.deepEqual(created.manifest.missingOptional, ['bots/one/optional-memory.md']);
});

test('tampered manifests and payloads fail verification', async () => {
  const root = await tmpDir();
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);

  const manifestPath = path.join(created.directory, BACKUP_MANIFEST_FILE);
  const original = await readFile(manifestPath);
  await rm(manifestPath);
  await writeFile(manifestPath, Buffer.concat([original, Buffer.from('\n')]));
  const tampered = await verifyBackupSnapshot({
    capability,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.code, 'VERIFY_FAILED');

  await rm(manifestPath);
  await writeFile(manifestPath, original);
  const payloadExtra = path.join(created.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'extra.md');
  await writeFile(payloadExtra, 'unexpected', 'utf8');
  const extra = await verifyBackupSnapshot({
    capability,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.code, 'VERIFY_FAILED');
});

test('manifest, serializer and inventory reject file-versus-directory prefix collisions', () => {
  const files = [
    { path: 'bots/a.md', bytes: 5, sha256: sha256Hex('hello') },
    { path: 'bots/a.md/b.md', bytes: 5, sha256: sha256Hex('hello') },
  ];
  const parsed = parseBackupManifest(manifest({ bytes: 10, files }));
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.reason, 'path-prefix');

  const filtered = serializeSnapshotFiles([
    file('bots/a.md', 'hello'),
    file('bots/a.md/b.md', 'hello'),
  ]);
  assert.equal(filtered.ok, false);
  if (!filtered.ok) assert.equal(filtered.reason, 'path-prefix');

  const inventory = verifyPayloadInventory(
    [{ path: 'bots/a.md', bytes: 5, sha256: sha256Hex('hello') }],
    [
      { path: 'bots/a.md', bytes: 5, sha256: sha256Hex('hello') },
      { path: 'bots/a.md/b.md', bytes: 5, sha256: sha256Hex('hello') },
    ],
  );
  assert.equal(inventory.ok, false);
  if (!inventory.ok) assert.equal(inventory.reason, 'path-prefix');
});

test('manifest metadata and missing optional paths are filtered before staging', async () => {
  const root = await tmpDir();
  const secretReason = await create(root, { reason: 'password: hunter2hunter2' });
  assert.equal(secretReason.ok, false);
  if (!secretReason.ok) {
    assert.equal(secretReason.code, 'FILTER_REJECTED');
    assert.equal(secretReason.reason, 'detected-secret');
  }

  const secretSlug = await create(root, { slug: `sk-${'a'.repeat(24)}` });
  assert.equal(secretSlug.ok, false);
  if (!secretSlug.ok) {
    assert.equal(secretSlug.code, 'FILTER_REJECTED');
    assert.equal(secretSlug.reason, 'detected-secret');
  }

  const forbiddenOptional = await create(root, { missingOptional: ['bots/sessions.json'] });
  assert.equal(forbiddenOptional.ok, false);
  if (!forbiddenOptional.ok) {
    assert.equal(forbiddenOptional.code, 'FILTER_REJECTED');
    assert.equal(forbiddenOptional.reason, 'forbidden-path');
  }

  const secretOptional = await create(root, { missingOptional: [`bots/ghp_${'a'.repeat(30)}.md`] });
  assert.equal(secretOptional.ok, false);
  if (!secretOptional.ok) {
    assert.equal(secretOptional.code, 'FILTER_REJECTED');
    assert.equal(secretOptional.reason, 'detected-secret');
  }
  assert.equal(fs.existsSync(path.join(root, BACKUP_STAGING_DIR)), false);
});

test('settings duplicate keys with unicode escapes and BOM byte accounting are handled', async () => {
  const escapedDuplicate = serializeSnapshotFiles([
    file('bots/settings.json', '{"language":"en","l\\u0061nguage":"th"}', 'settings-json'),
  ]);
  assert.equal(escapedDuplicate.ok, false);
  if (!escapedDuplicate.ok) assert.equal(escapedDuplicate.reason, 'json-invalid');

  const bom = serializeSnapshotFiles([
    file('bots/settings.json', '\uFEFF{"language":"en"}', 'settings-json'),
  ]);
  assert.equal(bom.ok, true);
  if (!bom.ok) return;
  assert.equal(bom.bytes, bom.files[0].bytes);

  const root = await tmpDir();
  const created = await create(root, {
    files: [file('bots/one/settings.json', '\uFEFF{"language":"en"}', 'settings-json')],
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  assert.equal(created.bytes, created.manifest.files[0].bytes);
  const capability = await syntheticCapability(root);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'a'.repeat(32) });
  assert.equal(verified.ok, true);
});

test('verifyBackupSnapshot rejects a manifest identity that differs from the lookup', async () => {
  const root = await tmpDir();
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const renamed = path.join(path.dirname(created.directory), `2026-12-07T03-00-00Z--daily-bots--${'e'.repeat(32)}`);
  await fs.promises.rename(created.directory, renamed);
  const capability = await syntheticCapability(root);
  const wrongId = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'e'.repeat(32) });
  assert.equal(wrongId.ok, false);
  if (!wrongId.ok) assert.equal(wrongId.code, 'VERIFY_FAILED');
  if (!wrongId.ok) assert.equal(wrongId.reason, 'identity-mismatch');

  const otherCategory = path.join(root, 'update');
  await mkdir(otherCategory, { recursive: true });
  const moved = path.join(otherCategory, path.basename(renamed));
  await fs.promises.rename(renamed, moved);
  const wrongCategory = await verifyBackupSnapshot({ capability, category: 'update', backupId: 'e'.repeat(32) });
  assert.equal(wrongCategory.ok, false);
  if (!wrongCategory.ok) assert.equal(wrongCategory.reason, 'identity-mismatch');
});

test('reverifyLocalCopyUnderLock rejects payload corruption, replacement and removal after first verification', async () => {
  for (const change of ['corrupt', 'swap', 'remove'] as const) {
    const root = await tmpDir(`orca-reverify-${change}-`);
    const created = await create(root);
    assert.equal(created.ok, true);
    if (!created.ok) continue;
    const capability = await syntheticCapability(root);
    const first = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: created.manifest.backupId });
    assert.equal(first.ok, true);
    if (!first.ok) continue;
    const payload = path.join(created.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'SOUL.md');
    if (change === 'corrupt') await writeFile(payload, '# changed\n');
    if (change === 'swap') {
      const moved = `${created.directory}.old`;
      await fs.promises.rename(created.directory, moved);
      await fs.promises.mkdir(created.directory, { recursive: true });
    }
    if (change === 'remove') await rm(created.directory, { recursive: true, force: true });
    const result = await reverifyLocalCopyUnderLock({ capability, localCopy: first.verifiedCopy, operationLock: operationLease(async () => true) });
    assert.equal(result.ok, false, change);
  }
});

test('reverifyLocalCopyUnderLock refuses a different valid snapshot with the same lookup identity', async () => {
  const root = await tmpDir('orca-reverify-valid-swap-');
  const firstCreated = await create(root, { files: [file('bots/one/SOUL.md', '# first\n')] });
  assert.equal(firstCreated.ok, true);
  if (!firstCreated.ok) return;
  const capability = await syntheticCapability(root);
  const first = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: firstCreated.manifest.backupId });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const otherId = 'b'.repeat(32);
  const secondCreated = await create(root, { backupId: otherId, files: [file('bots/one/SOUL.md', '# second\n')] });
  assert.equal(secondCreated.ok, true);
  if (!secondCreated.ok) return;
  const secondDirectory = secondCreated.directory;
  await fs.promises.rename(firstCreated.directory, `${firstCreated.directory}.held`);
  await fs.promises.rename(secondDirectory, firstCreated.directory);
  // Re-write the valid second snapshot's manifest ID so the category + ID lookup
  // still resolves to this directory while its contents differ from the proof.
  const sourceDir = `${firstCreated.directory}.held`;
  const sourceManifest = await readFile(path.join(sourceDir, BACKUP_MANIFEST_FILE), 'utf8');
  const raw = JSON.parse(sourceManifest) as Record<string, unknown>;
  raw.backupId = firstCreated.manifest.backupId;
  raw.files = [{ path: 'bots/one/SOUL.md', bytes: 9, sha256: sha256Hex('# second\n') }];
  raw.bytes = 9;
  const replacement = path.join(firstCreated.directory, BACKUP_MANIFEST_FILE);
  const replacementManifest = parseBackupManifest(raw);
  assert.equal(replacementManifest.ok, true);
  if (!replacementManifest.ok) return;
  const replacementBytes = Buffer.from(canonicalManifestJson(replacementManifest.manifest));
  await writeFile(replacement, replacementBytes);
  await writeFile(path.join(firstCreated.directory, BACKUP_MANIFEST_HASH_FILE), `${sha256Hex(replacementBytes)}\n`);
  const payload = path.join(firstCreated.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'SOUL.md');
  await writeFile(payload, '# second\n');
  const result = await reverifyLocalCopyUnderLock({ capability, localCopy: first.verifiedCopy, operationLock: operationLease(async () => true) });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'snapshot-changed');
});

test('reverifyLocalCopyUnderLock requires a true lock assertion before and after disk verification', async () => {
  const root = await tmpDir('orca-reverify-lock-');
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const first = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: created.manifest.backupId });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  let calls = 0;
  const beforeLost = await reverifyLocalCopyUnderLock({ capability, localCopy: first.verifiedCopy, operationLock: operationLease(async () => { calls += 1; return false; }) });
  assert.equal(beforeLost.ok, false);
  assert.equal(calls, 1);
  calls = 0;
  const duringLost = await reverifyLocalCopyUnderLock({ capability, localCopy: first.verifiedCopy, operationLock: operationLease(async () => { calls += 1; return calls === 1; }) });
  assert.equal(duringLost.ok, false);
  assert.equal(calls, 2);
});

test('reverifyLocalCopyUnderLock refuses an expired root capability like verifyBackupSnapshot', async () => {
  const root = await tmpDir('orca-reverify-expiry-');
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const first = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: created.manifest.backupId });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const realNow = Date.now;
  try {
    Date.now = () => capability.validatedAt + 5 * 60 * 1000 + 1;
    const result = await reverifyLocalCopyUnderLock({ capability, localCopy: first.verifiedCopy, operationLock: operationLease(async () => true) });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'capability-expired');
  } finally {
    Date.now = realNow;
  }
});

test('openVerifiedBackupReader returns the exact checked payload buffer for B2 to write', async () => {
  const root = await tmpDir('orca-read-verified-');
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: created.manifest.backupId });
  assert.equal(verified.ok, true);
  if (!verified.ok) return;
  const opened = await openVerifiedBackupReader({
    capability,
    localCopy: verified.verifiedCopy,
    operationLock: operationLease(async () => true),
  });
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  const read = await readVerifiedBackupFile(opened.reader, 'bots/one/SOUL.md');
  assert.equal(read.ok, true);
  if (read.ok) {
    assert.equal(read.bytes.toString('utf8'), '# SOUL\nBe helpful.\n');
    assert.equal(read.sha256, sha256Hex(read.bytes));
    assert.equal(read.bytes.length, opened.reader.verifiedCopy.manifest.files.find((entry) => entry.path === read.relativePath)?.bytes);
  }
  opened.reader.close();
  const closed = await readVerifiedBackupFile(opened.reader, 'bots/one/SOUL.md');
  assert.equal(closed.ok, false);
  if (!closed.ok) assert.equal(closed.reason, 'reader-closed');
});

test('opened backup reader detects file changes, file swaps, folder swaps and lease loss without reopening the pack', async () => {
  for (const change of ['file', 'file-swap', 'folder', 'lease'] as const) {
    const root = await tmpDir(`orca-reader-${change}-`);
    const created = await create(root);
    assert.equal(created.ok, true);
    if (!created.ok) continue;
    const capability = await syntheticCapability(root);
    const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: created.manifest.backupId });
    assert.equal(verified.ok, true);
    if (!verified.ok) continue;
    let owned = true;
    const opened = await openVerifiedBackupReader({ capability, localCopy: verified.verifiedCopy, operationLock: operationLease(async () => owned) });
    assert.equal(opened.ok, true);
    if (!opened.ok) continue;
    const payloadPath = path.join(created.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'SOUL.md');
    if (change === 'file') await writeFile(payloadPath, '# altered\n');
    if (change === 'file-swap') {
      const replacement = path.join(root, 'replacement.txt');
      await writeFile(replacement, '# swapped\n');
      await rm(payloadPath);
      await fs.promises.rename(replacement, payloadPath);
    }
    if (change === 'folder') {
      await fs.promises.rename(created.directory, `${created.directory}.held`);
      await mkdir(created.directory);
    }
    if (change === 'lease') owned = false;
    const result = await readVerifiedBackupFile(opened.reader, 'bots/one/SOUL.md');
    assert.equal(result.ok, false, change);
    if (!result.ok) assert.equal(result.reason, change === 'file' || change === 'file-swap' ? 'hash-mismatch' : change === 'folder' ? 'folder-changed' : 'lock-not-owned');
    opened.reader.close();
  }
});

test('one open verifies a 2,000-file pack once, reads each file once, and survives mid-operation capability expiry', async (t) => {
  const root = await tmpDir('orca-reader-large-');
  const count = 2_000;
  const content = Buffer.alloc(17_500, 0x61);
  const files = Array.from({ length: count }, (_, index) => file(`bots/large/file-${String(index).padStart(4, '0')}.txt`, content, 'text'));
  const created = await create(root, { files });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const initial = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: created.manifest.backupId });
  assert.equal(initial.ok, true);
  if (!initial.ok) return;
  let leaseChecks = 0;
  const lease = operationLease(async () => { leaseChecks += 1; return true; });
  const originalOpen = fs.openSync;
  const payloadOpenCounts = new Map<string, number>();
  try {
    fs.openSync = ((target: fs.PathLike, ...args: unknown[]) => {
      const targetPath = String(target);
      if (targetPath.startsWith(path.join(created.directory, BACKUP_PAYLOAD_DIR) + path.sep)) {
        payloadOpenCounts.set(targetPath, (payloadOpenCounts.get(targetPath) ?? 0) + 1);
      }
      return (originalOpen as (...input: unknown[]) => number)(target, ...args);
    }) as typeof fs.openSync;
    const started = process.hrtime.bigint();
    const opened = await openVerifiedBackupReader({ capability, localCopy: initial.verifiedCopy, operationLock: lease });
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    assert.equal(leaseChecks, 2, 'one reader open performs one full verification under lock');
    leaseChecks = 0;
    const realNow = Date.now;
    Date.now = () => capability.validatedAt + 6 * 60 * 1000;
    try {
      for (const entry of opened.reader.verifiedCopy.manifest.files) {
        const read = await readVerifiedBackupFile(opened.reader, entry.path);
        assert.equal(read.ok, true, entry.path);
        if (read.ok) assert.equal(read.bytes.length, content.length);
      }
    } finally {
      Date.now = realNow;
    }
    opened.reader.close();
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    assert.equal(payloadOpenCounts.size, count);
    assert.ok([...payloadOpenCounts.values()].every((opens) => opens === 2), 'each payload is opened once during the full verification and once for its reader call');
    assert.equal(leaseChecks, 2 * count, 'each reader call checks the lease before and after its one-file read');
    t.diagnostic(`2,000-file reader run: ${(count * content.length / 1024 / 1024).toFixed(1)} MiB in ${elapsedMs.toFixed(0)} ms; one pack open, ${count} one-file reads; elapsed time is informational`);
  } finally {
    fs.openSync = originalOpen;
  }
});

test('verification rejects an oversized payload file and a hard-linked payload file', async (t) => {
  const root = await tmpDir();
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const payloadFile = path.join(created.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'notes.txt');

  try {
    fs.linkSync(payloadFile, path.join(root, 'hardlink-probe'));
    if (fs.lstatSync(payloadFile).nlink <= 1) {
      t.skip('platform does not report hard link counts');
      return;
    }
    const hardlinked = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'a'.repeat(32) });
    assert.equal(hardlinked.ok, false);
    if (!hardlinked.ok) assert.equal(hardlinked.reason, 'hardlink');
    fs.unlinkSync(path.join(root, 'hardlink-probe'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EXDEV') throw error;
    t.skip(`hardlink creation unavailable: ${code}`);
    return;
  }

  await writeFile(payloadFile, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
  const oversized = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'a'.repeat(32) });
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.reason, 'too-large');
});

test('verification rejects a symlinked manifest.sha256', async (t) => {
  const root = await tmpDir();
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const hashPath = path.join(created.directory, BACKUP_MANIFEST_HASH_FILE);
  const outside = path.join(root, 'outside-hash.txt');
  await writeFile(outside, await readFile(hashPath, 'utf8'), 'utf8');
  await rm(hashPath);
  try {
    fs.symlinkSync(outside, hashPath, 'file');
  } catch (error) {
    t.skip(`link creation unavailable: ${(error as NodeJS.ErrnoException).code}`);
    return;
  }
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'a'.repeat(32) });
  assert.equal(verified.ok, false);
  if (!verified.ok) {
    assert.equal(verified.code, 'VERIFY_FAILED');
    assert.equal(verified.reason, 'link');
  }
});

test('manifest categories stay a strict DESIGN section 6 enum', () => {
  assert.deepEqual([...BACKUP_CATEGORIES], ['daily-bots', 'pre-change', 'update', 'pre-delete', 'migration', 'git-bundles']);
  for (const category of BACKUP_CATEGORIES) {
    const parsed = parseBackupManifest(manifest({ category }));
    assert.equal(parsed.ok, true, category);
  }
  const bad = parseBackupManifest(manifest({ category: 'weekly' }));
  assert.equal(bad.ok, false);
});


// ---------------------------------------------------------------------------
// B1b: limits, secret approval, partial packs and large home walk
// ---------------------------------------------------------------------------

test('manifest stores bot identity and structured partial omissions without secret values', () => {
  const partial = parseBackupManifest(manifest({
    botId: 'bot_abc-123',
    botName: 'sunday',
    files: [],
    bytes: 0,
    omissions: [
      { path: 'notes.md', folder: null, reason: 'unapproved-secret', lines: [3, 2, 2] },
      { path: null, folder: 'data', reason: 'unsafe-name', unrecordable: true },
    ],
    consistency: 'partial',
  }));
  assert.equal(partial.ok, true);
  if (!partial.ok) return;
  assert.equal(partial.manifest.botId, 'bot_abc-123');
  assert.equal(partial.manifest.botName, 'sunday');
  assert.equal(partial.manifest.consistency, 'partial');
  assert.deepEqual(partial.manifest.omissions[0].lines, [2, 3]);
  assert.equal(partial.manifest.omissions[1].unrecordable, true);
  assert.equal(canonicalManifestJson(partial.manifest), canonicalManifestJson(parseBackupManifest(partial.manifest).ok ? (parseBackupManifest(partial.manifest) as { ok: true; manifest: BackupManifest }).manifest : partial.manifest));

  const invalid: Array<[Record<string, unknown>, string]> = [
    [{ botId: 'bad bot' }, 'bot-id'],
    [{ botName: 'a/b' }, 'bot-name'],
    [{ botName: '.hidden' }, 'bot-name'],
    [{ omissions: [{ path: 'x.md', folder: null, reason: 'mystery' }] }, 'omissions'],
    [{ omissions: [{ path: null, folder: '', reason: 'unsafe-name' }], consistency: 'partial' }, 'omissions'],
    [{ omissions: [{ path: 'x.md', folder: null, reason: 'unsafe-name', unrecordable: true }], consistency: 'partial' }, 'omissions'],
    [{ omissions: [{ path: 'x.md', folder: null, reason: 'binary', lines: [1] }], consistency: 'partial' }, 'omissions'],
    [{ omissions: [{ path: 'x.md', folder: 'a/../b', reason: 'binary' }], consistency: 'partial' }, 'omissions'],
    [{ omissions: [{ path: 'bots/notes.md', folder: null, reason: 'binary' }], consistency: 'partial' }, 'omissions'],
    [{ omissions: [{ path: 'x.md', folder: null, reason: 'binary' }] }, 'consistency'],
  ];
  for (const [override, reason] of invalid) {
    const parsed = parseBackupManifest(manifest(override));
    assert.equal(parsed.ok, false, JSON.stringify(override));
    if (!parsed.ok) assert.equal(parsed.reason, reason, JSON.stringify(override));
  }
});

test('manifest parser enforces the updated 8192 entries / 128 MiB total / 16 MiB manifest limits', async () => {
  assert.equal(BACKUP_MAX_ENTRIES, 8192);
  assert.equal(BACKUP_MAX_FILE_BYTES, 8 * 1024 * 1024);
  assert.equal(BACKUP_MAX_TOTAL_BYTES, 128 * 1024 * 1024);
  assert.equal(BACKUP_MAX_MANIFEST_BYTES, 16 * 1024 * 1024);

  const huge = parseBackupManifest(manifest({
    bytes: BACKUP_MAX_TOTAL_BYTES + 1,
    files: [{ path: 'big.txt', bytes: BACKUP_MAX_TOTAL_BYTES + 1, sha256: sha256Hex('') }],
  }));
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.equal(huge.reason, 'total-bytes');

  const tooManyFiles = Array.from({ length: BACKUP_MAX_ENTRIES + 1 }, (_, index) => ({
    path: `f-${index}.txt`, bytes: 0, sha256: sha256Hex(''),
  }));
  const many = parseBackupManifest(manifest({ bytes: 0, files: tooManyFiles }));
  assert.equal(many.ok, false);
  if (!many.ok) assert.equal(many.reason, 'too-many-files');

  const root = await tmpDir();
  const directory = path.join(root, 'daily-bots', 'oversized-manifest');
  await mkdir(path.join(directory, BACKUP_PAYLOAD_DIR), { recursive: true });
  const largeManifest = Buffer.alloc(BACKUP_MAX_MANIFEST_BYTES + 1, 0x61);
  await writeFile(path.join(directory, BACKUP_MANIFEST_FILE), largeManifest);
  await writeFile(path.join(directory, BACKUP_MANIFEST_HASH_FILE), `${sha256Hex(largeManifest)}\n`, 'utf8');
  await assert.rejects(
    verifySnapshotDirectory(await syntheticCapability(root), directory),
    (error: Error & { reason?: string }) => error.name === 'SnapshotEngineError' && error.reason === 'manifest-size',
  );
});

test('secret scanner maps multiline matches to numbered lines and masks values', () => {
  const secretValue = 'syntheticSecret12345';
  const text = `line one\npassword:\n  ${secretValue}\nline four\n`;
  const scan = scanSecretText(text);
  assert.equal(scan.matched, true);
  assert.deepEqual(scan.hiddenLines, [2, 3]);
  const finding = scan.findings.find((entry) => entry.startLine === 2 && entry.endLine === 3);
  assert.ok(finding);
  assert.deepEqual(finding.lines, [2, 3]);
  assert.equal(finding.lineSha256, sha256Hex(`password:\n  ${secretValue}`));
  assert.equal(JSON.stringify(scan).includes(secretValue), false);
  assert.equal(JSON.stringify(scan).includes('password'), false);

  const masked = maskSecretLines(text, scan.hiddenLines);
  assert.equal(masked.split('\n').length, text.split('\n').length);
  assert.equal(masked.includes(secretValue), false);
  assert.equal(masked.includes('password:'), false);
  assert.equal(masked.includes('line four'), true);
  assert.equal(scanSecretText('harmless notes\n').matched, false);
  assert.equal(scanSecretText('').matched, false);

  const token = `ghp_${'a'.repeat(30)}`;
  const pathScan = scanSecretPathLabel(`notes/${token}.md`);
  assert.equal(pathScan.matched, true);
  assert.equal(pathScan.maskedLabel, 'notes/[masked].md');
  assert.equal(pathScan.maskedLabel.includes(token), false);
  const clean = scanSecretPathLabel('notes/plain.md');
  assert.deepEqual(clean, { matched: false, maskedLabel: 'notes/plain.md' });
});

test('secret approvals persist by bot/path/scannerRevision/line hash and preserve/expire correctly', async () => {
  const secretValue = 'syntheticSecret12345';
  const notesText = `line one\npassword:\n  ${secretValue}\nline four\n`;
  const home = await tmpDir('bot-approval-home-');
  await mkdir(path.join(home, 'data'), { recursive: true });
  await writeFile(path.join(home, 'notes.md'), notesText, 'utf8');
  await writeFile(path.join(home, 'stable.md'), 'plain text\n', 'utf8');
  await writeFile(path.join(home, 'data', 'keep.json'), '\uFEFF{"ok": true}\r\n', 'utf8');
  await writeFile(path.join(home, 'scripts.py'), 'print("hi")\n', 'utf8');
  await writeFile(path.join(home, 'AGENTS.md'), 'managed wrapper\n', 'utf8');
  await writeFile(path.join(home, 'CLAUDE.md'), 'managed wrapper\n', 'utf8');
  await writeFile(path.join(home, 'bot.json'), '{"managed":true}\n', 'utf8');
  await writeFile(path.join(home, '.env'), 'SAFE=1\n', 'utf8');
  await writeFile(path.join(home, 'sessions.json'), '{"session":"synthetic"}\n', 'utf8');
  await mkdir(path.join(home, 'keys'), { recursive: true });
  await writeFile(path.join(home, 'keys', 'id.pem'), 'synthetic key\n', 'utf8');
  await mkdir(path.join(home, '.cache'), { recursive: true });
  await writeFile(path.join(home, '.cache', 'entry.md'), 'cached\n', 'utf8');
  await mkdir(path.join(home, 'logs'), { recursive: true });
  await writeFile(path.join(home, 'logs', 'raw.txt'), 'raw\n', 'utf8');
  await mkdir(path.join(home, 'tmp'), { recursive: true });
  await writeFile(path.join(home, 'tmp', 'scratch.md'), 'scratch\n', 'utf8');
  await writeFile(path.join(home, '.oabc-stage-1.md'), 'stage\n', 'utf8');
  const nameSecret = `data/ghp_${'a'.repeat(30)}.md`;
  await writeFile(path.join(home, ...nameSecret.split('/')), 'plain name content\n', 'utf8');
  await mkdir(path.join(home, 'skills', 'model-profile'), { recursive: true });
  await writeFile(path.join(home, 'skills', 'model-profile', 'SKILL.md'), '# skill\n', 'utf8');

  const initial = await scanBotBackupHome({ homeRoot: home, botId: 'bot_demo', botName: 'sunday' });
  assert.equal(initial.ok, true);
  if (!initial.ok) return;
  assert.equal(initial.partial, true);
  assert.equal(initial.consistency, 'partial');
  assert.deepEqual(initial.files.map((entry) => entry.path).sort(), [
    'data/keep.json', 'scripts.py', 'skills/model-profile/SKILL.md', 'stable.md',
  ].sort());
  const notesFinding = initial.secretFindings.find((entry) => entry.kind === 'text' && entry.path === 'notes.md');
  assert.ok(notesFinding);
  assert.equal(notesFinding.startLine, 2);
  assert.equal(notesFinding.endLine, 3);
  assert.equal(notesFinding.approved, false);
  const nameFinding = initial.secretFindings.find((entry) => entry.kind === 'name');
  assert.ok(nameFinding);
  assert.equal(nameFinding.overridable, false);
  assert.equal(nameFinding.maskedLabel.includes('ghp_'), false);
  const serialized = JSON.stringify({ omissions: initial.omissions, findings: initial.secretFindings, files: initial.files.map((f) => ({ ...f, buffer: undefined })) });
  assert.equal(serialized.includes(secretValue), false);
  assert.equal(serialized.includes('ghp_'), false);
  assert.ok(initial.omissions.some((entry) => entry.path === 'notes.md' && entry.reason === 'unapproved-secret' && JSON.stringify(entry.lines) === '[2,3]'));
  assert.ok(initial.omissions.some((entry) => entry.path === null && entry.folder === 'data' && entry.reason === 'name-secret' && entry.unrecordable === true));
  const excludedText = JSON.stringify(initial.excluded);
  for (const name of ['AGENTS.md', 'CLAUDE.md', 'bot.json', '.env', 'sessions.json', 'keys/id.pem', '.cache', 'logs', 'tmp', '.oabc-stage-1.md']) {
    assert.equal(excludedText.includes(name), true, name);
  }
  assert.equal(initial.omissions.some((entry) => entry.path !== null && excludedText.includes(entry.path)), false);
  assert.equal(initial.files.some((entry) => entry.path === 'notes.md' || entry.path === nameSecret), false);
  const notesFile = initial.files.find((entry) => entry.path === 'notes.md');
  assert.equal(notesFile, undefined);

  const preview = await previewBotBackupHome({ homeRoot: home, botId: 'bot_demo', botName: 'sunday' });
  assert.equal(preview.ok, true);
  if (preview.ok) {
    assert.equal(preview.preview.partial, true);
    assert.equal('buffer' in preview.preview.files[0], false);
    assert.equal(preview.preview.omissions.length, initial.omissions.length);
  }

  const record = createSecretApproval({
    botId: 'bot_demo',
    path: 'notes.md',
    lineSha256: notesFinding.lineSha256!,
    approvedAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(record.ok, true);
  if (!record.ok) return;
  assert.equal(JSON.stringify(record.value).includes(secretValue), false);
  const emptyPath = path.join(await tmpDir('approvals-'), 'rules', 'secret-approvals.json');
  await mkdir(path.dirname(emptyPath), { recursive: true });
  const missing = await loadSecretApprovalStore(emptyPath);
  assert.equal(missing.ok, true);
  if (!missing.ok) return;
  assert.deepEqual(missing.value.approvals, []);
  const added = addSecretApproval(missing.value, {
    botId: 'bot_demo',
    path: 'notes.md',
    lineSha256: notesFinding.lineSha256!,
    approvedAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  const saved = await saveSecretApprovalStore(emptyPath, added.value);
  assert.equal(saved.ok, true);
  const loaded = await loadSecretApprovalStore(emptyPath);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;
  assert.equal(loaded.value.approvals.length, 1);
  assert.equal(serializeSecretApprovalStore(loaded.value).includes(secretValue), false);
  assert.equal(loaded.value.approvals[0].scannerRevision, BACKUP_SECRET_SCANNER_REVISION);
  assert.equal(parseSecretApprovalStore({ schemaVersion: 1, approvals: [{ machine: 'x' }] }).ok, false);
  assert.equal(parseSecretApprovalStore({ schemaVersion: 1, approvals: [loaded.value.approvals[0], loaded.value.approvals[0]] }).ok, false);
  assert.equal(isSecretFindingApproved('bot_demo', 'notes.md', { lineSha256: notesFinding.lineSha256! }, loaded.value.approvals), true);

  const approvedScan = await scanBotBackupHome({
    homeRoot: home, botId: 'bot_demo', botName: 'sunday', approvals: loaded.value.approvals,
  });
  assert.equal(approvedScan.ok, true);
  if (!approvedScan.ok) return;
  const includedNotes = approvedScan.files.find((entry) => entry.path === 'notes.md');
  assert.ok(includedNotes);
  assert.deepEqual(includedNotes.secretLines, [2, 3]);
  const approvedFinding = approvedScan.secretFindings.find((entry) => entry.kind === 'text' && entry.path === 'notes.md');
  assert.equal(approvedFinding?.approved, true);
  const maskedApproved = maskSecretLines(includedNotes.buffer.toString('utf8'), includedNotes.secretLines);
  assert.equal(maskedApproved.includes(secretValue), false);
  assert.equal(maskedApproved.includes('password:'), false);
  assert.equal(maskedApproved.includes('line one'), true);
  // Name matches are never overridable and an approval key with secret-like path text is rejected.
  const nameApproval = createSecretApproval({
    botId: 'bot_demo', path: nameSecret, lineSha256: sha256Hex('plain name content\n'), approvedAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(nameApproval.ok, false);
  if (!nameApproval.ok) assert.equal(nameApproval.reason, 'path-secret');
  assert.ok(approvedScan.omissions.some((entry) => entry.reason === 'name-secret' && entry.unrecordable === true));
  assert.equal(approvedScan.files.some((entry) => entry.path === nameSecret), false);

  // Unrelated edit on another line preserves the approval; matched-line edit expires it.
  const unrelated = `line one edited\npassword:\n  ${secretValue}\nline four\n`;
  await writeFile(path.join(home, 'notes.md'), unrelated, 'utf8');
  const afterUnrelated = await scanBotBackupHome({
    homeRoot: home, botId: 'bot_demo', botName: 'sunday', approvals: loaded.value.approvals,
  });
  assert.equal(afterUnrelated.ok, true);
  if (afterUnrelated.ok) {
    assert.ok(afterUnrelated.files.some((entry) => entry.path === 'notes.md'));
    assert.equal(afterUnrelated.secretFindings.find((entry) => entry.kind === 'text' && entry.path === 'notes.md')?.lineSha256, notesFinding.lineSha256);
  }
  // Moving the matched lines does not change the approval key.
  await writeFile(path.join(home, 'notes.md'), `line four\nline one edited\npassword:\n  ${secretValue}\n`, 'utf8');
  const afterMove = await scanBotBackupHome({
    homeRoot: home, botId: 'bot_demo', botName: 'sunday', approvals: loaded.value.approvals,
  });
  assert.equal(afterMove.ok, true);
  if (afterMove.ok) {
    assert.ok(afterMove.files.some((entry) => entry.path === 'notes.md'));
    const moved = afterMove.secretFindings.find((entry) => entry.kind === 'text' && entry.path === 'notes.md');
    assert.equal(moved?.startLine, 3);
    assert.equal(moved?.lineSha256, notesFinding.lineSha256);
  }

  await writeFile(path.join(home, 'notes.md'), `line one edited\npassword:\n  anotherSecret9999\nline four\n`, 'utf8');
  const afterMatchedEdit = await scanBotBackupHome({
    homeRoot: home, botId: 'bot_demo', botName: 'sunday', approvals: loaded.value.approvals,
  });
  assert.equal(afterMatchedEdit.ok, true);
  if (afterMatchedEdit.ok) {
    assert.equal(afterMatchedEdit.files.some((entry) => entry.path === 'notes.md'), false);
    assert.ok(afterMatchedEdit.omissions.some((entry) => entry.path === 'notes.md' && entry.reason === 'unapproved-secret'));
  }

  await writeFile(path.join(home, 'notes.md'), notesText, 'utf8');
  const revoked = revokeSecretApproval(loaded.value, {
    botId: 'bot_demo',
    path: 'notes.md',
    scannerRevision: BACKUP_SECRET_SCANNER_REVISION,
    lineSha256: notesFinding.lineSha256!,
  });
  assert.equal(revoked.ok, true);
  if (revoked.ok) {
    assert.deepEqual(revoked.value.approvals, []);
    const afterRevoke = await scanBotBackupHome({
      homeRoot: home, botId: 'bot_demo', botName: 'sunday', approvals: revoked.value.approvals,
    });
    assert.equal(afterRevoke.ok, true);
    if (afterRevoke.ok) assert.equal(afterRevoke.files.some((entry) => entry.path === 'notes.md'), false);
  }
  // Wrong bot, path or scanner revision cannot approve.
  for (const wrong of [
    { botId: 'bot_other', path: 'notes.md', scannerRevision: BACKUP_SECRET_SCANNER_REVISION },
    { botId: 'bot_demo', path: 'other.md', scannerRevision: BACKUP_SECRET_SCANNER_REVISION },
    { botId: 'bot_demo', path: 'notes.md', scannerRevision: 'old-scanner' },
  ]) {
    const wrongRecord = createSecretApproval({
      ...wrong,
      lineSha256: notesFinding.lineSha256!,
      approvedAt: '2026-12-07T03:00:00.000Z',
    });
    assert.equal(wrongRecord.ok, true);
    if (!wrongRecord.ok) continue;
    const wrongScan = await scanBotBackupHome({
      homeRoot: home, botId: 'bot_demo', botName: 'sunday', approvals: [wrongRecord.value],
    });
    assert.equal(wrongScan.ok, true);
    if (wrongScan.ok) assert.equal(wrongScan.files.some((entry) => entry.path === 'notes.md'), false);
  }

  // Publish a partial pack with an approved secret and check it verifies.
  const backupRoot = await tmpDir('bot-approval-backup-');
  const capability = await syntheticCapability(backupRoot);
  const packed = await createBotBackupPack({
    capability,
    homeRoot: home,
    botId: 'bot_demo',
    botName: 'sunday',
    category: 'daily-bots',
    reason: 'synthetic daily bot pack',
    backupId: 'f'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
    approvals: loaded.value.approvals,
  });
  assert.equal(packed.ok, true, JSON.stringify(packed));
  if (!packed.ok) return;
  assert.equal(packed.partial, true);
  assert.equal(packed.manifest.botId, 'bot_demo');
  assert.equal(packed.manifest.botName, 'sunday');
  assert.equal(packed.manifest.consistency, 'partial');
  assert.equal(packed.manifest.files.length, 5);
  assert.ok(packed.manifest.omissions.some((entry) => entry.reason === 'name-secret'));
  const payloadNotes = await readFile(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'notes.md'));
  assert.equal(payloadNotes.toString('utf8'), notesText);
  const payloadSettings = await readFile(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'data', 'keep.json'));
  assert.deepEqual(payloadSettings, Buffer.from('\uFEFF{"ok": true}\r\n', 'utf8'));
  const manifestText = await readFile(path.join(packed.directory, BACKUP_MANIFEST_FILE), 'utf8');
  assert.equal(manifestText.includes(secretValue), false);
  assert.equal(manifestText.includes('ghp_'), false);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'f'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  if (verified.ok) {
    assert.equal(verified.manifest.consistency, 'partial');
    assert.equal(verified.manifest.omissions.length, 1);
  }
  const noApproval = await createBotBackupPack({
    capability,
    homeRoot: home,
    botId: 'bot_demo',
    botName: 'sunday',
    category: 'daily-bots',
    reason: 'synthetic daily bot pack without approval',
    backupId: 'g'.repeat(32),
    createdAt: '2026-12-08T03:00:00.000Z',
  });
  assert.equal(noApproval.ok, true, JSON.stringify(noApproval));
  if (noApproval.ok) {
    assert.equal(noApproval.files, 4);
    assert.equal(noApproval.manifest.files.some((entry) => entry.path === 'notes.md'), false);
    assert.ok(noApproval.manifest.omissions.some((entry) => entry.path === 'notes.md' && entry.reason === 'unapproved-secret'));
    assert.equal(JSON.stringify(noApproval.manifest).includes(secretValue), false);
  }
});

test('bot scan reports binary, unreadable, linked, over-limit, unsafe names and lists exclusions separately', async () => {
  const home = await tmpDir('bot-classify-home-');
  const outside = await tmpDir('bot-classify-outside-');
  await writeFile(path.join(outside, 'outside.md'), 'outside\n', 'utf8');
  await mkdir(path.join(home, 'credentials'), { recursive: true });
  await writeFile(path.join(home, 'plain.md'), 'plain\n', 'utf8');
  await writeFile(path.join(home, 'script.py'), 'print(1)\n', 'utf8');
  await writeFile(path.join(home, 'binary.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]));
  await writeFile(path.join(home, 'controls.txt'), 'ok\n\u0001bad\n', 'utf8');
  await writeFile(path.join(home, 'big.txt'), Buffer.alloc(BACKUP_MAX_FILE_BYTES + 1, 0x61));
  await writeFile(path.join(home, '.env'), 'TOKEN=value\n', 'utf8');
  await writeFile(path.join(home, 'sessions.json'), '{}\n', 'utf8');
  await writeFile(path.join(home, 'credentials', 'key.pem'), 'synthetic key\n', 'utf8');
  await writeFile(path.join(home, 'unreadable.md'), 'cannot read\n', 'utf8');
  await writeFile(path.join(home, 'AGENTS.md'), 'managed\n', 'utf8');
  await writeFile(path.join(home, '.oabc-displaced-1.md'), 'displaced\n', 'utf8');
  let unsafeCreated = false;
  try {
    await writeFile(path.join(home, 'cafe\u0301.md'), '\u0301\n');
    unsafeCreated = fs.readdirSync(home).includes('cafe\u0301.md');
  } catch {
    unsafeCreated = false;
  }
  let linkedCreated = false;
  try {
    fs.symlinkSync(path.join(outside, 'outside.md'), path.join(home, 'linked.md'), 'file');
    linkedCreated = true;
  } catch {
    try {
      fs.symlinkSync(outside, path.join(home, 'linked-dir'), 'junction');
      linkedCreated = true;
    } catch {
      linkedCreated = false;
    }
  }

  const fsp = fs.promises;
  const originalOpen = fsp.open;
  const readPaths: string[] = [];
  (fsp as unknown as { open: typeof originalOpen }).open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    const asString = String(file);
    readPaths.push(asString.toLowerCase());
    if (asString.toLowerCase().endsWith('unreadable.md')) {
      const error = new Error('injected unreadable') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }
    return (originalOpen as (...callArgs: unknown[]) => Promise<unknown>).call(fsp, file, flags, mode);
  }) as typeof originalOpen;
  const bypassBig = createSecretApproval({
    botId: 'bot_classify', path: 'big.txt', lineSha256: sha256Hex('x'), approvedAt: '2026-12-07T03:00:00.000Z',
  });
  const bypassEnv = createSecretApproval({
    botId: 'bot_classify', path: '.env', lineSha256: sha256Hex('x'), approvedAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(bypassBig.ok, true);
  assert.equal(bypassEnv.ok, true);
  let scan: Awaited<ReturnType<typeof scanBotBackupHome>>;
  try {
    scan = await scanBotBackupHome({
      homeRoot: home,
      botId: 'bot_classify',
      botName: 'sunday',
      approvals: bypassBig.ok && bypassEnv.ok ? [bypassBig.value, bypassEnv.value] : [],
    });
  } finally {
    (fsp as unknown as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(scan.ok, true);
  if (!scan.ok) return;
  assert.equal(scan.partial, true);
  assert.deepEqual(scan.files.map((entry) => entry.path).sort(), ['plain.md', 'script.py']);
  const reasons = new Map(scan.omissions.filter((entry) => entry.path !== null).map((entry) => [entry.path!, entry.reason]));
  assert.equal(reasons.get('binary.png'), 'binary');
  assert.equal(reasons.get('controls.txt'), 'binary');
  assert.equal(reasons.get('big.txt'), 'over-limit');
  assert.equal(reasons.get('unreadable.md'), 'unreadable');
  if (linkedCreated) assert.ok(['linked.md', 'linked-dir'].some((name) => reasons.get(name) === 'linked'));
  if (unsafeCreated) {
    assert.ok(scan.omissions.some((entry) => entry.path === null && entry.folder === '' && entry.reason === 'unsafe-name' && entry.unrecordable === true));
  }
  const excludedNames = scan.excluded.map((entry) => entry.path.toLowerCase());
  for (const name of ['agents.md', '.env', 'sessions.json', 'credentials', '.oabc-displaced-1.md']) {
    assert.ok(excludedNames.includes(name), name);
  }
  assert.equal(scan.excluded.some((entry) => entry.path === 'credentials' && entry.reason === 'auth-path' && entry.kind === 'directory'), true);
  for (const pathRead of readPaths) {
    assert.equal(pathRead.endsWith('agents.md') || pathRead.endsWith('.env') || pathRead.endsWith('sessions.json') || pathRead.includes('credentials'), false, pathRead);
  }
  assert.equal(isBackupExcludedPath('data/notes.md'), false);
  assert.equal(isBackupExcludedPath('data/sessions.json'), true);
  assert.equal(isBackupExcludedPath('skills/model-profile/SKILL.md'), false);
  assert.equal(isOabcReservedEntryName('.oabc-stage-1.md'), true);
  assert.equal(isOabcReservedEntryName('notes.md'), false);
  assert.equal(scan.files.some((entry) => entry.path === '.env' || entry.path === 'big.txt'), false);
});

test('confirm rescans exact bytes instead of trusting an earlier scan', async () => {
  const secretValue = 'syntheticSecret12345';
  const home = await tmpDir('bot-rescan-home-');
  await writeFile(path.join(home, 'notes.md'), `line one\npassword:\n  ${secretValue}\n`, 'utf8');
  const firstScan = await scanBotBackupHome({ homeRoot: home, botId: 'bot_rescan', botName: 'sunday' });
  assert.equal(firstScan.ok, true);
  if (!firstScan.ok) return;
  const finding = firstScan.secretFindings.find((entry) => entry.kind === 'text' && entry.path === 'notes.md');
  assert.ok(finding);
  const approval = createSecretApproval({
    botId: 'bot_rescan', path: 'notes.md', lineSha256: finding.lineSha256!, approvedAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(approval.ok, true);
  if (!approval.ok) return;
  const backupRoot = await tmpDir('bot-rescan-backup-');
  const capability = await syntheticCapability(backupRoot);
  await writeFile(path.join(home, 'notes.md'), `line one\npassword:\n  anotherSecret9999\n`, 'utf8');
  const stale = await createBotBackupPack({
    capability, homeRoot: home, botId: 'bot_rescan', botName: 'sunday', category: 'daily-bots',
    reason: 'rescan after edit', backupId: 'l'.repeat(32), createdAt: '2026-12-07T03:00:00.000Z',
    approvals: [approval.value],
  });
  assert.equal(stale.ok, true);
  if (stale.ok) {
    assert.equal(stale.manifest.files.some((entry) => entry.path === 'notes.md'), false);
    assert.ok(stale.manifest.omissions.some((entry) => entry.path === 'notes.md' && entry.reason === 'unapproved-secret'));
  }
  await writeFile(path.join(home, 'notes.md'), `line one\npassword:\n  ${secretValue}\n`, 'utf8');
  const current = await createBotBackupPack({
    capability, homeRoot: home, botId: 'bot_rescan', botName: 'sunday', category: 'daily-bots',
    reason: 'rescan original bytes', backupId: 'm'.repeat(32), createdAt: '2026-12-08T03:00:00.000Z',
    approvals: [approval.value],
  });
  assert.equal(current.ok, true);
  if (current.ok) assert.equal(current.manifest.files.some((entry) => entry.path === 'notes.md'), true);
});

test('a file changed twice during read is retried once then omitted while other files continue', async () => {
  const home = await tmpDir('bot-changing-home-');
  await writeFile(path.join(home, 'notes.md'), 'stable content\n', 'utf8');
  await writeFile(path.join(home, 'changing.txt'), 'original\n', 'utf8');
  const backupRoot = await tmpDir('bot-changing-backup-');
  const fsp = fs.promises;
  const originalOpen = fsp.open;
  let changes = 0;
  (fsp as unknown as { open: typeof originalOpen }).open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    const handle = await (originalOpen as (...callArgs: unknown[]) => Promise<unknown>).call(fsp, file, flags, mode) as {
      readFile: (...args: unknown[]) => Promise<Buffer>;
    };
    if (String(file).toLowerCase().endsWith('changing.txt')) {
      const originalHandleRead = handle.readFile.bind(handle);
      handle.readFile = async (...args: unknown[]) => {
        const result = await originalHandleRead(...args);
        changes += 1;
        await fs.promises.writeFile(String(file), `changed-${changes}-${'z'.repeat(changes * 20)}\n`, 'utf8');
        return result;
      };
    }
    return handle;
  }) as typeof originalOpen;
  let packed: Awaited<ReturnType<typeof createBotBackupPack>>;
  try {
    const capability = await syntheticCapability(backupRoot);
    packed = await createBotBackupPack({
      capability,
      homeRoot: home,
      botId: 'bot_changing',
      botName: 'sunday',
      category: 'daily-bots',
      reason: 'synthetic unstable file',
      backupId: 'h'.repeat(32),
      createdAt: '2026-12-07T03:00:00.000Z',
    });
  } finally {
    (fsp as unknown as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(changes, 2);
  assert.equal(packed.ok, true, JSON.stringify(packed));
  if (!packed.ok) return;
  assert.equal(packed.partial, true);
  assert.deepEqual(packed.manifest.files.map((entry) => entry.path), ['notes.md']);
  assert.ok(packed.manifest.omissions.some((entry) => entry.path === 'changing.txt' && entry.reason === 'changed-during-read'));
  const capability = await syntheticCapability(backupRoot);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'h'.repeat(32) });
  assert.equal(verified.ok, true);
});

test('a full disk during publication cleans only the attempt and keeps prior verified packs', async () => {
  const home = await tmpDir('bot-nospace-home-');
  await writeFile(path.join(home, 'notes.md'), 'plain\n', 'utf8');
  const backupRoot = await tmpDir('bot-nospace-backup-');
  const capability = await syntheticCapability(backupRoot);
  const first = await createBotBackupPack({
    capability, homeRoot: home, botId: 'bot_space', botName: 'sunday', category: 'daily-bots',
    reason: 'first pack', backupId: 'i'.repeat(32), createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(first.ok, true);
  const fsp = fs.promises;
  const originalOpen = fsp.open;
  (fsp as unknown as { open: typeof originalOpen }).open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    if (flags === 'wx' && String(file).includes('.partial')) {
      const error = new Error('injected full disk') as NodeJS.ErrnoException;
      error.code = 'ENOSPC';
      throw error;
    }
    return (originalOpen as (...args: unknown[]) => Promise<unknown>)(file, flags, mode);
  }) as typeof originalOpen;
  let second: Awaited<ReturnType<typeof createBotBackupPack>>;
  try {
    second = await createBotBackupPack({
      capability, homeRoot: home, botId: 'bot_space', botName: 'sunday', category: 'daily-bots',
      reason: 'second pack', backupId: 'j'.repeat(32), createdAt: '2026-12-08T03:00:00.000Z',
    });
  } finally {
    (fsp as unknown as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(second.ok, false);
  if (!second.ok) {
    assert.equal(second.code, 'WRITE_FAILED');
    assert.equal(second.stagedCleaned, true);
  }
  const staged = await readdir(path.join(backupRoot, BACKUP_STAGING_DIR));
  assert.deepEqual(staged.filter((name) => name.endsWith('.partial')), []);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'i'.repeat(32) });
  assert.equal(verified.ok, true);
});

test('a 2,000-file 35 MB bot home with images and auth names produces a verified partial pack', async () => {
  const home = await tmpDir('bot-large-home-');
  await mkdir(path.join(home, 'data'), { recursive: true });
  await mkdir(path.join(home, 'assets'), { recursive: true });
  let expectedBytes = 0;
  const paths: string[] = [];
  for (let index = 0; index < 2000; index += 1) {
    const name = `data/file-${String(index).padStart(4, '0')}.md`;
    paths.push(name);
    const content = index < 45
      ? 'x'.repeat(650_000)
      : `file ${index}\n${'y'.repeat(2980)}\n`;
    expectedBytes += Buffer.byteLength(content, 'utf8');
  }
  for (let start = 0; start < paths.length; start += 100) {
    await Promise.all(paths.slice(start, start + 100).map((relative, offset) => {
      const index = start + offset;
      const content = index < 45
        ? 'x'.repeat(650_000)
        : `file ${index}\n${'y'.repeat(2980)}\n`;
      return writeFile(path.join(home, ...relative.split('/')), content, 'utf8');
    }));
  }
  for (let index = 0; index < 3; index += 1) {
    await writeFile(path.join(home, 'assets', `pic-${index}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, index, 0xff]), 'utf8');
  }
  await writeFile(path.join(home, 'sessions.json'), '{}\n', 'utf8');
  await writeFile(path.join(home, '.env'), 'SAFE=1\n', 'utf8');
  await writeFile(path.join(home, 'login.json'), '{}\n', 'utf8');

  const backupRoot = await tmpDir('bot-large-backup-');
  const capability = await syntheticCapability(backupRoot);
  const packed = await createBotBackupPack({
    capability,
    homeRoot: home,
    botId: 'bot_large',
    botName: 'sunday',
    category: 'daily-bots',
    reason: 'synthetic large partial bot pack',
    backupId: 'k'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
  if (!packed.ok) return;
  assert.equal(packed.files, 2000);
  assert.equal(packed.bytes, expectedBytes);
  assert.ok(expectedBytes > 32 * 1024 * 1024);
  assert.ok(packed.manifest.bytes === expectedBytes);
  assert.equal(packed.partial, true);
  assert.equal(packed.manifest.consistency, 'partial');
  assert.equal(packed.omissions.length, 3);
  assert.ok(packed.omissions.every((entry) => entry.reason === 'binary'));
  assert.ok(packed.excluded.some((entry) => entry.path === 'sessions.json'));
  assert.ok(packed.excluded.some((entry) => entry.path === '.env'));
  assert.ok(packed.excluded.some((entry) => entry.path === 'login.json'));
  const manifestBytes = await readFile(path.join(packed.directory, BACKUP_MANIFEST_FILE));
  assert.ok(manifestBytes.length < BACKUP_MAX_MANIFEST_BYTES);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'k'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  if (verified.ok) {
    assert.equal(verified.manifest.files.length, 2000);
    assert.equal(verified.manifest.bytes, expectedBytes);
    assert.equal(verified.manifest.consistency, 'partial');
    assert.equal(verified.manifest.omissions.length, 3);
  }
  const sample = await readFile(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'data', 'file-1999.md'));
  assert.equal(sample.toString('utf8'), `file 1999\n${'y'.repeat(2980)}\n`);
  assert.equal(fs.existsSync(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'assets')), false);
  assert.equal(fs.existsSync(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'sessions.json')), false);
});


// ---------------------------------------------------------------------------
// B1b fix round 1: bounded omission detail, no-follow handle checks, archive text
// ---------------------------------------------------------------------------

test('secret omission line detail is bounded and records truncation without rejecting the pack', async () => {
  const home = await tmpDir('bot-lines-home-');
  await writeFile(path.join(home, 'safe.md'), 'safe\n', 'utf8');
  const lines = Array.from({ length: 9000 }, (_, index) => `password: secretValue${String(index).padStart(6, '0')}`).join('\n');
  await writeFile(path.join(home, 'many.md'), `${lines}\n`, 'utf8');
  const backupRoot = await tmpDir('bot-lines-backup-');
  const capability = await syntheticCapability(backupRoot);
  const packed = await createBotBackupPack({
    capability, homeRoot: home, botId: 'bot_lines', botName: 'sunday', category: 'daily-bots',
    reason: 'bounded line detail', backupId: 'n'.repeat(32), createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
  if (!packed.ok) return;
  assert.equal(packed.partial, true);
  assert.equal(packed.omissionsTruncated, true);
  assert.equal(packed.manifest.consistency, 'partial');
  assert.equal(packed.manifest.omissionsTruncated, true);
  const omission = packed.manifest.omissions.find((entry) => entry.path === 'many.md');
  assert.ok(omission);
  assert.equal(omission.reason, 'unapproved-secret');
  assert.equal(omission.linesTruncated, true);
  assert.equal(omission.lines?.length, 8192);
  assert.equal(omission.lines?.[0], 1);
  assert.equal(omission.lines?.[8191], 8192);
  assert.deepEqual(packed.manifest.files.map((entry) => entry.path), ['safe.md']);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'n'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
});

test('omission cap bounds recorded detail but continues walking safe files later in order', async () => {
  const home = await tmpDir('bot-omission-cap-home-');
  const binary = Buffer.from([0xff, 0xfe]);
  const names = Array.from({ length: 8200 }, (_, index) => `a-${String(index).padStart(5, '0')}.txt`);
  for (let start = 0; start < names.length; start += 200) {
    await Promise.all(names.slice(start, start + 200).map((name) => writeFile(path.join(home, name), binary)));
  }
  await writeFile(path.join(home, 'zzz-safe.md'), 'safe after cap\n', 'utf8');
  const backupRoot = await tmpDir('bot-omission-cap-backup-');
  const capability = await syntheticCapability(backupRoot);
  const packed = await createBotBackupPack({
    capability, homeRoot: home, botId: 'bot_cap', botName: 'sunday', category: 'daily-bots',
    reason: 'bounded omission records', backupId: 'o'.repeat(32), createdAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(packed.ok, true, JSON.stringify(packed).slice(0, 300));
  if (!packed.ok) return;
  assert.equal(packed.partial, true);
  assert.equal(packed.omissionsTruncated, true);
  assert.equal(packed.manifest.omissions.length, 8192);
  assert.equal(packed.manifest.omissionsTruncated, true);
  assert.deepEqual(packed.manifest.files.map((entry) => entry.path), ['zzz-safe.md']);
  const verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'o'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
});

test('leaf replacement before open is refused by handle identity before reading outside bytes', async () => {
  const home = await tmpDir('bot-leaf-race-home-');
  const outside = await tmpDir('bot-leaf-race-outside-');
  await writeFile(path.join(home, 'race.txt'), 'inside content\n', 'utf8');
  const outsideFile = path.join(outside, 'outside.md');
  await writeFile(outsideFile, 'outside bytes never read\n', 'utf8');
  const fsp = fs.promises;
  const originalOpen = fsp.open;
  let outsideRead = false;
  (fsp as unknown as { open: typeof originalOpen }).open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    if (String(file).toLowerCase().endsWith('race.txt')) {
      const handle = await (originalOpen as (...callArgs: unknown[]) => Promise<unknown>).call(fsp, outsideFile, flags, mode) as {
        readFile: (...args: unknown[]) => Promise<Buffer>;
      };
      const originalRead = handle.readFile.bind(handle);
      handle.readFile = async (...args: unknown[]) => {
        outsideRead = true;
        return originalRead(...args);
      };
      return handle;
    }
    return (originalOpen as (...callArgs: unknown[]) => Promise<unknown>).call(fsp, file, flags, mode);
  }) as typeof originalOpen;
  let scan: Awaited<ReturnType<typeof scanBotBackupHome>>;
  try {
    scan = await scanBotBackupHome({ homeRoot: home, botId: 'bot_leaf', botName: 'sunday' });
  } finally {
    (fsp as unknown as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(outsideRead, false);
  assert.equal(scan.ok, true);
  if (!scan.ok) return;
  assert.equal(scan.files.length, 0);
  assert.ok(scan.omissions.some((entry) => entry.path === 'race.txt' && entry.reason === 'changed-during-read'));
  assert.equal(JSON.stringify(scan.files).includes('outside bytes'), false);
});

test('snapshot verification checks opened handle identity before reading payload bytes', async () => {
  const root = await tmpDir('snapshot-handle-race-root-');
  const outside = await tmpDir('snapshot-handle-race-outside-');
  const created = await create(root);
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const capability = await syntheticCapability(root);
  const payloadFile = path.join(created.directory, BACKUP_PAYLOAD_DIR, 'bots', 'one', 'notes.txt');
  const outsideFile = path.join(outside, 'outside.txt');
  await writeFile(outsideFile, 'different outside payload\n', 'utf8');
  const originalOpenSync = fs.openSync;
  let outsideFd = -1;
  let outsideRead = false;
  fs.openSync = ((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    if (path.resolve(String(file)) === path.resolve(payloadFile)) {
      outsideFd = originalOpenSync(outsideFile, 'r');
      return outsideFd;
    }
    return originalOpenSync(file, flags ?? 'r', mode);
  }) as typeof fs.openSync;
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = ((file: unknown, ...args: unknown[]) => {
    if (typeof file === 'number' && file === outsideFd) outsideRead = true;
    return (originalReadFileSync as (...callArgs: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync;
  let verified: Awaited<ReturnType<typeof verifyBackupSnapshot>>;
  try {
    verified = await verifyBackupSnapshot({ capability, category: 'daily-bots', backupId: 'a'.repeat(32) });
  } finally {
    fs.openSync = originalOpenSync;
    fs.readFileSync = originalReadFileSync;
    if (outsideFd >= 0) {
      try { fs.closeSync(outsideFd); } catch { /* already closed by verifier */ }
    }
  }
  assert.equal(outsideRead, false);
  assert.equal(verified.ok, false);
  if (!verified.ok) assert.equal(verified.reason, 'changed-during-read');
});

test('writer accepts UTF-8 text with archive-looking extension while binary archive-like files are omitted', async () => {
  const home = await tmpDir('bot-archive-text-home-');
  await mkdir(path.join(home, 'data'), { recursive: true });
  await writeFile(path.join(home, 'data', 'notes.zip'), 'plain text data\n', 'utf8');
  await writeFile(path.join(home, 'data', 'binary.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]));
  const scan = await scanBotBackupHome({ homeRoot: home, botId: 'bot_zip', botName: 'sunday' });
  assert.equal(scan.ok, true);
  if (!scan.ok) return;
  assert.ok(scan.files.some((entry) => entry.path === 'data/notes.zip'));
  assert.ok(scan.omissions.some((entry) => entry.path === 'data/binary.zip' && entry.reason === 'binary'));
});

// ---------------------------------------------------------------------------
// B2 (a0): exact-touched bot checkpoints
// ---------------------------------------------------------------------------

test('bot touched checkpoint accepts an absent-only set and refuses an entirely empty set', async () => {
  const home = await tmpDir('bot-touched-absent-home-');
  const backupRoot = await tmpDir('bot-touched-absent-backup-');
  const capability = await syntheticCapability(backupRoot);
  const base = {
    capability,
    homeRoot: home,
    botId: 'bot_touched',
    botName: 'sunday',
    category: 'pre-change' as const,
    reason: 'synthetic pre-change checkpoint',
    createdAt: '2026-12-07T03:00:00.000Z',
  };
  const empty = await createBotTouchedPack({ ...base, backupId: 'p'.repeat(32), files: [], missingOptional: [] });
  assert.equal(empty.ok, false);
  if (!empty.ok) {
    assert.equal(empty.code, 'INVALID_INPUT');
    assert.equal(empty.reason, 'empty-checkpoint');
  }
  assert.equal(fs.existsSync(path.join(backupRoot, 'pre-change')), false);

  const absentOnly = await createBotTouchedPack({
    ...base,
    backupId: 'q'.repeat(32),
    files: [],
    missingOptional: ['memory/MEMORY.md', 'SOUL.md'],
  });
  assert.equal(absentOnly.ok, true, JSON.stringify(absentOnly));
  if (!absentOnly.ok) return;
  assert.equal(absentOnly.backupId, 'q'.repeat(32));
  assert.equal(absentOnly.category, 'pre-change');
  assert.equal(absentOnly.files, 0);
  assert.equal(absentOnly.bytes, 0);
  assert.equal(absentOnly.partial, true);
  assert.equal(absentOnly.consistency, 'partial');
  assert.equal(absentOnly.manifest.consistency, 'partial');
  assert.deepEqual(absentOnly.manifest.files, []);
  assert.deepEqual(absentOnly.manifest.missingOptional, ['SOUL.md', 'memory/MEMORY.md']);
  assert.deepEqual(absentOnly.manifest.omissions, []);
  assert.equal(absentOnly.manifest.botId, 'bot_touched');
  assert.equal(absentOnly.manifest.botName, 'sunday');
  assert.deepEqual(await readdir(path.join(absentOnly.directory, BACKUP_PAYLOAD_DIR)), []);
  const verified = await verifyBackupSnapshot({ capability, category: 'pre-change', backupId: 'q'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  if (verified.ok) {
    assert.deepEqual(verified.manifest.files, []);
    assert.deepEqual(verified.manifest.missingOptional, ['SOUL.md', 'memory/MEMORY.md']);
    assert.equal(verified.manifest.consistency, 'partial');
  }
});

test('bot touched checkpoint includes exact JSON, script and text files with exact bytes and missingOptional round-trip', async () => {
  const home = await tmpDir('bot-touched-exact-home-');
  await mkdir(path.join(home, 'data'), { recursive: true });
  await mkdir(path.join(home, 'scripts'), { recursive: true });
  await mkdir(path.join(home, 'memory'), { recursive: true });
  const jsonBytes = Buffer.from('\uFEFF{"ok": true}\r\n', 'utf8');
  const scriptText = 'print("hi")\n';
  const notesText = '# notes\nplain text\n';
  await writeFile(path.join(home, 'data', 'keep.json'), jsonBytes);
  await writeFile(path.join(home, 'scripts', 'run.py'), scriptText, 'utf8');
  await writeFile(path.join(home, 'notes.md'), notesText, 'utf8');
  await writeFile(path.join(home, 'unlisted.md'), 'not touched\n', 'utf8');
  await writeFile(path.join(home, 'data', 'unlisted.json'), '{"untouched":true}\n', 'utf8');

  const backupRoot = await tmpDir('bot-touched-exact-backup-');
  const capability = await syntheticCapability(backupRoot);
  const fsp = fs.promises;
  const originalOpen = fsp.open;
  const opened: string[] = [];
  (fsp as unknown as { open: typeof originalOpen }).open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    if (typeof file === 'string' && file.toLowerCase().startsWith(home.toLowerCase())) {
      opened.push(path.relative(home, file).replace(/\\/g, '/'));
    }
    return (originalOpen as (...args: unknown[]) => Promise<unknown>)(file, flags, mode);
  }) as typeof originalOpen;
  let packed: Awaited<ReturnType<typeof createBotTouchedPack>>;
  try {
    packed = await createBotTouchedPack({
      capability,
      homeRoot: home,
      botId: 'bot_exact',
      botName: 'sunday',
      category: 'pre-change',
      reason: 'synthetic exact touched checkpoint',
      backupId: 'r'.repeat(32),
      createdAt: '2026-12-07T03:00:00.000Z',
      files: ['scripts/run.py', 'notes.md', 'data/keep.json'],
      missingOptional: ['memory/absent.md'],
    });
  } finally {
    (fsp as unknown as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(packed.ok, true, JSON.stringify(packed));
  if (!packed.ok) return;
  assert.equal(packed.backupId, 'r'.repeat(32));
  assert.equal(packed.category, 'pre-change');
  assert.equal(packed.files, 3);
  assert.equal(packed.bytes, jsonBytes.length + Buffer.byteLength(scriptText, 'utf8') + Buffer.byteLength(notesText, 'utf8'));
  assert.equal(packed.partial, true);
  assert.equal(packed.consistency, 'partial');
  assert.deepEqual(packed.manifest.files.map((entry) => entry.path), ['data/keep.json', 'notes.md', 'scripts/run.py']);
  assert.deepEqual(packed.manifest.missingOptional, ['memory/absent.md']);
  assert.equal(packed.manifest.omissions.length, 0);
  assert.equal(packed.excluded.length, 0);
  assert.equal(packed.manifest.consistency, 'partial');
  assert.deepEqual(opened.sort(), ['data/keep.json', 'notes.md', 'scripts/run.py']);
  assert.deepEqual(await readFile(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'data', 'keep.json')), jsonBytes);
  assert.equal(await readFile(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'scripts', 'run.py'), 'utf8'), scriptText);
  assert.equal(fs.existsSync(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'unlisted.md')), false);
  assert.equal(fs.existsSync(path.join(packed.directory, BACKUP_PAYLOAD_DIR, 'data', 'unlisted.json')), false);
  const verified = await verifyBackupSnapshot({ capability, category: 'pre-change', backupId: 'r'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  if (verified.ok) {
    assert.deepEqual(verified.manifest.files.map((entry) => entry.path), ['data/keep.json', 'notes.md', 'scripts/run.py']);
    assert.deepEqual(verified.manifest.missingOptional, ['memory/absent.md']);
    assert.equal(verified.manifest.consistency, 'partial');
  }
});

test('bot touched checkpoint reuses daily exclusions, limits, name checks and secret scan and fails whole on blocked files', async () => {
  const secretValue = 'syntheticSecret12345';
  const notesText = `line one\npassword:\n  ${secretValue}\nline four\n`;
  const home = await tmpDir('bot-touched-block-home-');
  await mkdir(path.join(home, 'credentials'), { recursive: true });
  await mkdir(path.join(home, 'data'), { recursive: true });
  await writeFile(path.join(home, 'safe.md'), 'safe\n', 'utf8');
  await writeFile(path.join(home, '.env'), 'SAFE=1\n', 'utf8');
  await writeFile(path.join(home, 'credentials', 'key.pem'), 'synthetic key\n', 'utf8');
  await writeFile(path.join(home, 'sessions.json'), '{"session":"synthetic"}\n', 'utf8');
  await writeFile(path.join(home, 'binary.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]));
  await writeFile(path.join(home, 'big.txt'), Buffer.alloc(BACKUP_MAX_FILE_BYTES + 1, 0x61));
  await writeFile(path.join(home, 'notes.md'), notesText, 'utf8');
  await writeFile(path.join(home, 'unreadable.md'), 'cannot read\n', 'utf8');
  const nameSecret = `data/ghp_${'a'.repeat(30)}.md`;
  await writeFile(path.join(home, ...nameSecret.split('/')), 'plain name content\n', 'utf8');

  const backupRoot = await tmpDir('bot-touched-block-backup-');
  const capability = await syntheticCapability(backupRoot);
  const fsp = fs.promises;
  const originalOpen = fsp.open;
  const opened: string[] = [];
  (fsp as unknown as { open: typeof originalOpen }).open = (async (file: unknown, flags: unknown, mode?: unknown) => {
    const asString = String(file);
    if (asString.toLowerCase().startsWith(home.toLowerCase())) {
      opened.push(path.relative(home, asString).replace(/\\/g, '/'));
    }
    if (asString.toLowerCase().endsWith('unreadable.md')) {
      const error = new Error('injected unreadable') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }
    return (originalOpen as (...args: unknown[]) => Promise<unknown>)(file, flags, mode);
  }) as typeof originalOpen;
  const base = {
    capability,
    homeRoot: home,
    botId: 'bot_blocked',
    botName: 'sunday',
    category: 'pre-change' as const,
    reason: 'synthetic blocked checkpoint',
    createdAt: '2026-12-07T03:00:00.000Z',
  };
  let baseline: Awaited<ReturnType<typeof createBotTouchedPack>>;
  const results: Array<[string, Awaited<ReturnType<typeof createBotTouchedPack>>]> = [];
  let approvedScan: Awaited<ReturnType<typeof scanBotBackupHome>>;
  try {
    baseline = await createBotTouchedPack({ ...base, backupId: 's'.repeat(32), files: ['safe.md'] });
    const cases: Array<[string, string[], string]> = [
      ['excluded-env', ['.env'], 'credential-key'],
      ['excluded-credential', ['credentials/key.pem'], 'auth-path'],
      ['excluded-session', ['sessions.json'], 'auth-path'],
      ['binary', ['binary.png'], 'binary'],
      ['over-limit', ['big.txt'], 'over-limit'],
      ['unreadable', ['unreadable.md'], 'unreadable'],
      ['unapproved-secret', ['notes.md'], 'unapproved-secret'],
      ['name-secret', [nameSecret], 'name-secret'],
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const [label, files, reason] = cases[index];
      const backupId = `t${String(index).padStart(7, '0')}`;
      const result = await createBotTouchedPack({
        ...base,
        backupId,
        files,
        createdAt: `2026-12-08T03:00:0${index}.000Z`,
      });
      results.push([label, result]);
      assert.equal(result.ok, false, label);
      if (!result.ok) {
        assert.equal(result.code, 'FILTER_REJECTED', label);
        assert.equal(result.reason, reason, label);
      }
      if (label === 'unapproved-secret') {
        assert.equal(JSON.stringify(result).includes(secretValue), false);
        if (!result.ok) {
          assert.ok(result.omissions?.some((entry) => entry.path === 'notes.md' && entry.reason === 'unapproved-secret'));
        }
      }
      if (label === 'name-secret') {
        assert.equal(JSON.stringify(result).includes('ghp_'), false);
      }
    }
    approvedScan = await scanBotBackupHome({ homeRoot: home, botId: 'bot_blocked', botName: 'sunday' });
  } finally {
    (fsp as unknown as { open: typeof originalOpen }).open = originalOpen;
  }
  assert.equal(baseline.ok, true, JSON.stringify(baseline));
  if (!baseline.ok) return;
  const publishedBefore = await readdir(path.join(backupRoot, 'pre-change'));
  assert.equal(publishedBefore.length, 1);
  assert.equal(opened.includes('safe.md'), true);
  for (const blockedPath of ['.env', 'credentials/key.pem', 'sessions.json']) {
    assert.equal(opened.includes(blockedPath), false, blockedPath);
  }
  assert.equal(results.every(([, result]) => result.ok === false && result.published === false), true);

  assert.equal(approvedScan.ok, true);
  if (!approvedScan.ok) return;
  const finding = approvedScan.secretFindings.find((entry) => entry.kind === 'text' && entry.path === 'notes.md');
  assert.ok(finding);
  const approval = createSecretApproval({
    botId: 'bot_blocked',
    path: 'notes.md',
    lineSha256: finding.lineSha256!,
    approvedAt: '2026-12-07T03:00:00.000Z',
  });
  assert.equal(approval.ok, true);
  if (!approval.ok) return;
  const approved = await createBotTouchedPack({
    ...base,
    backupId: 'u'.repeat(32),
    createdAt: '2026-12-09T03:00:00.000Z',
    files: ['notes.md'],
    approvals: [approval.value],
  });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  if (!approved.ok) return;
  assert.deepEqual(approved.manifest.files.map((entry) => entry.path), ['notes.md']);
  assert.equal(approved.manifest.omissions.length, 0);
  assert.equal(approved.secretFindings.some((entry) => entry.path === 'notes.md' && entry.approved === true), true);
  assert.equal(JSON.stringify(approved).includes(secretValue), false);
  assert.equal((await readFile(path.join(approved.directory, BACKUP_PAYLOAD_DIR, 'notes.md'), 'utf8')), notesText);
  const verified = await verifyBackupSnapshot({ capability, category: 'pre-change', backupId: 'u'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  const publishedAfter = await readdir(path.join(backupRoot, 'pre-change'));
  assert.equal(publishedAfter.length, 2);
});

test('bot touched checkpoint validates exact path inputs and leaves Console snapshot creation unchanged', async () => {
  const home = await tmpDir('bot-touched-input-home-');
  await mkdir(path.join(home, 'folder'), { recursive: true });
  await writeFile(path.join(home, 'safe.md'), 'safe\n', 'utf8');
  await writeFile(path.join(home, 'folder', 'inside.md'), 'inside\n', 'utf8');
  const backupRoot = await tmpDir('bot-touched-input-backup-');
  const capability = await syntheticCapability(backupRoot);
  const base = {
    capability,
    homeRoot: home,
    botId: 'bot_input',
    botName: 'sunday',
    category: 'pre-change' as const,
    reason: 'synthetic invalid touched input',
    createdAt: '2026-12-07T03:00:00.000Z',
  };
  const invalidCases: Array<[string, Record<string, unknown>, string, string]> = [
    ['files-not-array', { files: 'safe.md' }, 'INVALID_INPUT', 'files'],
    ['traversal', { files: ['../escape.md'] }, 'INVALID_INPUT', 'file-path'],
    ['duplicate-alias', { files: ['safe.md', 'SAFE.md'] }, 'INVALID_INPUT', 'duplicate-path'],
    ['missing-invalid-path', { files: ['safe.md'], missingOptional: ['../x.md'] }, 'INVALID_INPUT', 'missing-optional'],
    ['missing-conflict', { files: ['safe.md'], missingOptional: ['safe.md'] }, 'INVALID_INPUT', 'missing-optional'],
    ['missing-excluded', { files: ['safe.md'], missingOptional: ['sessions.json'] }, 'FILTER_REJECTED', 'forbidden-path'],
    ['missing-secret-name', { files: ['safe.md'], missingOptional: [`ghp_${'a'.repeat(30)}.md`] }, 'FILTER_REJECTED', 'detected-secret'],
    ['prefix-collision', { files: ['safe.md'], missingOptional: ['safe.md/child.md'] }, 'FILTER_REJECTED', 'path-prefix'],
    ['directory-path', { files: ['folder'] }, 'FILTER_REJECTED', 'not-included'],
  ];
  for (let index = 0; index < invalidCases.length; index += 1) {
    const [label, extra, code, reason] = invalidCases[index];
    const result = await createBotTouchedPack({
      ...base,
      backupId: `w${String(index).padStart(7, '0')}`,
      ...extra,
    } as Parameters<typeof createBotTouchedPack>[0]);
    assert.equal(result.ok, false, label);
    if (!result.ok) {
      assert.equal(result.code, code, label);
      assert.equal(result.reason, reason, label);
    }
  }
  assert.equal(fs.existsSync(path.join(backupRoot, 'pre-change')), false);

  const consoleRoot = await tmpDir('bot-touched-console-root-');
  const consoleCreated = await create(consoleRoot, { backupId: 'v'.repeat(32) });
  assert.equal(consoleCreated.ok, true, JSON.stringify(consoleCreated));
  if (consoleCreated.ok) {
    assert.equal(consoleCreated.manifest.category, 'daily-bots');
    assert.deepEqual(consoleCreated.manifest.files.map((entry) => entry.path), [
      'bots/one/SOUL.md', 'bots/one/notes.txt', 'bots/one/settings.json',
    ]);
  }
  const consoleForbidden = await create(consoleRoot, {
    backupId: 'z'.repeat(32),
    missingOptional: ['bots/sessions.json'],
  });
  assert.equal(consoleForbidden.ok, false);
  if (!consoleForbidden.ok) {
    assert.equal(consoleForbidden.code, 'FILTER_REJECTED');
    assert.equal(consoleForbidden.reason, 'forbidden-path');
  }
});

test('bot touched checkpoint proves missingOptional paths absent on disk right before publishing', async () => {
  const home = await tmpDir('bot-touched-absent-proof-home-');
  const outside = await tmpDir('bot-touched-absent-proof-outside-');
  await mkdir(path.join(home, 'existing-dir'), { recursive: true });
  await writeFile(path.join(home, 'safe.md'), 'safe\n', 'utf8');
  await writeFile(path.join(home, 'SOUL.md'), 'existing soul\n', 'utf8');
  await writeFile(path.join(home, 'denied.md'), 'denied content\n', 'utf8');
  await writeFile(path.join(outside, 'outside.md'), 'outside\n', 'utf8');
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(home, 'junc'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    linked = false;
  }
  assert.equal(linked, true, 'test setup could not create a linked parent folder');
  const backupRoot = await tmpDir('bot-touched-absent-proof-backup-');
  const capability = await syntheticCapability(backupRoot);
  const base = {
    capability,
    homeRoot: home,
    botId: 'bot_absent_proof',
    botName: 'sunday',
    category: 'pre-change' as const,
    reason: 'synthetic missing optional proof',
    createdAt: '2026-12-07T03:00:00.000Z',
  };
  const blocked: Array<[string, string[]]> = [
    ['existing-file', ['SOUL.md']],
    ['existing-folder', ['existing-dir']],
    ['other-casing', ['soul.md']],
    ['non-folder-parent', ['SOUL.md/child.md']],
    ['linked-parent', ['junc/outside.md']],
    ['mixed-with-absent', ['truly-absent.md', 'SOUL.md']],
  ];
  for (let index = 0; index < blocked.length; index += 1) {
    const [label, missingOptional] = blocked[index];
    const result = await createBotTouchedPack({
      ...base,
      backupId: `n${String(index).padStart(7, '0')}`,
      files: ['safe.md'],
      missingOptional,
    });
    assert.equal(result.ok, false, label);
    if (!result.ok) {
      assert.equal(result.code, 'FILTER_REJECTED', label);
      assert.equal(result.reason, 'missing-optional-present', label);
      assert.equal(result.published, false, label);
    }
  }
  assert.equal(fs.existsSync(path.join(backupRoot, 'pre-change')), false);

  const fsp = fs.promises;
  const originalLstat = fsp.lstat;
  (fsp as unknown as { lstat: typeof originalLstat }).lstat = (async (target: unknown, options?: unknown) => {
    if (String(target).toLowerCase().endsWith('denied.md')) {
      const error = new Error('injected denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }
    return (originalLstat as (...args: unknown[]) => Promise<unknown>)(target, options);
  }) as typeof originalLstat;
  let denied: Awaited<ReturnType<typeof createBotTouchedPack>>;
  try {
    denied = await createBotTouchedPack({
      ...base,
      backupId: 'd'.repeat(32),
      files: ['safe.md'],
      missingOptional: ['denied.md'],
    });
  } finally {
    (fsp as unknown as { lstat: typeof originalLstat }).lstat = originalLstat;
  }
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.code, 'FILTER_REJECTED');
    assert.equal(denied.reason, 'missing-optional-present');
  }
  assert.equal(fs.existsSync(path.join(backupRoot, 'pre-change')), false);

  const absent = await createBotTouchedPack({
    ...base,
    backupId: 'q'.repeat(32),
    files: ['safe.md'],
    missingOptional: ['missing-parent/child.md', 'truly-absent.md'],
  });
  assert.equal(absent.ok, true, JSON.stringify(absent));
  if (!absent.ok) return;
  assert.deepEqual(absent.manifest.missingOptional, ['missing-parent/child.md', 'truly-absent.md']);
  assert.deepEqual(absent.manifest.files.map((entry) => entry.path), ['safe.md']);
  const verified = await verifyBackupSnapshot({ capability, category: 'pre-change', backupId: 'q'.repeat(32) });
  assert.equal(verified.ok, true, JSON.stringify(verified));
});

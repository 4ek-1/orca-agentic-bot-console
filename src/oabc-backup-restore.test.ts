import { after, afterEach, before, test } from 'node:test';
import { cleanupSuiteTempDir, createSuiteTempDir, createSuiteTempDirSync } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActualPayloadFile,
  BackupManifest,
  BackupRootCapability,
  SnapshotFileInput,
  VerifiedLocalCopy,
} from './oabc-backup';
import { loadBackupModuleWithSyntheticAcl } from './oabc-backup-test-support';

const backup = loadBackupModuleWithSyntheticAcl();
const { canonicalManifestJson, parseBackupManifest, sha256Hex, verifySnapshotDirectory, verifySnapshotDirectorySync } = backup;
const { planVerifiedRestore } = require('./oabc-backup-restore') as typeof import('./oabc-backup-restore');
type RestorePlan = import('./oabc-backup-restore').RestorePlan;
type RestorePlanRequest = import('./oabc-backup-restore').RestorePlanRequest;
type RestorePlanResult = import('./oabc-backup-restore').RestorePlanResult;

const { createBackupSnapshot, validateBackupRoot, verifyBackupSnapshot } = backup;

const dirs: string[] = [];
const syntheticRoot = createSuiteTempDirSync('orca-restore-synth-');
let syntheticCapability: BackupRootCapability;
let syntheticCounter = 0;

before(async () => {
  const result = await backup.validateBackupRoot({ root: syntheticRoot, protectedRoots: syntheticProtectedRoots(syntheticRoot) });
  if (!result.ok) throw new Error(result.reason);
  syntheticCapability = result.capability;
});

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

after(async () => {
  await cleanupSuiteTempDir(syntheticRoot);
});

async function tmpDir(prefix = 'orca-restore-'): Promise<string> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function syntheticProtectedRoots(root: string) {
  const volumeRoot = path.parse(root).root;
  return {
    botHomes: [path.join(volumeRoot, 'orca-restore-protected-bots')],
    install: [path.join(volumeRoot, 'orca-restore-protected-install')],
    sharedOrSynced: [],
    checkout: [path.join(volumeRoot, 'orca-restore-protected-checkout')],
  };
}

async function readPayload(payloadDirectory: string, prefix = ''): Promise<ActualPayloadFile[]> {
  const output: ActualPayloadFile[] = [];
  for (const entry of await readdir(payloadDirectory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(payloadDirectory, entry.name);
    if (entry.isDirectory()) {
      output.push(...await readPayload(absolute, relative));
    } else {
      const bytes = await readFile(absolute);
      output.push({ path: relative, bytes: bytes.length, sha256: sha256Hex(bytes) });
    }
  }
  return output;
}

interface VerifiedFixture {
  readonly root: string;
  readonly capability: BackupRootCapability;
  readonly directory: string;
  readonly manifest: BackupManifest;
  readonly digest: string;
  readonly payload: readonly ActualPayloadFile[];
  readonly localCopy: VerifiedLocalCopy;
}

function syntheticSnapshotDirectory(
  rawManifest: Record<string, unknown>,
  payloadContents: Record<string, string | Buffer>,
): { directory: string; manifest: BackupManifest; digest: string; localCopy: VerifiedLocalCopy } {
  const parsed = parseBackupManifest(rawManifest);
  if (!parsed.ok) throw new Error(`fixture invalid: ${parsed.reason}`);
  const manifest = parsed.manifest;
  syntheticCounter += 1;
  const directory = path.join(syntheticRoot, `snap-${String(syntheticCounter).padStart(4, '0')}`);
  fs.mkdirSync(path.join(directory, 'payload'), { recursive: true });
  for (const file of manifest.files) {
    if (!(file.path in payloadContents)) throw new Error(`missing synthetic payload for ${file.path}`);
    const content = payloadContents[file.path];
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    if (buffer.length !== file.bytes || sha256Hex(buffer) !== file.sha256) {
      throw new Error(`synthetic payload does not match manifest for ${file.path}`);
    }
    const target = path.join(directory, 'payload', ...file.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buffer);
  }
  const manifestBytes = Buffer.from(canonicalManifestJson(manifest), 'utf8');
  const digest = sha256Hex(manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.sha256'), `${digest}\n`, 'utf8');
  const localCopy = verifySnapshotDirectorySync(syntheticCapability, directory);
  return { directory, manifest: localCopy.manifest, digest: localCopy.manifestSha256, localCopy };
}

async function makeSnapshot(
  files: readonly SnapshotFileInput[],
  options: { readonly missingOptional?: readonly string[] } = {},
): Promise<VerifiedFixture> {
  const root = await tmpDir();
  const capabilityResult = await validateBackupRoot({ root, protectedRoots: syntheticProtectedRoots(root) });
  if (!capabilityResult.ok) throw new Error(capabilityResult.reason);
  const created = await createBackupSnapshot({
    capability: capabilityResult.capability,
    category: 'daily-bots',
    reason: 'synthetic restore fixture',
    files,
    backupId: 'a'.repeat(32),
    createdAt: '2026-12-07T03:00:00.000Z',
    ...(options.missingOptional ? { missingOptional: options.missingOptional } : {}),
  });
  if (!created.ok) throw new Error(`${created.code}: ${created.message}`);
  const verified = await verifyBackupSnapshot({
    capability: capabilityResult.capability,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  if (!verified.ok) throw new Error(verified.reason);
  const payload = await readPayload(path.join(verified.directory, 'payload'));
  // Seal the contract in the same loaded backup module instance that restore
  // imports statically (the test harness loads a synthetic-ACL instance above).
  const localCopy = await verifySnapshotDirectory(capabilityResult.capability, verified.directory);
  return {
    root,
    capability: capabilityResult.capability,
    directory: verified.directory,
    manifest: verified.manifest,
    digest: verified.manifestSha256,
    payload,
    localCopy,
  };
}

function file(sourcePath: string, content: string): SnapshotFileInput {
  return {
    kind: sourcePath.endsWith('.json') ? 'settings-json' : sourcePath.endsWith('.md') ? 'markdown' : 'text',
    path: sourcePath,
    content,
  };
}

function requestFor(
  fixture: { readonly localCopy: VerifiedLocalCopy },
  destinationRoot: string,
  overrides: Partial<RestorePlanRequest> = {},
): RestorePlanRequest {
  return {
    source: { localCopy: fixture.localCopy },
    scope: { mode: 'full' },
    allowedScopes: ['bots'],
    destinationRoot,
    mappings: [{ from: 'bots', to: 'bots' }],
    expectedRevision: 'rev-1',
    currentRevision: 'rev-1',
    ...overrides,
  };
}

function planRequest(request: RestorePlanRequest): RestorePlan {
  const result = planVerifiedRestore(request);
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.plan;
}

function expectFailure(request: RestorePlanRequest, reason: string): RestorePlanResult {
  const result = planVerifiedRestore(request);
  assert.equal(result.ok, false, `expected ${reason}`);
  if (!result.ok) assert.equal(result.reason, reason);
  return result;
}

function syntheticSource(
  filePath: string,
  overrides: Record<string, unknown> = {},
): VerifiedFixtureLike {
  const emptyHash = sha256Hex('');
  const rawManifest: Record<string, unknown> = {
    schemaVersion: 1,
    backupId: 'b'.repeat(32),
    category: 'daily-bots',
    createdAt: '2026-12-07T03:00:00.000Z',
    reason: 'synthetic adversarial restore fixture',
    source: { kind: 'local' },
    bytes: 0,
    files: [{ path: filePath, bytes: 0, sha256: emptyHash }],
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: 'stable',
    ...overrides,
  };
  const built = syntheticSnapshotDirectory(rawManifest, { [filePath]: Buffer.alloc(0) });
  return {
    directory: built.directory,
    manifest: built.manifest,
    digest: built.digest,
    payload: built.localCopy.payload,
    localCopy: built.localCopy,
  };
}

interface VerifiedFixtureLike {
  readonly directory: string;
  readonly manifest: BackupManifest;
  readonly digest: string;
  readonly payload: readonly ActualPayloadFile[];
  readonly localCopy: VerifiedLocalCopy;
}

// ---------------------------------------------------------------------------
// Full and partial planning
// ---------------------------------------------------------------------------

test('full restore produces a bound preview and performs no filesystem writes', async () => {
  const fixture = await makeSnapshot([
    file('bots/notes.md', '# notes\n'),
    file('bots/sub/SKILL.md', '# skill\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const plan = planRequest(requestFor(fixture, destinationRoot));

  assert.equal(plan.backupId, fixture.manifest.backupId);
  assert.equal(plan.sourceDigest, fixture.digest);
  assert.equal(plan.revision, 'rev-1');
  assert.equal(plan.requiresOwnerConfirm, true);
  assert.match(plan.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(plan.preview.fileCount, 2);
  assert.equal(plan.preview.createCount, 2);
  assert.equal(plan.preview.replaceCount, 0);
  assert.deepEqual(plan.operations.map((entry) => entry.sourcePath), ['bots/notes.md', 'bots/sub/SKILL.md']);
  assert.equal(plan.steps.length, 10);
  assert.deepEqual(plan.steps.map((entry) => entry.kind), [
    'lock-source',
    'verify-source',
    'pre-restore-snapshot',
    'record-absent-markers',
    'stage-payload',
    'verify-staged',
    'journal',
    'swap',
    'readback',
    'rollback',
  ]);
  assert.equal(plan.steps.find((entry) => entry.kind === 'pre-restore-snapshot')?.required, true);
  assert.equal(fs.existsSync(destinationRoot), false, 'planning must not create the destination');
});

test('partial restore selects only the included scope', async () => {
  const fixture = await makeSnapshot([
    file('bots/notes.md', '# notes\n'),
    file('bots/sub/SKILL.md', '# skill\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const plan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/sub'] },
  }));
  assert.equal(plan.preview.fileCount, 1);
  assert.equal(plan.operations[0].sourcePath, 'bots/sub/SKILL.md');
  assert.equal(plan.scope.mode, 'partial');
});

test('destination mapping computes create, replace and unchanged preview states', async () => {
  const fixture = await makeSnapshot([
    file('bots/notes.md', '# notes\n'),
    file('bots/other.md', '# other\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const byPath = new Map(fixture.manifest.files.map((entry) => [entry.path, entry]));
  const plan = planRequest(requestFor(fixture, destinationRoot, {
    destinationInventory: [
      { path: 'restored/notes.md', kind: 'file', sha256: byPath.get('bots/notes.md')!.sha256 },
      { path: 'restored/other.md', kind: 'file', sha256: 'f'.repeat(64) },
    ],
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.equal(plan.preview.createCount, 0);
  assert.equal(plan.preview.unchangedCount, 1);
  assert.equal(plan.preview.replaceCount, 1);
  assert.equal(plan.operations.find((entry) => entry.sourcePath === 'bots/other.md')?.status, 'replace');
  assert.equal(plan.operations.find((entry) => entry.sourcePath === 'bots/notes.md')?.destinationRelativePath, 'restored/notes.md');
});

test('the plan fingerprint binds backup id, digest, revision and operations', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const first = planRequest(requestFor(fixture, destinationRoot));
  const second = planRequest(requestFor(fixture, destinationRoot, {
    expectedRevision: 'rev-2',
    currentRevision: 'rev-2',
  }));
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(second.revision, 'rev-2');
  const existing = planRequest(requestFor(fixture, destinationRoot, {
    destinationInventory: [{ path: 'bots/notes.md', kind: 'file', sha256: 'a'.repeat(64) }],
  }));
  assert.equal(existing.operations[0].status, 'replace');
  assert.notEqual(first.fingerprint, existing.fingerprint);
});

// ---------------------------------------------------------------------------
// Identity, digest and stale revision
// ---------------------------------------------------------------------------

test('restore rejects a stale revision and unverified or malformed source contracts', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);

  expectFailure({ ...base, currentRevision: 'rev-2' }, 'stale-revision');
  expectFailure({ ...base, source: { localCopy: { ...fixture.localCopy } } as never }, 'unverified-local-copy');
  expectFailure({ ...base, source: { localCopy: JSON.parse(JSON.stringify(fixture.localCopy)) } as never }, 'unverified-local-copy');
  expectFailure({ ...base, source: { localCopy: fixture.localCopy, archive: true } as never }, 'archive-not-supported');
  expectFailure({
    ...base,
    source: {
      kind: 'local-snapshot',
      manifest: fixture.manifest,
      manifestSha256: fixture.digest,
      backupId: fixture.manifest.backupId,
      category: fixture.manifest.category,
      payload: fixture.payload,
    } as never,
  }, 'invalid-source');
});

// ---------------------------------------------------------------------------
// Exact inventory and disk verification
// ---------------------------------------------------------------------------

test('disk verification refuses missing, extra, size-drifting and hash-drifting payload entries', async () => {
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const verify = async (fixture: VerifiedFixture) => verifyBackupSnapshot({
    capability: fixture.capability,
    category: 'daily-bots',
    backupId: 'a'.repeat(32),
  });
  const payloadPath = (fixture: VerifiedFixture, relative: string) => path.join(fixture.directory, 'payload', ...relative.split('/'));

  const missing = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  await rm(payloadPath(missing, 'bots/notes.md'));
  const missingResult = await verify(missing);
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) assert.equal(missingResult.reason, 'missing-file');

  const extra = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  await writeFile(payloadPath(extra, 'bots/extra.md'), 'extra\n', 'utf8');
  const extraResult = await verify(extra);
  assert.equal(extraResult.ok, false);
  if (!extraResult.ok) assert.equal(extraResult.reason, 'unexpected-file');

  const sized = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  await writeFile(payloadPath(sized, 'bots/notes.md'), 'short', 'utf8');
  const sizedResult = await verify(sized);
  assert.equal(sizedResult.ok, false);
  if (!sizedResult.ok) assert.equal(sizedResult.reason, 'size-mismatch');

  const hashed = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const originalLength = Buffer.byteLength('# notes\n', 'utf8');
  await writeFile(payloadPath(hashed, 'bots/notes.md'), 'x'.repeat(originalLength), 'utf8');
  const hashedResult = await verify(hashed);
  assert.equal(hashedResult.ok, false);
  if (!hashedResult.ok) assert.equal(hashedResult.reason, 'hash-mismatch');

  const base = requestFor(await makeSnapshot([file('bots/notes.md', '# notes\n')]), destinationRoot);
  expectFailure({
    ...base,
    source: {
      localCopy: {
        ...base.source.localCopy,
        payload: [...base.source.localCopy.payload, { path: 'bots/extra.md', bytes: 0, sha256: sha256Hex('') }],
      },
    } as never,
  }, 'unverified-local-copy');
});

test('disk verification rejects an oversized payload before restore planning', async () => {
  const directory = path.join(syntheticRoot, 'oversized-snapshot');
  fs.mkdirSync(path.join(directory, 'payload', 'bots'), { recursive: true });
  const buffer = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
  fs.writeFileSync(path.join(directory, 'payload', 'bots', 'big.md'), buffer);
  const raw = {
    schemaVersion: 1,
    backupId: 'b'.repeat(32),
    category: 'daily-bots',
    createdAt: '2026-12-07T03:00:00.000Z',
    reason: 'synthetic oversized restore fixture',
    source: { kind: 'local' },
    bytes: buffer.length,
    files: [{ path: 'bots/big.md', bytes: buffer.length, sha256: sha256Hex(buffer) }],
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: 'stable',
  };
  const parsed = parseBackupManifest(raw);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const manifestBytes = Buffer.from(canonicalManifestJson(parsed.manifest), 'utf8');
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.sha256'), `${sha256Hex(manifestBytes)}\n`, 'utf8');
  assert.throws(
    () => verifySnapshotDirectorySync(syntheticCapability, directory),
    (error: Error & { reason?: string }) => error.name === 'SnapshotEngineError' && error.reason === 'too-large',
  );
});

// ---------------------------------------------------------------------------
// Protected paths, archives and portable packs
// ---------------------------------------------------------------------------

test('restore rejects auth, session and Orca-managed source paths', () => {
  for (const [filePath, scope] of [
    ['sessions.json', 'sessions.json'],
    ['auth/credentials.md', 'auth'],
    ['bots/.orca/config.md', 'bots'],
    ['bots/orca-managed-state.md', 'bots'],
    ['bots/private_key.md', 'bots/private_key.md'],
  ] as const) {
    const synthetic = syntheticSource(filePath);
    const request = requestFor(synthetic, path.join('C:', 'synthetic-destination'), {
      allowedScopes: [scope],
      mappings: [{ from: filePath, to: 'restored.md' }],
    });
    expectFailure(request, 'protected-source-path');
  }
});

test('restore rejects NFKC-aliased protected source paths', () => {
  for (const filePath of [
    'ｓｅｓｓｉｏｎｓ．ｊｓｏｎ',
    'ａｕｔｈ/ｃｒｅｄｅｎｔｉａｌｓ．ｍｄ',
    'bots/ｎｏｔｅｓ．ｅｎｖ',
    'bots/ｓｅｃｕｒｉｔｙ－ａｕｄｉｔ．ｊｓｏｎ',
  ] as const) {
    const synthetic = syntheticSource(filePath);
    const request = requestFor(synthetic, path.join('C:', 'synthetic-destination'), {
      allowedScopes: [filePath],
      mappings: [{ from: filePath, to: 'restored.md' }],
    });
    expectFailure(request, 'protected-source-path');
  }
});

test('restore rejects NFKC-aliased protected manifest absent markers', () => {
  const synthetic = syntheticSource('bots/notes.md', {
    missingOptional: ['ｓｅｓｓｉｏｎｓ．ｊｓｏｎ'],
    consistency: 'partial',
  });
  expectFailure(
    requestFor(synthetic, path.join('C:', 'synthetic-destination')),
    'protected-source-path',
  );
});

test('restore rejects NFKC-aliased protected destination paths', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  for (const to of ['ｓｅｓｓｉｏｎｓ．ｊｓｏｎ', 'ａｕｔｈ', '.ｏｒｃａ'] as const) {
    expectFailure(
      requestFor(fixture, destinationRoot, { mappings: [{ from: 'bots', to }] }),
      'protected-destination',
    );
  }
});

test('restore rejects NFKC-aliased protected absent markers and mapped markers', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);

  expectFailure(
    { ...base, absentMarkers: ['bots/ｓｅｓｓｉｏｎｓ．ｊｓｏｎ'] },
    'invalid-absent-marker',
  );
  expectFailure(requestFor(fixture, destinationRoot, {
    mappings: [
      { from: 'bots/notes.md', to: 'restored.md' },
      { from: 'bots/ａｂｓｅｎｔ．ｔｘｔ', to: 'ａｕｔｈ' },
    ],
    absentMarkers: ['bots/ａｂｓｅｎｔ．ｔｘｔ'],
  }), 'protected-destination');
});

test('restore accepts only sealed local copies and refuses archive, portable and foreign inputs', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);

  expectFailure({ ...base, source: { kind: 'archive' } as never }, 'archive-not-supported');
  expectFailure({ ...base, source: { kind: 'archive', archive: true } as never }, 'archive-not-supported');
  expectFailure({ ...base, source: { ...base.source, archive: true } as never }, 'archive-not-supported');
  expectFailure({ ...base, source: { kind: 'portable-pack', ownerApproved: true } as never }, 'untrusted-portable-pack');
  expectFailure({ ...base, source: { ...base.source, ownerApproved: true } as never }, 'untrusted-portable-pack');
  expectFailure({ ...base, source: { localCopy: { ...fixture.localCopy } } as never }, 'unverified-local-copy');

  const directory = path.join(syntheticRoot, 'imported-snapshot');
  fs.mkdirSync(path.join(directory, 'payload', 'bots'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'payload', 'bots', 'notes.md'), Buffer.alloc(0));
  const raw = {
    schemaVersion: 1,
    backupId: 'b'.repeat(32),
    category: 'daily-bots',
    createdAt: '2026-12-07T03:00:00.000Z',
    reason: 'synthetic foreign restore fixture',
    source: { kind: 'imported' },
    bytes: 0,
    files: [{ path: 'bots/notes.md', bytes: 0, sha256: sha256Hex('') }],
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: 'stable',
  };
  const parsed = parseBackupManifest(raw);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const manifestBytes = Buffer.from(canonicalManifestJson(parsed.manifest), 'utf8');
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifestBytes);
  fs.writeFileSync(path.join(directory, 'manifest.sha256'), `${sha256Hex(manifestBytes)}\n`, 'utf8');
  assert.throws(
    () => verifySnapshotDirectorySync(syntheticCapability, directory),
    (error: Error & { reason?: string }) => error.name === 'SnapshotEngineError' && error.reason === 'source-not-local',
  );
});

test('restore accepts UTF-8 text paths with archive-looking extensions from verified local copies', async () => {
  const extensions = ['.zip', '.zipx', '.tar', '.gz', '.tgz', '.bz2', '.tbz2', '.xz', '.txz', '.7z', '.rar', '.zst', '.cab', '.iso'];
  for (const extension of extensions) {
    const source = syntheticSource(`bots/payload${extension}`);
    const plan = planRequest(requestFor(source, path.join('C:', 'synthetic-destination')));
    assert.equal(plan.operations[0].sourcePath, `bots/payload${extension}`);
  }

  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  for (const extension of extensions) {
    const plan = planRequest(requestFor(fixture, destinationRoot, {
      mappings: [{ from: 'bots/notes.md', to: `restored/payload${extension}` }],
    }));
    assert.equal(plan.operations[0].destinationRelativePath, `restored/payload${extension}`);
  }

  const aliases = [
    'foo．ｚｉｐ',
    'foo.ｚｉｐ',
    'foo．zip',
    'ｆｏｏ．ｚｉｐ',
    'ｆｏｏ．ＺＩＰ',
    'foo．ｔａｒ．ｇｚ',
    'foo．７ｚ',
    'foo．ｔｂｚ２',
  ] as const;
  for (const alias of aliases) {
    assert.notEqual(alias.toLowerCase(), alias.normalize('NFKC').toLowerCase());
    const source = syntheticSource(`bots/${alias}`);
    assert.equal(planRequest(requestFor(source, path.join('C:', 'synthetic-destination'))).operations[0].sourcePath, `bots/${alias}`);
    assert.equal(planRequest(requestFor(fixture, destinationRoot, {
      mappings: [{ from: 'bots/notes.md', to: `restored/${alias}` }],
    })).operations[0].destinationRelativePath, `restored/${alias}`);
    const withMarker = syntheticSource('bots/notes.md', {
      missingOptional: [`bots/${alias}`],
      consistency: 'partial',
    });
    const markerPlan = planRequest(requestFor(withMarker, path.join('C:', 'synthetic-destination')));
    assert.deepEqual(markerPlan.absentMarkers, [{ path: `bots/${alias}`, origin: 'manifest' }]);
    const base = requestFor(fixture, destinationRoot);
    const requestMarkerPlan = planRequest({ ...base, absentMarkers: [`bots/${alias}`] });
    assert.deepEqual(requestMarkerPlan.absentMarkers, [{ path: `bots/${alias}`, origin: 'request' }]);
  }

  const withAliasMarkers = syntheticSource('bots/notes.md', {
    missingOptional: ['bots/absent.txt'],
    consistency: 'partial',
  });
  const plan = planRequest(requestFor(withAliasMarkers, destinationRoot, {
    absentMarkers: ['bots/request-absent.txt'],
  }));
  assert.deepEqual(plan.absentMarkers.map((entry) => `${entry.origin}:${entry.path}`).sort(), [
    'manifest:bots/absent.txt',
    'request:bots/request-absent.txt',
  ]);
});

test('partial restore filters out-of-scope optional markers and keeps in-scope archive-looking ones', () => {
  const destinationRoot = path.join('C:', 'synthetic-destination');
  const fixture = syntheticSource('bots/a/notes.md', {
    missingOptional: ['bots/b/foo．ｚｉｐ', 'bots/b/PAYLOAD.ZIP'],
    consistency: 'partial',
  });

  const plan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.deepEqual(plan.operations.map((entry) => entry.sourcePath), ['bots/a/notes.md']);
  assert.deepEqual(plan.absentMarkers, []);
  assert.equal(JSON.stringify(plan).includes('foo．ｚｉｐ'), false);
  assert.equal(JSON.stringify(plan).includes('PAYLOAD.ZIP'), false);

  const inScope = syntheticSource('bots/a/notes.md', {
    missingOptional: ['bots/a/foo．ｚｉｐ'],
    consistency: 'partial',
  });
  const inScopePlan = planRequest(requestFor(inScope, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.deepEqual(inScopePlan.absentMarkers, [{ path: 'restored/a/foo．ｚｉｐ', origin: 'manifest' }]);
});

// ---------------------------------------------------------------------------
// Scope and destination mapping
// ---------------------------------------------------------------------------

test('restore enforces a non-empty scope allowlist', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);
  expectFailure({ ...base, allowedScopes: [] }, 'scope-empty');
  expectFailure({ ...base, scope: { mode: 'partial', include: [] } }, 'invalid-scope');
  expectFailure({ ...base, scope: { mode: 'partial', include: ['nope'] } }, 'empty-selection');
});

test('restore rejects selections outside the allowed scope', async () => {
  const fixture = await makeSnapshot([file('sunday/readings.json', '{"language":"en"}')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot, {
    allowedScopes: ['bots'],
    mappings: [{ from: 'sunday', to: 'sunday' }],
  });
  expectFailure(base, 'scope-not-allowed');
});

test('restore requires a unique, non-overlapping and covering destination mapping', async () => {
  const fixture = await makeSnapshot([
    file('bots/a.md', '# a\n'),
    file('bots/sub/b.md', '# b\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);

  expectFailure({ ...base, mappings: [] }, 'invalid-mapping');
  expectFailure({ ...base, mappings: [{ from: 'bots/sub', to: 'x' }] }, 'mapping-uncovered');
  expectFailure({
    ...base,
    mappings: [{ from: 'bots', to: 'a' }, { from: 'bots/sub', to: 'b' }],
  }, 'mapping-overlap');
  expectFailure({
    ...base,
    mappings: [{ from: 'bots/a.md', to: 'same.md' }, { from: 'bots/sub/b.md', to: 'same.md' }],
  }, 'duplicate-destination');
  expectFailure({
    ...base,
    mappings: [{ from: 'bots', to: '' }, { from: 'bots/a.md', to: 'a.md' }],
  }, 'mapping-overlap');
});

test('restore detects non-adjacent mapping overlaps without relying on sorting or adjacency', async () => {
  const fixture = await makeSnapshot([
    file('bots/a/x.md', '# x\n'),
    file('bots/a/b/y.md', '# y\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  // Lengths 8, 7 and 6: sorting puts the unrelated 'bots/xy' between the
  // ancestor 'bots/a' and its descendant 'bots/a/b'.
  expectFailure(requestFor(fixture, destinationRoot, {
    mappings: [
      { from: 'bots/a', to: 'one' },
      { from: 'bots/xy', to: 'two' },
      { from: 'bots/a/b', to: 'three' },
    ],
  }), 'mapping-overlap');
});

test('restore detects case and Unicode alias mapping overlaps', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  // Both prefixes sit inside the same allowed scope but alias-collide.
  expectFailure(requestFor(fixture, destinationRoot, {
    allowedScopes: ['bots'],
    mappings: [
      { from: 'bots/Data', to: 'one' },
      { from: 'bots/data/sub', to: 'two' },
    ],
  }), 'mapping-overlap');
  // Fullwidth compatibility spelling (NFKC folds it to 'sub').
  expectFailure(requestFor(fixture, destinationRoot, {
    allowedScopes: ['bots'],
    mappings: [
      { from: 'bots/Ｓub', to: 'one' },
      { from: 'bots/sub/deep', to: 'two' },
    ],
  }), 'mapping-overlap');
});

test('length-changing NFKC mapping aliases keep exact destination suffixes', async () => {
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const expectedNotes = path.join(destinationRoot, 'restored', 'notes.md');
  const expectedNotesTxt = path.join(destinationRoot, 'restored', 'notes.txt');

  // Mapping alias longer than the source spelling: `ﬁ` (U+FB01) folds to `fi`
  // under NFKC, so `from.length` is shorter than the matched alias key.
  // Raw slicing used to leave `restored/e/notes.md`.
  const fileLonger = planRequest(requestFor(syntheticSource('bots/file/notes.md'), destinationRoot, {
    mappings: [{ from: 'bots/ﬁle', to: 'restored' }],
  }));
  assert.deepEqual(fileLonger.operations.map((entry) => entry.destinationRelativePath), ['restored/notes.md']);
  assert.equal(fileLonger.operations[0].destinationPath, expectedNotes);
  assert.equal(fileLonger.operations[0].sourcePath, 'bots/file/notes.md');

  const markerLonger = planRequest(requestFor(
    syntheticSource('bots/other.txt', { missingOptional: ['bots/file/notes.txt'], consistency: 'partial' }),
    destinationRoot,
    {
      mappings: [
        { from: 'bots/ﬁle', to: 'restored' },
        { from: 'bots/other.txt', to: 'other' },
      ],
    },
  ));
  assert.deepEqual(markerLonger.absentMarkers.map((entry) => entry.path), ['restored/notes.txt']);
  assert.equal(markerLonger.operations[0].destinationRelativePath, 'other');

  // Mapping alias shorter than the source spelling: raw slicing used to drop
  // the first character of the suffix (`restored/otes.md`).
  const fileShorter = planRequest(requestFor(syntheticSource('bots/ﬁle/notes.md'), destinationRoot, {
    mappings: [{ from: 'bots/file', to: 'restored' }],
  }));
  assert.deepEqual(fileShorter.operations.map((entry) => entry.destinationRelativePath), ['restored/notes.md']);
  assert.equal(fileShorter.operations[0].destinationPath, expectedNotes);
  assert.equal(fileShorter.operations[0].sourcePath, 'bots/ﬁle/notes.md');

  const markerShorter = planRequest(requestFor(
    syntheticSource('bots/other.txt', { missingOptional: ['bots/ﬁle/notes.txt'], consistency: 'partial' }),
    destinationRoot,
    {
      mappings: [
        { from: 'bots/file', to: 'restored' },
        { from: 'bots/other.txt', to: 'other' },
      ],
    },
  ));
  assert.deepEqual(markerShorter.absentMarkers.map((entry) => entry.path), ['restored/notes.txt']);
  assert.equal(markerShorter.operations[0].destinationRelativePath, 'other');

  // The suffix keeps the original spelling in a root mapping as well.
  const rootMapping = planRequest(requestFor(syntheticSource('bots/ﬁle/notes.md'), destinationRoot, {
    mappings: [{ from: 'bots/file', to: '' }],
  }));
  assert.deepEqual(rootMapping.operations.map((entry) => entry.destinationRelativePath), ['notes.md']);
  assert.equal(rootMapping.operations[0].destinationPath, path.join(destinationRoot, 'notes.md'));
  assert.ok(rootMapping.operations.every((entry) => path.basename(entry.destinationPath) !== 'otes.md'));
  assert.ok(markerShorter.absentMarkers.every((entry) => path.basename(entry.path) !== 'otes.txt'));
});

test('restore rejects destination directory, file and prefix conflicts', async () => {
  const fixture = await makeSnapshot([
    file('bots/notes.md', '# notes\n'),
    file('bots/sub/SKILL.md', '# skill\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);

  expectFailure({
    ...base,
    mappings: [{ from: 'bots', to: 'restored' }],
    destinationInventory: [{ path: 'restored/notes.md', kind: 'directory' }],
  }, 'destination-conflict');
  expectFailure({
    ...base,
    mappings: [{ from: 'bots', to: 'restored' }],
    destinationInventory: [{ path: 'restored', kind: 'file', sha256: 'f'.repeat(64) }],
  }, 'destination-conflict');
  expectFailure({
    ...base,
    mappings: [{ from: 'bots', to: 'restored' }],
    destinationInventory: [{ path: 'restored/notes.md', kind: 'file', sha256: 'f'.repeat(64) }, { path: 'RESTORED/NOTES.md', kind: 'file', sha256: 'f'.repeat(64) }],
  }, 'destination-conflict');
});

test('restore rejects a restored file that is an ancestor of an existing destination entry', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  expectFailure(requestFor(fixture, destinationRoot, {
    mappings: [{ from: 'bots', to: 'restored' }],
    // No implicit 'restored/notes.md' directory entry is supplied.
    destinationInventory: [{ path: 'restored/notes.md/child.txt', kind: 'file' }],
  }), 'destination-conflict');
});

test('restore rejects internal file/directory contradictions in the destination inventory', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  expectFailure(requestFor(fixture, destinationRoot, {
    mappings: [{ from: 'bots', to: 'restored' }],
    destinationInventory: [
      { path: 'restored', kind: 'file', sha256: 'f'.repeat(64) },
      { path: 'restored/notes.md', kind: 'file', sha256: 'f'.repeat(64) },
    ],
  }), 'destination-conflict');
  expectFailure(requestFor(fixture, destinationRoot, {
    mappings: [{ from: 'bots', to: 'restored' }],
    destinationInventory: [
      { path: 'restored/notes.md', kind: 'file', sha256: 'f'.repeat(64) },
      { path: 'RESTORED/NOTES.md/child.txt', kind: 'file', sha256: 'f'.repeat(64) },
    ],
  }), 'destination-conflict');
});

test('restore detects alias-aware prefix collisions between restored operations', async () => {
  const fixture = await makeSnapshot([
    file('bots/notes.md', '# notes\n'),
    file('sunday/readme.md', '# readme\n'),
  ]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  expectFailure(requestFor(fixture, destinationRoot, {
    allowedScopes: ['bots', 'sunday'],
    mappings: [
      { from: 'bots/notes.md', to: 'Restored/notes.md' },
      { from: 'sunday', to: 'restored/notes.md/sub' },
    ],
  }), 'destination-conflict');
});

test('restore rejects a volume root with no path segments as the destination root', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  expectFailure(
    requestFor(fixture, path.parse(process.cwd()).root),
    'invalid-destination-root',
  );
});

test('restore rejects a destination inside a protected root', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);
  expectFailure({ ...base, protectedDestinationRoots: [destinationRoot] }, 'protected-destination');
  expectFailure({
    ...base,
    protectedDestinationRoots: [path.join(destinationRoot, 'bots')],
  }, 'protected-destination');
  expectFailure({ ...base, mappings: [{ from: 'bots', to: 'auth' }] }, 'protected-destination');
  expectFailure({ ...base, mappings: [{ from: 'bots', to: '.orca' }] }, 'protected-destination');
});

// ---------------------------------------------------------------------------
// Absent markers
// ---------------------------------------------------------------------------

test('restore carries manifest and request absent markers into the plan', async () => {
  const fixture = await makeSnapshot(
    [file('bots/notes.md', '# notes\n')],
    { missingOptional: ['bots/absent.txt'] },
  );
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const plan = planRequest(requestFor(fixture, destinationRoot, {
    absentMarkers: ['bots/request-absent.txt'],
  }));
  assert.deepEqual(plan.absentMarkers.map((entry) => `${entry.origin}:${entry.path}`).sort(), [
    'manifest:bots/absent.txt',
    'request:bots/request-absent.txt',
  ]);
});

test('restore rejects absent markers that collide, escape or name protected paths', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const base = requestFor(fixture, destinationRoot);

  expectFailure({ ...base, absentMarkers: ['bots/notes.md'] }, 'absent-marker-conflict');
  expectFailure({ ...base, absentMarkers: ['bots'] }, 'absent-marker-conflict');
  expectFailure({ ...base, absentMarkers: ['../escape.txt'] }, 'invalid-absent-marker');
  expectFailure({ ...base, absentMarkers: ['auth/secret.md'] }, 'invalid-absent-marker');
  expectFailure({ ...base, absentMarkers: ['sunday/outside.txt'] }, 'invalid-absent-marker');
});

test('restore rejects absent markers outside the allowed or active partial scope', async () => {
  const manifestLeak = await makeSnapshot(
    [file('bots/notes.md', '# notes\n')],
    { missingOptional: ['sunday/outside.txt'] },
  );
  expectFailure(requestFor(manifestLeak, path.join(await tmpDir(), 'dest'), {
    allowedScopes: ['bots'],
    mappings: [{ from: 'bots', to: 'bots' }],
  }), 'invalid-absent-marker');

  const partialLeak = await makeSnapshot([
    file('bots/notes.md', '# notes\n'),
    file('bots/sub/SKILL.md', '# skill\n'),
  ]);
  expectFailure(requestFor(partialLeak, path.join(await tmpDir(), 'dest'), {
    scope: { mode: 'partial', include: ['bots/sub'] },
    absentMarkers: ['bots/notes.md'],
  }), 'invalid-absent-marker');
});

test('partial restore ignores out-of-scope manifest optional markers', async () => {
  const fixture = await makeSnapshot(
    [file('bots/a/notes.md', '# a\n'), file('bots/b/notes.md', '# b\n')],
    { missingOptional: ['bots/b/optional.txt'] },
  );
  const destinationRoot = path.join(await tmpDir(), 'dest');

  const plan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    allowedScopes: ['bots'],
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.deepEqual(plan.operations.map((entry) => entry.sourcePath), ['bots/a/notes.md']);
  assert.deepEqual(plan.absentMarkers, []);
  assert.equal(JSON.stringify(plan).includes('bots/b/optional.txt'), false);

  // The same filter applies when the active include is also the only allowed scope.
  const narrowPlan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    allowedScopes: ['bots/a'],
    mappings: [{ from: 'bots/a', to: 'restored-a' }],
  }));
  assert.deepEqual(narrowPlan.operations.map((entry) => entry.sourcePath), ['bots/a/notes.md']);
  assert.deepEqual(narrowPlan.absentMarkers, []);

  // Full mode keeps strict rejection for a manifest marker outside allowedScopes.
  const fullFixture = await makeSnapshot(
    [file('bots/a/notes.md', '# a\n')],
    { missingOptional: ['bots/b/optional.txt'] },
  );
  expectFailure(requestFor(fullFixture, destinationRoot, {
    allowedScopes: ['bots/a'],
    mappings: [{ from: 'bots/a', to: 'restored-a' }],
  }), 'invalid-absent-marker');
});

test('partial restore keeps an in-scope manifest marker that aliases the allowedScopes spelling', async () => {
  const fixture = await makeSnapshot(
    [file('bots/a/sub/notes.md', '# notes\n')],
    { missingOptional: ['bots/a/outside-allowed.txt'] },
  );
  const destinationRoot = path.join(await tmpDir(), 'dest');

  const plan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    allowedScopes: ['Bots/A'],
    mappings: [{ from: 'Bots/A', to: 'restored' }],
  }));
  assert.deepEqual(plan.operations.map((entry) => entry.sourcePath), ['bots/a/sub/notes.md']);
  assert.deepEqual(plan.absentMarkers.map((entry) => `${entry.origin}:${entry.path}`), [
    'manifest:restored/outside-allowed.txt',
  ]);
});

test('partial restore matches manifest optional markers by case and NFKC alias', async () => {
  const fixture = await makeSnapshot(
    [file('bots/a/notes.md', '# notes\n')],
    { missingOptional: ['bots/A/case.txt', 'bots/Ａ/unicode.txt'] },
  );
  const destinationRoot = path.join(await tmpDir(), 'dest');

  const plan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    allowedScopes: ['bots'],
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.deepEqual(plan.operations.map((entry) => entry.sourcePath), ['bots/a/notes.md']);
  assert.deepEqual(plan.absentMarkers.map((entry) => `${entry.origin}:${entry.path}`).sort(), [
    'manifest:restored/A/case.txt',
    'manifest:restored/Ａ/unicode.txt',
  ]);
});

test('partial restore filters out-of-scope manifest optional markers by alias', async () => {
  const fixture = await makeSnapshot(
    [file('bots/a/notes.md', '# notes\n'), file('bots/b/notes.md', '# b\n')],
    { missingOptional: ['bots/b/optional.txt', 'bots/B/aliased-optional.txt'] },
  );
  const destinationRoot = path.join(await tmpDir(), 'dest');

  const plan = planRequest(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    allowedScopes: ['bots'],
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.deepEqual(plan.operations.map((entry) => entry.sourcePath), ['bots/a/notes.md']);
  assert.deepEqual(plan.absentMarkers, []);
  assert.equal(JSON.stringify(plan).includes('optional.txt'), false);

  // Explicit request markers outside the allowed/active scope still fail closed.
  expectFailure(requestFor(fixture, destinationRoot, {
    scope: { mode: 'partial', include: ['bots/a'] },
    allowedScopes: ['bots'],
    mappings: [{ from: 'bots', to: 'restored' }],
    absentMarkers: ['bots/B/explicit.txt'],
  }), 'invalid-absent-marker');
});

test('restore maps absent markers into destination space before collision checks', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  // The marker source path differs from the restored destination, but the
  // mapped marker collides with the mapped file.
  expectFailure(requestFor(fixture, destinationRoot, {
    mappings: [{ from: 'bots', to: 'restored' }],
    absentMarkers: ['bots/notes.md'],
  }), 'absent-marker-conflict');
  // Case-insensitive destination collision with a restored operation.
  expectFailure(requestFor(fixture, destinationRoot, {
    absentMarkers: ['bots/NOTES.md'],
  }), 'absent-marker-conflict');
  // Prefix collision between two markers after mapping.
  const withMarker = await makeSnapshot(
    [file('bots/notes.md', '# notes\n')],
    { missingOptional: ['bots/absent.txt'] },
  );
  expectFailure(requestFor(withMarker, destinationRoot, {
    absentMarkers: ['bots/absent.txt/child.txt'],
  }), 'absent-marker-conflict');
});

test('restore maps absent markers through non-identity destination mappings', async () => {
  const fixture = await makeSnapshot(
    [file('bots/notes.md', '# notes\n')],
    { missingOptional: ['bots/absent.txt'] },
  );
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const plan = planRequest(requestFor(fixture, destinationRoot, {
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.deepEqual(plan.absentMarkers.map((entry) => entry.path), ['restored/absent.txt']);
});

// ---------------------------------------------------------------------------
// Immutability
// ---------------------------------------------------------------------------

test('restore plans are immutable and do not mutate the source manifest', async () => {
  const fixture = await makeSnapshot([file('bots/notes.md', '# notes\n')]);
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const before = JSON.stringify(fixture.manifest);
  const plan = planRequest(requestFor(fixture, destinationRoot));
  assert.equal(JSON.stringify(fixture.manifest), before);
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.operations), true);
  assert.equal(Object.isFrozen(plan.steps), true);
  assert.ok(plan.operations.every((entry) => Object.isFrozen(entry)));
});


// ---------------------------------------------------------------------------
// B1b: updated limits, skill text, bot binding and partial omissions
// ---------------------------------------------------------------------------

async function sourceForFiles(
  paths: readonly string[],
  overrides: Record<string, unknown> = {},
  sizes: Record<string, number> = {},
): Promise<VerifiedFixtureLike> {
  const contents: Record<string, Buffer> = {};
  const files = paths.map((filePath) => {
    const buffer = Buffer.alloc(sizes[filePath] ?? 0, 0x61);
    contents[filePath] = buffer;
    return { path: filePath, bytes: buffer.length, sha256: sha256Hex(buffer) };
  });
  const bytes = files.reduce((sum, entry) => sum + entry.bytes, 0);
  const built = syntheticSnapshotDirectory({
    schemaVersion: 1,
    backupId: 'c'.repeat(32),
    category: 'daily-bots',
    createdAt: '2026-12-07T03:00:00.000Z',
    reason: 'synthetic restore fixture',
    source: { kind: 'local' },
    bytes,
    files,
    missingOptional: [],
    exporterVersion: '1.0.0',
    consistency: 'stable',
    ...overrides,
  }, contents);
  return {
    directory: built.directory,
    manifest: built.manifest,
    digest: built.digest,
    payload: built.localCopy.payload,
    localCopy: built.localCopy,
  };
}

test('restore accepts the updated limits and recovers skill text files as data', async () => {
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const skills = await sourceForFiles([
    'skills/model-profile/SKILL.md',
    'skills/model-profile/scripts/run.py',
    '.agents/skills/demo/SKILL.md',
    'data/notes.json',
  ]);
  const plan = planRequest({
    ...requestFor(skills, destinationRoot, {
      allowedScopes: ['skills', '.agents', 'data'],
      mappings: [
        { from: 'skills', to: 'skills' },
        { from: '.agents', to: '.agents' },
        { from: 'data', to: 'data' },
      ],
    }),
  });
  assert.equal(plan.preview.fileCount, 4);
  assert.ok(plan.operations.some((entry) => entry.sourcePath === 'skills/model-profile/SKILL.md'));
  assert.ok(plan.operations.some((entry) => entry.sourcePath === 'skills/model-profile/scripts/run.py'));
  assert.ok(plan.operations.some((entry) => entry.sourcePath === '.agents/skills/demo/SKILL.md'));

  const manyPaths = Array.from({ length: 300 }, (_, index) => `data/file-${String(index).padStart(4, '0')}.md`);
  const many = await sourceForFiles(manyPaths);
  const manyPlan = planRequest(requestFor(many, destinationRoot, {
    allowedScopes: ['data'],
    mappings: [{ from: 'data', to: 'data' }],
  }));
  assert.equal(manyPlan.preview.fileCount, 300);

  const fiveMb = await sourceForFiles(['data/large.txt'], {}, { 'data/large.txt': 5 * 1024 * 1024 });
  const fiveMbPlan = planRequest(requestFor(fiveMb, destinationRoot, {
    allowedScopes: ['data'],
    mappings: [{ from: 'data', to: 'data' }],
  }));
  assert.equal(fiveMbPlan.preview.files[0].bytes, 5 * 1024 * 1024);

  for (const managed of ['AGENTS.md', 'CLAUDE.md', 'bot.json', '.cache/entry.md', 'logs/raw.txt']) {
    const source = await sourceForFiles([managed]);
    expectFailure(requestFor(source, destinationRoot, {
      allowedScopes: [managed],
      mappings: [{ from: managed, to: 'restored.txt' }],
    }), 'protected-source-path');
  }
  const normal = await sourceForFiles(['bots/notes.md']);
  expectFailure(requestFor(normal, destinationRoot, {
    mappings: [{ from: 'bots', to: 'AGENTS.md' }],
  }), 'protected-destination');
});

test('restore binds a pack bot id and previews both names for a replacement bot', async () => {
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const oldBot = await sourceForFiles(['bots/notes.md'], { botId: 'bot_old-1', botName: 'sunday' });
  const base = requestFor(oldBot, destinationRoot);
  expectFailure(base, 'invalid-bot-binding');

  const same = planRequest({
    ...base,
    botBinding: { mode: 'same-bot', destinationBotId: 'bot_old-1' },
  });
  assert.equal(same.sourceBotId, 'bot_old-1');
  assert.equal(same.sourceBotName, 'sunday');
  assert.equal(same.botBinding?.mode, 'same-bot');
  assert.equal(same.botBinding?.previewsBothNames, false);

  expectFailure({
    ...base,
    botBinding: { mode: 'same-bot', destinationBotId: 'bot_other-2' },
  }, 'bot-id-mismatch');

  const replacement = planRequest({
    ...base,
    botBinding: { mode: 'replacement-bot', destinationBotId: 'bot_new-2', destinationBotName: 'monday' },
  });
  assert.deepEqual(replacement.botBinding, {
    mode: 'replacement-bot',
    sourceBotId: 'bot_old-1',
    sourceBotName: 'sunday',
    destinationBotId: 'bot_new-2',
    destinationBotName: 'monday',
    previewsBothNames: true,
  });
  assert.notEqual(replacement.fingerprint, same.fingerprint);

  expectFailure({
    ...base,
    botBinding: { mode: 'replacement-bot', destinationBotId: 'bot_new-2' },
  }, 'invalid-bot-binding');
  expectFailure({
    ...base,
    botBinding: { mode: 'replacement-bot', destinationBotId: 'bot_old-1', destinationBotName: 'monday' },
  }, 'bot-id-mismatch');
  expectFailure({
    ...base,
    botBinding: { mode: 'replacement-bot', destinationBotId: 'bot_new-2', destinationBotName: '../escape' },
  }, 'invalid-bot-binding');
  expectFailure({
    ...requestFor(await sourceForFiles(['bots/notes.md'], { botId: 'bot_old-1' }), destinationRoot),
    botBinding: { mode: 'replacement-bot', destinationBotId: 'bot_new-2', destinationBotName: 'monday' },
  }, 'invalid-bot-binding');
  expectFailure({
    ...requestFor(await sourceForFiles(['bots/notes.md']), destinationRoot),
    botBinding: { mode: 'same-bot', destinationBotId: 'bot_old-1' },
  }, 'invalid-bot-binding');
});

test('restore shows partial omissions separately and never turns absent/omitted paths into deletes', async () => {
  const destinationRoot = path.join(await tmpDir(), 'dest');
  const partial = await sourceForFiles(['bots/notes.md'], {
    missingOptional: ['bots/absent.md'],
    omissions: [{ path: 'bots/secret.md', folder: null, reason: 'unapproved-secret', lines: [2] }],
    consistency: 'partial',
  });
  const plan = planRequest(requestFor(partial, destinationRoot, {
    destinationInventory: [
      { path: 'restored/absent.md', kind: 'file', sha256: 'f'.repeat(64) },
      { path: 'restored/secret.md', kind: 'file', sha256: 'e'.repeat(64) },
    ],
    mappings: [{ from: 'bots', to: 'restored' }],
  }));
  assert.equal(plan.preview.sourcePartial, true);
  assert.equal(plan.preview.sourceConsistency, 'partial');
  assert.deepEqual(plan.preview.sourceOmissions, [{
    path: 'bots/secret.md', folder: null, reason: 'unapproved-secret', lines: [2],
  }]);
  assert.deepEqual(plan.absentMarkers, [{ path: 'restored/absent.md', origin: 'manifest' }]);
  assert.equal(plan.absentMarkers.some((marker) => marker.path === 'restored/secret.md'), false);
  assert.deepEqual(plan.operations.map((entry) => entry.destinationRelativePath), ['restored/notes.md']);
  assert.equal(plan.operations.some((entry) => entry.destinationRelativePath === 'restored/absent.md'), false);
  assert.equal(plan.operations.some((entry) => entry.destinationRelativePath === 'restored/secret.md'), false);
});

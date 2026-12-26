// Focused regression tests for the OABC path guard's fail-closed Windows
// reparse-point inspection (M-2).
//
// Injected hooks here are synthetic test stubs: they model a native Windows
// reparse/attribute inspector or an explicit legacy test hook. Real Windows
// fail-closed behavior is the strict mode (`requireNativeInspection: true`)
// combined with a working native inspector; without an inspector, strict mode
// refuses paths on Windows rather than treating the missing check as clean.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PathGuardError,
  checkContainedPath,
  checkRootSeparation,
  resolveLocalRoot,
  runGuardedIo,
  type PathGuardEntryInspection,
  type PathGuardInspectEntry,
} from './oabc-path-guard';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

const IS_WINDOWS = process.platform === 'win32';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await cleanupSuiteTempDir(dir);
  }
});

async function tmpDir(): Promise<string> {
  const dir = await createSuiteTempDir('orca-pg-');
  dirs.push(dir);
  return dir;
}

function pathKey(value: string): string {
  return IS_WINDOWS ? value.toLowerCase() : value;
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function escaped(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withPatchedRealpathSync(
  replacement: (target: string, original: typeof fs.realpathSync) => string,
  run: () => void,
): void {
  const holder = fs as unknown as { realpathSync: typeof fs.realpathSync };
  const original = holder.realpathSync;
  const fake = ((target: string) => replacement(target, original)) as unknown as typeof fs.realpathSync;
  (fake as unknown as { native: typeof fs.realpathSync.native }).native = original.native;
  holder.realpathSync = fake;
  try {
    run();
  } finally {
    holder.realpathSync = original;
  }
}

function withPatchedNativeRealpath(
  replacement: (target: string, original: typeof fs.realpathSync.native) => string,
  run: () => void,
): void {
  const holder = fs.realpathSync as unknown as { native: typeof fs.realpathSync.native };
  const original = holder.native;
  holder.native = ((target: string) => replacement(target, original)) as unknown as typeof fs.realpathSync.native;
  try {
    run();
  } finally {
    holder.native = original;
  }
}

test('explicit native non-reparse verdict allows a clean contained path and roots', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'clean.json');
  await writeFile(file, '{}', 'utf8');
  const seen: string[] = [];
  const cleanHook: PathGuardInspectEntry = (absolutePath): PathGuardEntryInspection => {
    seen.push(absolutePath);
    return { reparsePoint: false, verified: true };
  };

  const contained = checkContainedPath(file, {
    approvedRoots: [root],
    requireNativeInspection: true,
    inspectEntry: cleanHook,
  });
  assert.equal(contained.ok, true);
  if (contained.ok) assert.equal(contained.relativePath, 'clean.json');
  assert.ok(seen.some((entry) => samePath(entry, file)), 'target was inspected');
  assert.ok(seen.some((entry) => samePath(entry, root)), 'approved root was inspected');

  const rootResult = resolveLocalRoot(root, {
    mustExist: true,
    rejectLinkInAncestors: true,
    requireNativeInspection: true,
    inspectEntry: () => ({ reparsePoint: false }),
  });
  assert.equal(rootResult.ok, true);

  assert.deepEqual(
    checkRootSeparation(root, [], {
      requireNativeInspection: true,
      inspectEntry: () => ({ reparsePoint: false }),
    }),
    { ok: true, reason: null },
  );
});

test('native reparse verdict rejects an entry that lstat does not report as a symlink', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'cloud.json');
  await writeFile(file, '{}', 'utf8');
  const taggedDirectory = path.join(root, 'tagged-dir');
  await mkdir(taggedDirectory);

  // A non-symlink file/directory represents a cloud/dedup/mount-style reparse
  // point that Node's lstat does not surface as a link.
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(taggedDirectory).isSymbolicLink(), false);

  const fileResult = checkContainedPath(file, {
    approvedRoots: [root],
    inspectEntry: (absolutePath) => ({
      reparsePoint: samePath(absolutePath, file),
    }),
  });
  assert.equal(fileResult.ok, false);
  if (!fileResult.ok) assert.equal(fileResult.reason, 'reparse-point');

  const directoryResult = checkContainedPath(taggedDirectory, {
    approvedRoots: [root],
    inspectEntry: (absolutePath) => ({
      reparsePoint: samePath(absolutePath, taggedDirectory),
    }),
  });
  assert.equal(directoryResult.ok, false);
  if (!directoryResult.ok) assert.equal(directoryResult.reason, 'reparse-point');

  const rootResult = resolveLocalRoot(root, {
    mustExist: true,
    rejectLinkInAncestors: true,
    inspectEntry: (absolutePath) => ({
      reparsePoint: samePath(absolutePath, root),
    }),
  });
  assert.equal(rootResult.ok, false);
  if (!rootResult.ok) assert.equal(rootResult.reason, 'reparse-point');
});

test('throwing native reparse inspection fails closed without invoking guarded I/O', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'throw.json');
  await writeFile(file, '{}', 'utf8');
  const throwingHook: PathGuardInspectEntry = (absolutePath) => {
    if (samePath(absolutePath, file)) throw new Error(`native failure at ${absolutePath}`);
    return { reparsePoint: false };
  };

  const result = checkContainedPath(file, {
    approvedRoots: [root],
    inspectEntry: throwingHook,
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'reparse-point');
    assert.doesNotMatch(result.message, /throw\.json/);
    assert.doesNotMatch(result.message, new RegExp(escaped(root), 'i'));
  }

  let called = 0;
  await assert.rejects(
    runGuardedIo(file, { approvedRoots: [root], inspectEntry: throwingHook }, async () => {
      called += 1;
    }),
    (error: unknown) => error instanceof PathGuardError && error.reason === 'reparse-point',
  );
  assert.equal(called, 0);

  const rootResult = resolveLocalRoot(root, {
    mustExist: true,
    rejectLinkInAncestors: true,
    inspectEntry: () => {
      throw new Error('native root inspection failed');
    },
  });
  assert.equal(rootResult.ok, false);
  if (!rootResult.ok) assert.equal(rootResult.reason, 'reparse-point');

  assert.deepEqual(
    checkRootSeparation(root, [], {
      inspectEntry: () => {
        throw new Error('native separation inspection failed');
      },
    }),
    { ok: false, reason: 'unsafe-root' },
  );
});

test('malformed native reparse inspection fails closed', async () => {
  const root = await tmpDir();
  const file = path.join(root, 'malformed.json');
  await writeFile(file, '{}', 'utf8');
  const clean: PathGuardEntryInspection = { reparsePoint: false };
  const malformed: Array<{ label: string; value: unknown }> = [
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'empty object', value: {} },
    { label: 'verified only', value: { verified: true } },
    { label: 'string verdict', value: { reparsePoint: 'no' } },
    { label: 'numeric verdict', value: { reparsePoint: 0 } },
    { label: 'unverified false verdict', value: { reparsePoint: false, verified: false } },
    { label: 'non-boolean verified', value: { reparsePoint: false, verified: 'yes' } },
    { label: 'array', value: [{ reparsePoint: false }] },
  ];

  for (const entry of malformed) {
    const result = checkContainedPath(file, {
      approvedRoots: [root],
      inspectEntry: ((absolutePath: string) => (
        samePath(absolutePath, file) ? entry.value : clean
      )) as unknown as PathGuardInspectEntry,
    });
    assert.equal(result.ok, false, entry.label);
    if (!result.ok) {
      assert.equal(result.reason, 'reparse-point', entry.label);
      assert.doesNotMatch(result.message, /malformed\.json/, entry.label);
    }
  }

  const rootResult = resolveLocalRoot(root, {
    mustExist: true,
    inspectEntry: (() => undefined) as unknown as PathGuardInspectEntry,
  });
  assert.equal(rootResult.ok, false);
  if (!rootResult.ok) assert.equal(rootResult.reason, 'reparse-point');

  const notCallable = checkContainedPath(file, {
    approvedRoots: [root],
    inspectEntry: 'not-a-function' as unknown as PathGuardInspectEntry,
  });
  assert.equal(notCallable.ok, false);
  if (!notCallable.ok) assert.equal(notCallable.reason, 'unsafe-approved-root');
});

test('missing native inspector fails closed in strict Windows mode', { skip: !IS_WINDOWS }, async () => {
  const root = await tmpDir();
  const file = path.join(root, 'strict.json');
  await writeFile(file, '{}', 'utf8');

  const rootResult = resolveLocalRoot(root, {
    mustExist: true,
    rejectLinkInAncestors: true,
    requireNativeInspection: true,
  });
  assert.equal(rootResult.ok, false);
  if (!rootResult.ok) assert.equal(rootResult.reason, 'reparse-point');

  const contained = checkContainedPath(file, {
    approvedRoots: [root],
    requireNativeInspection: true,
  });
  assert.equal(contained.ok, false);
  if (!contained.ok) {
    assert.equal(contained.reason, 'unsafe-approved-root');
    assert.doesNotMatch(contained.message, new RegExp(escaped(root), 'i'));
  }

  const missingLeaf = checkContainedPath(path.join(root, 'new.json'), {
    approvedRoots: [root],
    allowMissingLeaf: true,
    requireNativeInspection: true,
  });
  assert.equal(missingLeaf.ok, false);

  assert.deepEqual(checkRootSeparation(root, [], { requireNativeInspection: true }), {
    ok: false,
    reason: 'unsafe-root',
  });
});

test('fresh existing root with explicit clean native hook passes strict Windows mode', { skip: !IS_WINDOWS }, async () => {
  const root = await tmpDir();
  await writeFile(path.join(root, 'strict-clean.json'), '{}', 'utf8');
  const result = checkContainedPath(path.join(root, 'strict-clean.json'), {
    approvedRoots: [root],
    requireNativeInspection: true,
    inspectEntry: () => ({ reparsePoint: false }),
  });
  assert.equal(result.ok, true);
});

test('strict mode is inert on non-Windows where lstat exposes links', { skip: IS_WINDOWS }, async () => {
  const root = await tmpDir();
  const file = path.join(root, 'posix.json');
  await writeFile(file, '{}', 'utf8');
  const result = checkContainedPath(file, {
    approvedRoots: [root],
    requireNativeInspection: true,
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.relativePath, 'posix.json');
});

test('strict Windows mode refuses a missing root without a native inspector', { skip: !IS_WINDOWS }, async () => {
  const root = await tmpDir();
  const volumeRoot = path.parse(root).root;
  let missingUnderVolume = '';
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = path.join(volumeRoot, `orca-m2-missing-${process.pid}-${Date.now()}-${attempt}`);
    if (!fs.existsSync(candidate)) {
      missingUnderVolume = candidate;
      break;
    }
  }
  assert.ok(missingUnderVolume, 'found an unused path directly under the volume root');

  const directChild = resolveLocalRoot(missingUnderVolume, { requireNativeInspection: true });
  assert.equal(directChild.ok, false);
  if (!directChild.ok) assert.equal(directChild.reason, 'reparse-point');

  const notCallable = resolveLocalRoot(missingUnderVolume, {
    requireNativeInspection: true,
    inspectEntry: 'not-a-function' as unknown as PathGuardInspectEntry,
  });
  assert.equal(notCallable.ok, false);
  if (!notCallable.ok) assert.equal(notCallable.reason, 'reparse-point');

  const nestedMissing = resolveLocalRoot(path.join(root, 'not-created', 'deep'), {
    requireNativeInspection: true,
  });
  assert.equal(nestedMissing.ok, false);
  if (!nestedMissing.ok) assert.equal(nestedMissing.reason, 'reparse-point');

  // With an explicit clean native verdict a missing root remains allowed.
  const allowedMissing = resolveLocalRoot(path.join(root, 'not-created'), {
    requireNativeInspection: true,
    inspectEntry: () => ({ reparsePoint: false }),
  });
  assert.equal(allowedMissing.ok, true);
  if (allowedMissing.ok) assert.equal(allowedMissing.exists, false);
});

test('strict Windows root validation inspects existing ancestors without rejectLinkInAncestors', { skip: !IS_WINDOWS }, async () => {
  const root = await tmpDir();
  const ancestor = path.dirname(root);
  const existingResult = resolveLocalRoot(root, {
    mustExist: true,
    requireNativeInspection: true,
    inspectEntry: (absolutePath) => ({
      reparsePoint: samePath(absolutePath, ancestor),
    }),
  });
  assert.equal(existingResult.ok, false);
  if (!existingResult.ok) assert.equal(existingResult.reason, 'reparse-point');

  const nestedMissing = path.join(root, 'not-created', 'deep');
  const missingResult = resolveLocalRoot(nestedMissing, {
    requireNativeInspection: true,
    inspectEntry: (absolutePath) => ({
      reparsePoint: samePath(absolutePath, root),
    }),
  });
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) assert.equal(missingResult.reason, 'reparse-point');
});

test('root resolution rejects canonical mismatch and realpath failure', async () => {
  const root = await tmpDir();
  const unexpected = `${root}-unexpected`;
  withPatchedRealpathSync(
    (target, original) => (samePath(target, root) ? unexpected : String(original(target))),
    () => {
      const mismatch = resolveLocalRoot(root, { mustExist: true });
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) assert.equal(mismatch.reason, 'invalid-input');
    },
  );
  withPatchedRealpathSync(
    (target, original) => {
      if (samePath(target, root)) throw new Error('simulated root realpath failure');
      return String(original(target));
    },
    () => {
      const failureResult = resolveLocalRoot(root, { mustExist: true });
      assert.equal(failureResult.ok, false);
      if (!failureResult.ok) assert.equal(failureResult.reason, 'invalid-input');
    },
  );
});

test('root ancestor walk rejects canonical mismatch and realpath failure', async () => {
  const root = await tmpDir();
  const ancestor = path.dirname(root);
  withPatchedNativeRealpath(
    (target, original) => (
      samePath(target, ancestor) ? `${ancestor}-other` : String(original(target))
    ),
    () => {
      const mismatch = resolveLocalRoot(root, { mustExist: true, rejectLinkInAncestors: true });
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) {
        assert.equal(mismatch.reason, 'invalid-input');
        assert.match(mismatch.message, /root ancestor/i);
      }
    },
  );
  withPatchedNativeRealpath(
    (target, original) => {
      if (samePath(target, ancestor)) throw new Error('simulated ancestor realpath failure');
      return String(original(target));
    },
    () => {
      const failureResult = resolveLocalRoot(root, { mustExist: true, rejectLinkInAncestors: true });
      assert.equal(failureResult.ok, false);
      if (!failureResult.ok) {
        assert.equal(failureResult.reason, 'invalid-input');
        assert.match(failureResult.message, /root ancestor/i);
      }
    },
  );
});

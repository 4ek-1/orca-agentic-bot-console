import { afterEach, test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, link, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ARCHIVE_FINISH_IN_ORCA_ACTION,
  ArchiveJournalStoreError,
  archiveFailureCause,
  archiveFailureCauses,
  archiveLocalDate,
  buildArchivePreview,
  commitArchiveMove,
  createFileArchiveJournalStore,
  createNodeArchiveFileSystem,
  scanArchiveIndex,
  type ArchiveCommitResult,
  type ArchiveBlocked,
  type ArchiveFileSystem,
  type ArchiveIndexEntry,
  type ArchiveItemState,
  type ArchiveJournalPhase,
  type ArchiveJournalRecord,
  type ArchiveJournalStore,
  type ArchivePreview,
  type ArchivePreviewRequest,
  type ArchivePreviewResult,
  type ArchiveScanResult,
  type VerifiedArchiveItem,
} from './oabc-archive-index';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(prefix = 'orca-archive-'): Promise<string> {
  const root = await createSuiteTempDir(prefix);
  tempRoots.push(root);
  return root;
}

const BASE_ITEM: VerifiedArchiveItem = {
  itemId: 'item-190',
  itemNumber: 190,
  slug: 'oabc-redesign',
  title: 'OABC Redesign',
  projectId: 'project-1',
  botId: 'bot-tuesday',
  version: 'v1',
  closedAt: '2026-12-06T10:00:00.000Z',
};

function item(overrides: Partial<VerifiedArchiveItem> = {}): VerifiedArchiveItem {
  return { ...BASE_ITEM, ...overrides };
}

function closedState(value: VerifiedArchiveItem, overrides: Partial<ArchiveItemState> = {}): ArchiveItemState {
  return { status: 'closed', version: value.version, closeReceipt: 'confirmed', ...overrides };
}

function folderName(value: VerifiedArchiveItem): string {
  return `item-${value.itemNumber}-${value.slug}`;
}

function briefText(value: VerifiedArchiveItem, overrides: Partial<VerifiedArchiveItem> = {}): string {
  const merged = { ...value, ...overrides };
  return [
    '---',
    `itemId: ${merged.itemId}`,
    `projectId: ${merged.projectId}`,
    `botId: ${merged.botId}`,
    `itemNumber: ${merged.itemNumber}`,
    `slug: ${merged.slug}`,
    `title: ${merged.title}`,
    `closedAt: ${merged.closedAt}`,
    '---',
    '',
    `# ${merged.title}`,
    '',
    'Fixture report brief.',
    '',
  ].join('\n');
}

interface FolderOptions {
  readonly brief?: string;
  readonly finalReport?: string | 'missing';
  readonly attachments?: Readonly<Record<string, string>>;
}

async function writeFolder(
  root: string,
  container: string,
  value: VerifiedArchiveItem,
  options: FolderOptions = {},
): Promise<string> {
  const folder = path.join(root, container, folderName(value));
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'BRIEF.md'), options.brief ?? briefText(value), 'utf8');
  if (options.finalReport !== 'missing') {
    await writeFile(
      path.join(folder, 'FINAL_REPORT.md'),
      options.finalReport ?? '# Final report\n\nAll checks passed.\n',
      'utf8',
    );
  }
  for (const [relativePath, content] of Object.entries(options.attachments ?? {})) {
    const target = path.join(folder, relativePath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
  }
  return folder;
}

async function writeActive(
  root: string,
  value: VerifiedArchiveItem,
  options: FolderOptions = {},
): Promise<string> {
  return writeFolder(root, 'active', value, options);
}

async function writeArchived(
  root: string,
  value: VerifiedArchiveItem,
  offsetMinutes = 0,
  options: FolderOptions & { readonly month?: string } = {},
): Promise<string> {
  const localDate = archiveLocalDate(value.closedAt, offsetMinutes);
  const month = options.month ?? localDate.slice(0, 7);
  return writeFolder(root, path.join('archive', month), value, options);
}

function expectScanFailure(result: ArchiveScanResult): Extract<ArchiveScanResult, { ok: false }> {
  assert.equal(result.ok, false);
  if (result.ok) throw new Error('expected scan failure');
  return result;
}

function expectPreview(result: ArchivePreviewResult): ArchivePreview {
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('expected preview');
  return result;
}

function expectPreviewBlocked(result: ArchivePreviewResult): Extract<ArchivePreviewResult, { ok: false }> {
  assert.equal(result.ok, false);
  if (result.ok) throw new Error('expected blocked preview');
  return result;
}

async function exists(absolutePath: string): Promise<boolean> {
  try {
    await stat(absolutePath);
    return true;
  } catch {
    return false;
  }
}

class MemoryJournal implements ArchiveJournalStore {
  readonly records = new Map<string, ArchiveJournalRecord>();

  async load(key: string): Promise<ArchiveJournalRecord | null> {
    return this.records.get(key) ?? null;
  }

  async save(record: ArchiveJournalRecord): Promise<void> {
    this.records.set(record.idempotencyKey, record);
  }
}

function previewRequest(
  root: string,
  value: VerifiedArchiveItem,
  state = closedState(value),
  extra: Partial<ArchivePreviewRequest> = {},
): ArchivePreviewRequest {
  return {
    approvedJobsRoot: root,
    item: value,
    observedItemState: state,
    timeZoneOffsetMinutes: 0,
    ...extra,
  };
}

interface CommitFixtureOptions {
  readonly fileSystem?: ArchiveFileSystem;
  readonly journal?: MemoryJournal;
  readonly stateReader?: { read: (itemId: string) => Promise<ArchiveItemState> };
  readonly ownerConfirm?: (binding: {
    previewDigest: string;
    itemVersion: string;
    idempotencyKey: string;
  }) => Promise<boolean>;
  readonly digest?: string;
  readonly version?: string;
  readonly key?: string;
}

async function commitFromPreview(
  request: ArchivePreviewRequest,
  preview: ArchivePreview,
  options: CommitFixtureOptions = {},
): Promise<{ result: ArchiveCommitResult; journal: MemoryJournal; confirmations: unknown[] }> {
  const journal = options.journal ?? new MemoryJournal();
  const confirmations: unknown[] = [];
  const result = await commitArchiveMove({
    previewRequest: request,
    previewDigest: options.digest ?? preview.previewDigest,
    itemVersion: options.version ?? preview.itemVersion,
    idempotencyKey: options.key ?? preview.idempotencyKey,
    ownerConfirmation: {
      async confirm(binding) {
        confirmations.push(binding);
        return options.ownerConfirm === undefined ? true : options.ownerConfirm(binding);
      },
    },
    itemStateReader: options.stateReader ?? {
      read: async () => closedState(preview.item),
    },
    journal,
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
  });
  return { result, journal, confirmations };
}

function wrapper(
  base: ArchiveFileSystem,
  overrides: Partial<ArchiveFileSystem>,
): ArchiveFileSystem {
  return { ...base, ...overrides };
}

// ---------------------------------------------------------------------------
// Scan and formatting
// ---------------------------------------------------------------------------

test('scan renders deterministic rows and INDEX content from verified metadata', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM);

  const result = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entries.length, 1);
  const entry = result.entries[0];
  assert.equal(entry.localDate, '2026-12-06');
  assert.equal(entry.month, '2026-12');
  assert.equal(entry.row, '2026-12-06 · OABC Redesign · #190 · item-190-oabc-redesign/');
  assert.deepEqual(result.quarantine, []);
  assert.equal(result.months.length, 1);
  assert.equal(result.months[0].content, `${entry.row}\n`);
  assert.equal(result.months[0].rows[0], entry.row);
});

test('INDEX rows are stably ordered by date desc, number desc, slug asc', async () => {
  const root = await tempRoot();
  const alpha = item({
    itemId: 'item-alpha',
    itemNumber: 12,
    slug: 'alpha',
    title: 'Alpha',
    closedAt: '2026-12-01T10:00:00.000Z',
  });
  const beta = item({
    itemId: 'item-beta',
    itemNumber: 13,
    slug: 'beta',
    title: 'Beta',
    closedAt: '2026-12-02T10:00:00.000Z',
  });
  const gamma = item({
    itemId: 'item-gamma',
    itemNumber: 11,
    slug: 'gamma',
    title: 'Gamma',
    closedAt: '2026-12-02T11:00:00.000Z',
  });
  await writeArchived(root, alpha);
  await writeArchived(root, beta);
  await writeArchived(root, gamma);

  const result = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [alpha, beta, gamma],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.entries.map((entry: ArchiveIndexEntry) => entry.row),
    [
      '2026-12-02 · Beta · #13 · item-13-beta/',
      '2026-12-02 · Gamma · #11 · item-11-gamma/',
      '2026-12-01 · Alpha · #12 · item-12-alpha/',
    ],
  );
});

test('local close date and month use the caller local offset', async () => {
  assert.equal(archiveLocalDate('2026-12-31T23:30:00.000Z', 60), '2027-01-01');
  assert.equal(archiveLocalDate('2027-01-01T00:30:00.000Z', -120), '2026-12-31');
  const root = await tempRoot();
  const itemValue = item({
    itemId: 'item-year',
    itemNumber: 7,
    slug: 'year-boundary',
    title: 'Year Boundary',
    closedAt: '2026-12-31T23:30:00.000Z',
  });
  await writeArchived(root, itemValue, 60);
  const result = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [itemValue],
    timeZoneOffsetMinutes: 60,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entries[0].localDate, '2027-01-01');
  assert.equal(result.entries[0].month, '2027-01');
});

test('safe roots pass and unsafe roots fail closed', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM);

  const relative = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: 'relative/jobs',
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(relative.code, 'INVALID_ROOT');

  const unc = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: '\\\\server\\share\\jobs',
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(unc.code, 'INVALID_ROOT');

  const device = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: '\\\\?\\C:\\jobs',
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(device.code, 'INVALID_ROOT');

  const volumeRoot = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: path.parse(root).root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(volumeRoot.code, 'INVALID_ROOT');

  const traversal = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: `${root}${path.sep}a${path.sep}..${path.sep}jobs`,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(traversal.code, 'TRAVERSAL');

  const missing = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: path.join(root, 'missing-root'),
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(missing.code, 'ROOT_MISSING');

  const fileRoot = path.join(root, 'not-a-directory');
  await writeFile(fileRoot, 'x', 'utf8');
  const notDirectory = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: fileRoot,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(notDirectory.code, 'UNSAFE_ROOT');

  const base = createNodeArchiveFileSystem();
  const linkedRoot = wrapper(base, {
    async lstat(absolutePath) {
      if (absolutePath === root) return { kind: 'symlink', size: 0, mtimeMs: 0 };
      return base.lstat(absolutePath);
    },
  });
  const linked = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: linkedRoot,
  }));
  assert.equal(linked.code, 'UNSAFE_ROOT');
});

test('links, reparse points and out-of-root resolutions are rejected', async () => {
  const root = await tempRoot();
  await mkdir(path.join(root, 'archive'), { recursive: true });
  const base = createNodeArchiveFileSystem();
  const archivePath = path.join(root, 'archive');

  const reparse = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: wrapper(base, {
      async lstat(absolutePath) {
        if (absolutePath === archivePath) {
          return { kind: 'symlink', size: 0, mtimeMs: 0, reparsePoint: true };
        }
        return base.lstat(absolutePath);
      },
    }),
  }));
  assert.equal(reparse.code, 'LINK_OR_REPARSE');

  const outside = await tempRoot('orca-archive-outside-');
  const outOfRoot = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: wrapper(base, {
      async realpath(absolutePath) {
        if (absolutePath === archivePath) return path.join(outside, 'archive');
        return base.realpath(absolutePath);
      },
    }),
  }));
  assert.equal(outOfRoot.code, 'OUT_OF_ROOT');

  const traversalEntry = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: wrapper(base, {
      async readdir(absolutePath) {
        if (absolutePath === archivePath) return ['..'];
        return base.readdir(absolutePath);
      },
    }),
  }));
  assert.equal(traversalEntry.code, 'TRAVERSAL');
});

test('malformed front matter and duplicate IDs fail closed', async () => {
  const root = await tempRoot();
  const folder = path.join(root, 'archive', '2026-12', folderName(BASE_ITEM));
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'BRIEF.md'), '---\nitemId: item-190\n', 'utf8');
  await writeFile(path.join(folder, 'FINAL_REPORT.md'), '# report\n', 'utf8');
  const malformed = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(malformed.code, 'MALFORMED_FRONT_MATTER');

  const duplicateId = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM, { ...BASE_ITEM }],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(duplicateId.code, 'DUPLICATE_ITEM_ID');

  const duplicateNumber = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM, item({ itemId: 'item-191', slug: 'other' })],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(duplicateNumber.code, 'DUPLICATE_ITEM_NUMBER');
});

test('HTML/script injection in titles is rejected', async () => {
  const root = await tempRoot();
  const unsafe = item({ title: '<script>alert(1)</script>', itemId: 'item-script', itemNumber: 5, slug: 'script' });
  await writeArchived(root, unsafe);
  const result = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [unsafe],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(result.code, 'HTML_INJECTION');

  const link = expectPreviewBlocked(await buildArchivePreview({
    approvedJobsRoot: root,
    item: item({ title: '[click](javascript:alert(1))', itemId: 'item-link', itemNumber: 6, slug: 'link' }),
    observedItemState: closedState(item()),
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(link.code, 'HTML_INJECTION');
});

test('unknown folders and unknown items stay in quarantine without guessing', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM);
  const loose = path.join(root, 'archive', '2026-12', '_loose');
  await mkdir(loose, { recursive: true });
  await writeFile(path.join(loose, 'note.md'), 'unfiled note', 'utf8');
  const unknown = item({ itemId: 'item-999', itemNumber: 999, slug: 'mystery', title: 'Mystery' });
  await writeArchived(root, unknown);

  const result = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entries.length, 1);
  assert.deepEqual(
    result.quarantine.map((entry) => entry.reason).sort(),
    ['unknown-item', 'unrecognized-folder'],
  );
});

test('front matter and month mismatches are quarantined, never indexed', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM, 0, {
    brief: briefText(BASE_ITEM, { projectId: 'project-other' }),
  });
  const mismatched = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(mismatched.ok, true);
  if (!mismatched.ok) return;
  assert.equal(mismatched.entries.length, 0);
  assert.equal(mismatched.quarantine[0].reason, 'metadata-mismatch');

  const root2 = await tempRoot();
  await writeArchived(root2, BASE_ITEM, 0, { month: '2026-11' });
  const monthMismatch = await scanArchiveIndex({
    approvedJobsRoot: root2,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(monthMismatch.ok, true);
  if (!monthMismatch.ok) return;
  assert.equal(monthMismatch.entries.length, 0);
  assert.equal(monthMismatch.quarantine[0].reason, 'month-mismatch');
});

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

test('preview reports source, destination, report validation, inventory and index diff', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM, {
    attachments: {
      'attachments/decision.md': 'decision text',
      'REPORT.md': '# report\n',
    },
  });
  const request = previewRequest(root, BASE_ITEM);
  const first = expectPreview(await buildArchivePreview(request));
  const second = expectPreview(await buildArchivePreview(request));

  assert.equal(first.status, 'ready');
  assert.equal(first.sourcePath, path.join(root, 'active', folderName(BASE_ITEM)));
  assert.equal(first.destinationPath, path.join(root, 'archive', '2026-12', folderName(BASE_ITEM)));
  assert.equal(first.row, '2026-12-06 · OABC Redesign · #190 · item-190-oabc-redesign/');
  assert.equal(first.finalReport.present, true);
  assert.equal(first.finalReport.valid, true);
  assert.ok(first.inventory.some((entry) => entry.relativePath === 'attachments/decision.md'));
  assert.ok(first.inventory.some((entry) => entry.relativePath === 'REPORT.md'));
  assert.deepEqual(first.indexDiff.addedRows, [first.row]);
  assert.equal(first.indexDiff.exists, false);
  assert.equal(first.indexDiff.after, `${first.row}\n`);
  assert.equal(first.indexNeedsUpdate, true);
  assert.deepEqual(first.collisions.codes, []);
  assert.match(first.previewDigest, /^[a-f0-9]{64}$/);
  assert.match(first.idempotencyKey, /^[a-f0-9]{64}$/);
  assert.equal(first.previewDigest, second.previewDigest);
  assert.equal(first.idempotencyKey, second.idempotencyKey);
});

test('preview blocks missing or invalid FINAL_REPORT and item state mismatches', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM, { finalReport: 'missing' });
  const missing = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(missing.code, 'FINAL_REPORT_MISSING');

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM, { finalReport: '   \n' });
  const invalid = expectPreviewBlocked(await buildArchivePreview(previewRequest(root2, BASE_ITEM)));
  assert.equal(invalid.code, 'FINAL_REPORT_INVALID');

  const root3 = await tempRoot();
  await writeActive(root3, BASE_ITEM);
  const version = expectPreviewBlocked(await buildArchivePreview(
    previewRequest(root3, BASE_ITEM, closedState(BASE_ITEM, { version: 'v2' })),
  ));
  assert.equal(version.code, 'ITEM_VERSION_MISMATCH');

  const open = expectPreviewBlocked(await buildArchivePreview(
    previewRequest(root3, BASE_ITEM, closedState(BASE_ITEM, { status: 'open' })),
  ));
  assert.equal(open.code, 'ITEM_NOT_CLOSED');
  assert.equal(open.requiredAction, ARCHIVE_FINISH_IN_ORCA_ACTION);

  const ambiguous = expectPreviewBlocked(await buildArchivePreview(
    previewRequest(root3, BASE_ITEM, closedState(BASE_ITEM, { closeReceipt: 'ambiguous' })),
  ));
  assert.equal(ambiguous.code, 'AMBIGUOUS_UPSTREAM_RECEIPT');
  assert.match(ambiguous.requiredAction ?? '', /Archive Existing Closed Item/);
});

test('preview rejects a BRIEF that disagrees with verified metadata and unsafe entries', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM, {
    brief: briefText(BASE_ITEM, { botId: 'bot-wrong' }),
  });
  const mismatch = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(mismatch.code, 'MALFORMED_FRONT_MATTER');

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM, { attachments: { 'REPORT.md': '# report\n' } });
  const base = createNodeArchiveFileSystem();
  const finalReportPath = path.join(root2, 'active', folderName(BASE_ITEM), 'FINAL_REPORT.md');
  const linked = expectPreviewBlocked(await buildArchivePreview(previewRequest(root2, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(base, {
      async lstat(absolutePath) {
        if (absolutePath === finalReportPath) {
          return { kind: 'symlink', size: 0, mtimeMs: 0, reparsePoint: true };
        }
        return base.lstat(absolutePath);
      },
    }),
  })));
  assert.equal(linked.code, 'LINK_OR_REPARSE');
});

test('preview reports an existing destination collision', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  await writeArchived(root, BASE_ITEM);
  const result = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(result.code, 'DESTINATION_EXISTS');
  assert.deepEqual(result.collisions?.codes, ['DESTINATION_EXISTS']);
  assert.equal(result.collisions?.destinationExists, true);
});

test('preview recognizes an already archived item idempotently', async () => {
  const root = await tempRoot();
  const archived = await writeArchived(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(preview.status, 'already-archived');
  assert.equal(preview.destinationPath, archived);
  assert.equal(preview.indexDiff.exists, false);
  assert.equal(preview.indexNeedsUpdate, true);
});

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

test('commit moves bytes, rebuilds INDEX and records a complete journal', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM, {
    attachments: { 'REPORT.md': '# report body\n', 'attachments/data.txt': 'payload' },
  });
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const sourceReport = await readFile(path.join(preview.sourcePath, 'REPORT.md'));
  const sourceAttachment = await readFile(path.join(preview.sourcePath, 'attachments', 'data.txt'));

  const fixture = await commitFromPreview(request, preview);
  const result = fixture.result;
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 'archived');
  assert.equal(result.moved, true);
  assert.equal(result.indexUpdated, true);
  assert.equal(await exists(preview.sourcePath), false);
  assert.equal(await exists(preview.destinationPath), true);
  assert.deepEqual(await readFile(path.join(preview.destinationPath, 'REPORT.md')), sourceReport);
  assert.deepEqual(
    await readFile(path.join(preview.destinationPath, 'attachments', 'data.txt')),
    sourceAttachment,
  );
  const index = await readFile(preview.monthIndexPath, 'utf8');
  assert.equal(index, `${preview.row}\n`);
  const journal = fixture.journal.records.get(preview.idempotencyKey);
  assert.equal(journal?.phase, 'complete');
  assert.equal(fixture.confirmations.length, 1);
});

test('a repeated commit is idempotent and does not duplicate INDEX rows', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const journal = new MemoryJournal();
  const first = await commitFromPreview(request, preview, { journal });
  assert.equal(first.result.ok, true);

  const secondPreview = expectPreview(await buildArchivePreview(request));
  assert.equal(secondPreview.status, 'already-archived');
  // The digest binds INDEX/quarantine/collision state, so a post-commit preview differs.
  assert.notEqual(secondPreview.previewDigest, preview.previewDigest);
  assert.equal(secondPreview.idempotencyKey, preview.idempotencyKey);
  const second = await commitFromPreview(request, secondPreview, { journal });
  assert.equal(second.result.ok, true);
  if (!second.result.ok) return;
  assert.equal(second.result.status, 'already-archived');
  assert.equal(second.result.moved, true);
  assert.equal(second.result.indexUpdated, true);
  assert.equal(await readFile(secondPreview.monthIndexPath, 'utf8'), `${preview.row}\n`);
});

test('confirmation is bound to preview digest, item version and idempotency key', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));

  const wrongDigest = await commitFromPreview(request, preview, { digest: 'a'.repeat(64) });
  assert.equal(wrongDigest.result.ok, false);
  if (!wrongDigest.result.ok) assert.equal(wrongDigest.result.code, 'PREVIEW_STALE');

  const wrongVersion = await commitFromPreview(request, preview, { version: 'v9' });
  assert.equal(wrongVersion.result.ok, false);
  if (!wrongVersion.result.ok) assert.equal(wrongVersion.result.code, 'ITEM_VERSION_MISMATCH');

  const wrongKey = await commitFromPreview(request, preview, { key: 'a'.repeat(64) });
  assert.equal(wrongKey.result.ok, false);
  if (!wrongKey.result.ok) assert.equal(wrongKey.result.code, 'CONFIRMATION_INVALID');

  const rejected = await commitFromPreview(request, preview, { ownerConfirm: async () => false });
  assert.equal(rejected.result.ok, false);
  if (!rejected.result.ok) assert.equal(rejected.result.code, 'CONFIRMATION_REJECTED');
  assert.equal(await exists(preview.sourcePath), true);
});

test('commit rechecks item state immediately before file operations', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const changed = await commitFromPreview(request, preview, {
    stateReader: { read: async () => closedState(BASE_ITEM, { version: 'v2' }) },
  });
  assert.equal(changed.result.ok, false);
  if (!changed.result.ok) assert.equal(changed.result.code, 'ITEM_CHANGED');
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);
});

test('stale source bytes invalidate the preview before commit', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM, { attachments: { 'REPORT.md': 'original' } });
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  await writeFile(path.join(preview.sourcePath, 'REPORT.md'), 'changed', 'utf8');
  const stale = await commitFromPreview(request, preview);
  assert.equal(stale.result.ok, false);
  if (!stale.result.ok) assert.equal(stale.result.code, 'PREVIEW_STALE');
  assert.equal(await exists(preview.sourcePath), true);
});

test('an interrupted move resumes from the journal on retry', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  let failed = false;
  const faulty = wrapper(base, {
    async rename(fromPath, toPath) {
      if (!failed && toPath === preview.destinationPath) {
        failed = true;
        throw new Error('injected move failure');
      }
      return base.rename(fromPath, toPath);
    },
  });
  const journal = new MemoryJournal();
  const firstRequest = { ...request, fileSystem: faulty };
  const firstPreview = expectPreview(await buildArchivePreview(firstRequest));
  const first = await commitFromPreview(firstRequest, firstPreview, { journal, fileSystem: faulty });
  assert.equal(first.result.ok, false);
  if (!first.result.ok) assert.equal(first.result.code, 'WRITE_FAILED');
  const interrupted = journal.records.get(firstPreview.idempotencyKey);
  assert.equal(interrupted?.phase, 'failed');
  assert.equal(await exists(firstPreview.sourcePath), true);
  assert.equal(await exists(firstPreview.destinationPath), false);

  const retryPreview = expectPreview(await buildArchivePreview(request));
  assert.equal(retryPreview.previewDigest, firstPreview.previewDigest);
  const retry = await commitFromPreview(request, retryPreview, { journal });
  assert.equal(retry.result.ok, true);
  if (!retry.result.ok) return;
  assert.equal(retry.result.moved, true);
  assert.equal(await exists(retryPreview.destinationPath), true);
  assert.equal(journal.records.get(retryPreview.idempotencyKey)?.phase, 'complete');
});

test('an interrupted INDEX update resumes after the move by retrying idempotently', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  let failed = false;
  const faulty = wrapper(base, {
    async rename(fromPath, toPath) {
      if (!failed && toPath === preview.monthIndexPath) {
        failed = true;
        throw new Error('injected index failure');
      }
      return base.rename(fromPath, toPath);
    },
  });
  const journal = new MemoryJournal();
  const firstRequest = { ...request, fileSystem: faulty };
  const firstPreview = expectPreview(await buildArchivePreview(firstRequest));
  const first = await commitFromPreview(firstRequest, firstPreview, { journal, fileSystem: faulty });
  assert.equal(first.result.ok, false);
  if (!first.result.ok) assert.equal(first.result.code, 'WRITE_FAILED');
  const interrupted = journal.records.get(firstPreview.idempotencyKey);
  assert.equal(interrupted?.phase, 'failed');
  assert.equal(await exists(firstPreview.sourcePath), false);
  assert.equal(await exists(firstPreview.destinationPath), true);

  const retryPreview = expectPreview(await buildArchivePreview(request));
  assert.notEqual(retryPreview.previewDigest, firstPreview.previewDigest);
  assert.equal(retryPreview.idempotencyKey, firstPreview.idempotencyKey);
  const retry = await commitFromPreview(request, retryPreview, { journal });
  assert.equal(retry.result.ok, true);
  if (!retry.result.ok) return;
  assert.equal(retry.result.moved, true);
  assert.equal(retry.result.indexUpdated, true);
  assert.equal(await readFile(retryPreview.monthIndexPath, 'utf8'), `${retryPreview.row}\n`);
  assert.equal(journal.records.get(retryPreview.idempotencyKey)?.phase, 'complete');
});

test('the durable file journal is written and ignored by the archive scan', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const journalDirectory = path.join(root, 'archive', '.journal');
  const journal = createFileArchiveJournalStore(base, root);
  const result = await commitArchiveMove({
    previewRequest: request,
    previewDigest: preview.previewDigest,
    itemVersion: preview.itemVersion,
    idempotencyKey: preview.idempotencyKey,
    ownerConfirmation: { confirm: async () => true },
    itemStateReader: { read: async () => closedState(BASE_ITEM) },
    journal,
  });
  assert.equal(result.ok, true);
  const record = await journal.load(preview.idempotencyKey);
  assert.equal(record?.phase, 'complete');
  assert.equal(await exists(path.join(journalDirectory, `${preview.idempotencyKey}.json`)), true);

  const scan = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(scan.ok, true);
  if (!scan.ok) return;
  assert.equal(scan.entries.length, 1);
  assert.deepEqual(scan.quarantine, []);
});

test('destination byte corruption is detected as an integrity failure', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM, { attachments: { 'REPORT.md': 'original report' } });
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const corrupting = wrapper(base, {
    async rename(fromPath, toPath) {
      await base.rename(fromPath, toPath);
      if (toPath === preview.destinationPath) {
        await base.writeFile(path.join(toPath, 'REPORT.md'), 'tampered report');
      }
    },
  });
  const result = await commitFromPreview(request, preview, { fileSystem: corrupting });
  assert.equal(result.result.ok, false);
  if (!result.result.ok) {
    assert.equal(result.result.code, 'INTEGRITY_MISMATCH');
    assert.equal(result.result.effects?.moved, true);
    assert.equal(result.result.effects?.indexUpdated, false);
    assert.equal(result.result.effects?.indexExists, false);
    assert.equal(result.result.effects?.sourceExists, false);
    assert.equal(result.result.effects?.destinationExists, true);
    assert.equal(result.result.effects?.journalPhase, 'failed');
    assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
  }
  const record = result.journal.records.get(preview.idempotencyKey);
  assert.equal(record?.phase, 'failed');
  assert.equal(record?.lastError, 'integrity');
  assert.equal(await readFile(path.join(preview.destinationPath, 'REPORT.md'), 'utf8'), 'tampered report');
  assert.equal(await exists(preview.sourcePath), false);
  assert.equal(await exists(preview.monthIndexPath), false);
});

// ---------------------------------------------------------------------------
// Round-1 regressions
// ---------------------------------------------------------------------------

function journalRecordFor(preview: ArchivePreview, phase: ArchiveJournalRecord['phase']): ArchiveJournalRecord {
  return {
    schemaVersion: 1,
    idempotencyKey: preview.idempotencyKey,
    previewDigest: preview.previewDigest,
    itemId: preview.item.itemId,
    itemNumber: preview.item.itemNumber,
    itemVersion: preview.itemVersion,
    sourcePath: preview.sourcePath,
    destinationPath: preview.destinationPath,
    month: preview.month,
    indexPath: preview.monthIndexPath,
    row: preview.row,
    inventory: preview.inventory,
    phase,
    updatedAt: '2026-12-07T00:00:00.000Z',
  };
}

test('BRIEF and INDEX containment is checked against the approved jobs root', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const outside = await tempRoot('orca-archive-outside-');
  const base = createNodeArchiveFileSystem();
  const briefPath = path.join(root, 'active', folderName(BASE_ITEM), 'BRIEF.md');
  const briefEscape = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(base, {
      async realpath(absolutePath) {
        if (absolutePath === briefPath) return path.join(outside, 'BRIEF.md');
        return base.realpath(absolutePath);
      },
    }),
  })));
  assert.equal(briefEscape.code, 'OUT_OF_ROOT');

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  const indexDir = path.join(root2, 'archive', '2026-12');
  await mkdir(indexDir, { recursive: true });
  const indexPath = path.join(indexDir, 'INDEX.md');
  await writeFile(indexPath, 'not empty\n', 'utf8');
  const indexEscape = expectPreviewBlocked(await buildArchivePreview(previewRequest(root2, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(base, {
      async realpath(absolutePath) {
        if (absolutePath === indexPath) return path.join(outside, 'INDEX.md');
        return base.realpath(absolutePath);
      },
    }),
  })));
  assert.equal(indexEscape.code, 'OUT_OF_ROOT');

  const root3 = await tempRoot();
  const source = await writeActive(root3, BASE_ITEM);
  const sourceEscape = expectPreviewBlocked(await buildArchivePreview(previewRequest(root3, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(base, {
      async realpath(absolutePath) {
        if (absolutePath === source) return path.join(outside, folderName(BASE_ITEM));
        return base.realpath(absolutePath);
      },
    }),
  })));
  assert.equal(sourceEscape.code, 'OUT_OF_ROOT');
});

test('every non-confirmed close receipt blocks preview and commit with the Orca action', async () => {
  const receipts: unknown[] = ['missing', 'unknown', 'ambiguous', 'CONFIRMED', 1, null];
  for (const receipt of receipts) {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const state = {
      status: 'closed',
      version: BASE_ITEM.version,
      closeReceipt: receipt,
    } as unknown as ArchiveItemState;
    const blockedPreview = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM, state)));
    assert.equal(blockedPreview.code, 'AMBIGUOUS_UPSTREAM_RECEIPT');
    assert.equal(blockedPreview.requiredAction, ARCHIVE_FINISH_IN_ORCA_ACTION);
    assert.equal(await exists(path.join(root, 'archive', '2026-12', folderName(BASE_ITEM))), false);

    const confirmedRequest = previewRequest(root, BASE_ITEM);
    const confirmedPreview = expectPreview(await buildArchivePreview(confirmedRequest));
    const commit = await commitFromPreview(confirmedRequest, confirmedPreview, {
      stateReader: { read: async () => state },
    });
    assert.equal(commit.result.ok, false);
    if (!commit.result.ok) {
      assert.equal(commit.result.code, 'AMBIGUOUS_UPSTREAM_RECEIPT');
      assert.equal(commit.result.requiredAction, ARCHIVE_FINISH_IN_ORCA_ACTION);
    }
    assert.equal(await exists(confirmedPreview.sourcePath), true);
    assert.equal(await exists(confirmedPreview.destinationPath), false);
    assert.equal(commit.journal.records.size, 0);
  }
});

test('receipt gating commit fixture passes the preview request correctly', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const state = { status: 'closed', version: BASE_ITEM.version, closeReceipt: 'missing' } as ArchiveItemState;
  const commit = await commitFromPreview(request, preview, {
    stateReader: { read: async () => state },
  });
  assert.equal(commit.result.ok, false);
  if (!commit.result.ok) assert.equal(commit.result.code, 'AMBIGUOUS_UPSTREAM_RECEIPT');
});

test('already-archived items in another month or folder are reported, not shadowed by SOURCE_MISSING', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM, 0, { month: '2026-11' });
  const elsewhere = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(elsewhere.code, 'ALREADY_ARCHIVED_ELSEWHERE');
  assert.deepEqual(elsewhere.collisions?.codes, ['ALREADY_ARCHIVED_ELSEWHERE']);
  assert.equal(elsewhere.collisions?.archivedElsewhere, true);

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  await writeFolder(root2, path.join('archive', '2026-11'), item({ slug: 'different-slug' }));
  const otherSlug = expectPreviewBlocked(await buildArchivePreview(previewRequest(root2, BASE_ITEM)));
  assert.equal(otherSlug.code, 'ALREADY_ARCHIVED_ELSEWHERE');
  assert.equal(otherSlug.collisions?.archivedElsewhere, true);
});

test('duplicate item numbers from verified archive contents block with the collision code', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const duplicate = item({
    itemId: 'item-999',
    itemNumber: BASE_ITEM.itemNumber,
    slug: 'other-item',
    title: 'Other Item',
  });
  await writeArchived(root, duplicate);
  const result = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(result.code, 'DUPLICATE_ITEM_NUMBER');
  assert.deepEqual(result.collisions?.codes, ['DUPLICATE_ITEM_NUMBER']);
  assert.equal(result.collisions?.duplicateItemNumber, true);
});

test('a conflicting INDEX row blocks with INDEX_CONFLICT', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const indexDir = path.join(root, 'archive', '2026-12');
  await mkdir(indexDir, { recursive: true });
  await writeFile(indexDir + path.sep + 'INDEX.md', '2026-12-05 · Conflict · #190 · item-190-other/\n', 'utf8');
  const result = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
  assert.equal(result.code, 'INDEX_CONFLICT');
  assert.deepEqual(result.collisions?.codes, ['INDEX_ROW_CONFLICT']);
  assert.equal(result.collisions?.indexRowConflict, true);
});

test('Windows roots require a drive-qualified absolute path and reject link ancestors', async () => {
  const root = await tempRoot();
  if (process.platform === 'win32') {
    const rootRelative = root.replace(/^[A-Za-z]:/, '');
    const result = expectScanFailure(await scanArchiveIndex({
      approvedJobsRoot: rootRelative,
      verifiedItems: [BASE_ITEM],
      timeZoneOffsetMinutes: 0,
    }));
    assert.equal(result.code, 'INVALID_ROOT');
  }
  const base = createNodeArchiveFileSystem();
  const parent = path.dirname(root);
  const linkedParent = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: wrapper(base, {
      async lstat(absolutePath) {
        if (absolutePath === parent) {
          return { kind: 'symlink', size: 0, mtimeMs: 0, reparsePoint: true };
        }
        return base.lstat(absolutePath);
      },
    }),
  }));
  assert.equal(linkedParent.code, 'LINK_OR_REPARSE');
});

test('a junction on the active parent is rejected even when it resolves inside the root', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const base = createNodeArchiveFileSystem();
  const activePath = path.join(root, 'active');
  const result = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(base, {
      async lstat(absolutePath) {
        if (absolutePath === activePath) {
          return { kind: 'directory', size: 0, mtimeMs: 0, reparsePoint: true };
        }
        return base.lstat(absolutePath);
      },
    }),
  })));
  assert.equal(result.code, 'LINK_OR_REPARSE');
});

test('hard-linked files and normalized alias names fail closed', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const base = createNodeArchiveFileSystem();
  const finalReport = path.join(root, 'active', folderName(BASE_ITEM), 'FINAL_REPORT.md');
  const hardLinked = expectPreviewBlocked(await buildArchivePreview(previewRequest(root, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(base, {
      async lstat(absolutePath) {
        if (absolutePath === finalReport) {
          return { kind: 'file', size: 16, mtimeMs: 0, nlink: 2 };
        }
        return base.lstat(absolutePath);
      },
    }),
  })));
  assert.equal(hardLinked.code, 'LINK_OR_REPARSE');

  const root2 = await tempRoot();
  await writeArchived(root2, BASE_ITEM);
  const monthPath = path.join(root2, 'archive', '2026-12');
  const alias = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root2,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: wrapper(base, {
      async readdir(absolutePath) {
        if (absolutePath === monthPath) return ['item-190-oabc-redesign', 'item-190-OABC-REDESIGN'];
        return base.readdir(absolutePath);
      },
    }),
  }));
  assert.equal(alias.code, 'ALIAS_COLLISION');
});

test('the journal store is bound to the approved jobs root and rejects escapes', async () => {
  const base = createNodeArchiveFileSystem();
  const root = await tempRoot();
  const outside = await tempRoot('orca-archive-outside-');
  assert.throws(() => createFileArchiveJournalStore(base, '\\\\server\\share\\journal'));
  assert.throws(() => createFileArchiveJournalStore(base, `${root}${path.sep}a${path.sep}..${path.sep}journal`));
  assert.throws(
    () => createFileArchiveJournalStore(base, root, {
      journalDirectory: path.join(outside, 'archive', '.journal'),
    }),
    /approved archive journal subpath/,
  );
  assert.throws(
    () => createFileArchiveJournalStore(base, root, {
      journalDirectory: path.join(root, 'archive', 'journal'),
    }),
    /\.journal basename/,
  );
  assert.equal(await exists(path.join(outside, 'archive')), false);

  const journalDirectory = path.join(root, 'archive', '.journal');
  const store = createFileArchiveJournalStore(base, root);
  const key = 'a'.repeat(64);
  const record = {
    schemaVersion: 1,
    idempotencyKey: key,
    previewDigest: 'b'.repeat(64),
    itemId: 'item-190',
    itemNumber: 190,
    itemVersion: 'v1',
    sourcePath: path.join(root, 'active', 'item-190-oabc-redesign'),
    destinationPath: path.join(root, 'archive', '2026-12', 'item-190-oabc-redesign'),
    month: '2026-12',
    indexPath: path.join(root, 'archive', '2026-12', 'INDEX.md'),
    row: '2026-12-06 · OABC Redesign · #190 · item-190-oabc-redesign/',
    inventory: [],
    phase: 'prepared',
    updatedAt: '2026-12-07T00:00:00.000Z',
  } as ArchiveJournalRecord;
  await mkdir(path.join(journalDirectory, `${key}.json`), { recursive: true });
  await assert.rejects(store.save(record), /unexpected journal destination/);

  const junctionParent = wrapper(base, {
    async lstat(absolutePath) {
      if (absolutePath === path.dirname(root)) {
        return { kind: 'symlink', size: 0, mtimeMs: 0, reparsePoint: true };
      }
      return base.lstat(absolutePath);
    },
  });
  const junctionStore = createFileArchiveJournalStore(junctionParent, root);
  await assert.rejects(junctionStore.save(record), /unsafe journal ancestors/);
});

test('the journal store rejects hardlinked, aliased and wrong-type destinations before writing', async () => {
  const base = createNodeArchiveFileSystem();
  const key = 'd'.repeat(64);
  const recordFor = (root: string): ArchiveJournalRecord => ({
    schemaVersion: 1,
    idempotencyKey: key,
    previewDigest: 'e'.repeat(64),
    itemId: 'item-190',
    itemNumber: 190,
    itemVersion: 'v1',
    sourcePath: path.join(root, 'active', 'item-190-oabc-redesign'),
    destinationPath: path.join(root, 'archive', '2026-12', 'item-190-oabc-redesign'),
    month: '2026-12',
    indexPath: path.join(root, 'archive', '2026-12', 'INDEX.md'),
    row: 'row',
    inventory: [],
    phase: 'prepared',
    updatedAt: '2026-12-07T00:00:00.000Z',
  });

  const hardRoot = await tempRoot();
  const hardDirectory = path.join(hardRoot, 'archive', '.journal');
  await mkdir(hardDirectory, { recursive: true });
  const target = path.join(hardRoot, 'target.json');
  await writeFile(target, 'outside journal bytes', 'utf8');
  const hardLinkPath = path.join(hardDirectory, `${key}.json`);
  let linked = true;
  try {
    await link(target, hardLinkPath);
  } catch {
    linked = false;
  }
  if (linked) {
    await assert.rejects(
      createFileArchiveJournalStore(base, hardRoot).save(recordFor(hardRoot)),
      /unexpected journal destination/,
    );
    assert.equal(await readFile(target, 'utf8'), 'outside journal bytes');
    assert.equal((await stat(target)).nlink, 2);
  } else {
    const fake = wrapper(base, {
      async lstat(absolutePath) {
        if (absolutePath === hardLinkPath) {
          return { kind: 'file', size: 21, mtimeMs: 0, nlink: 2 };
        }
        return base.lstat(absolutePath);
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(fake, hardRoot).save(recordFor(hardRoot)),
      /unexpected journal destination/,
    );
  }

  const aliasRoot = await tempRoot();
  const aliasDirectory = path.join(aliasRoot, 'archive', '.journal');
  await mkdir(aliasDirectory, { recursive: true });
  const aliasFile = path.join(aliasDirectory, `${key}.json`);
  await writeFile(aliasFile, '{}', 'utf8');
  const alias = wrapper(base, {
    async realpath(absolutePath) {
      if (absolutePath === aliasFile) return path.join(aliasRoot, 'archive', 'other.json');
      return base.realpath(absolutePath);
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(alias, aliasRoot).save(recordFor(aliasRoot)),
    /unexpected journal destination/,
  );

  const typeRoot = await tempRoot();
  await mkdir(path.join(typeRoot, 'archive'), { recursive: true });
  await writeFile(path.join(typeRoot, 'archive', '.journal'), 'not a directory', 'utf8');
  await assert.rejects(
    createFileArchiveJournalStore(base, typeRoot).save(recordFor(typeRoot)),
    /unsafe journal directory/,
  );
});

test('a failed journal publication cleans up its owned temp file', async () => {
  const root = await tempRoot();
  const journalDirectory = path.join(root, 'archive', '.journal');
  const base = createNodeArchiveFileSystem();
  const key = 'c'.repeat(64);
  const faulty = wrapper(base, {
    async rename(fromPath, toPath) {
      if (toPath.endsWith(`${key}.json`)) throw new Error('injected publication failure');
      return base.rename(fromPath, toPath);
    },
  });
  const store = createFileArchiveJournalStore(faulty, root);
  const record = {
    schemaVersion: 1,
    idempotencyKey: key,
    previewDigest: 'd'.repeat(64),
    itemId: 'item-190',
    itemNumber: 190,
    itemVersion: 'v1',
    sourcePath: path.join(root, 'active', 'item-190-oabc-redesign'),
    destinationPath: path.join(root, 'archive', '2026-12', 'item-190-oabc-redesign'),
    month: '2026-12',
    indexPath: path.join(root, 'archive', '2026-12', 'INDEX.md'),
    row: 'row',
    inventory: [],
    phase: 'prepared',
    updatedAt: '2026-12-07T00:00:00.000Z',
  } as ArchiveJournalRecord;
  await assert.rejects(store.save(record));
  assert.equal(await exists(path.join(journalDirectory, `${key}.json`)), false);
  const leftovers = (await readdir(journalDirectory)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('dot entries are inspected: known internals pass, unknown entries quarantine or fail', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM);
  await writeFile(path.join(root, 'archive', '.notes'), 'hidden', 'utf8');
  const monthPath = path.join(root, 'archive', '2026-12');
  await writeFile(path.join(monthPath, '.unknown'), 'hidden', 'utf8');
  await writeFile(path.join(monthPath, `.INDEX.${'e'.repeat(64)}.tmp`), 'temp', 'utf8');
  await mkdir(path.join(root, 'archive', '.journal'), { recursive: true });
  const scan = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(scan.ok, true);
  if (!scan.ok) return;
  assert.deepEqual(
    scan.quarantine.map((entry) => entry.relativePath),
    ['archive/.notes', 'archive/2026-12/.unknown'],
  );

  const root2 = await tempRoot();
  await mkdir(path.join(root2, 'archive'), { recursive: true });
  await writeFile(path.join(root2, 'archive', '.journal'), 'not a directory', 'utf8');
  const badJournal = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root2,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(badJournal.code, 'UNSAFE_NAME');

  const root3 = await tempRoot();
  await writeActive(root3, BASE_ITEM);
  await writeFile(path.join(root3, 'active', folderName(BASE_ITEM), '.hidden'), 'hidden', 'utf8');
  const hiddenInItem = expectPreviewBlocked(await buildArchivePreview(previewRequest(root3, BASE_ITEM)));
  assert.equal(hiddenInItem.code, 'UNSAFE_NAME');

  const root4 = await tempRoot();
  const folder = await writeActive(root4, BASE_ITEM);
  const ads = expectPreviewBlocked(await buildArchivePreview(previewRequest(root4, BASE_ITEM, closedState(BASE_ITEM), {
    fileSystem: wrapper(createNodeArchiveFileSystem(), {
      async readdir(absolutePath) {
        if (absolutePath === folder) return ['BRIEF.md', 'FINAL_REPORT.md', 'evil:stream'];
        return createNodeArchiveFileSystem().readdir(absolutePath);
      },
    }),
  })));
  assert.equal(ads.code, 'UNSAFE_NAME');

  const root5 = await tempRoot();
  await writeArchived(root5, BASE_ITEM);
  const malformed = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root5,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
    fileSystem: wrapper(createNodeArchiveFileSystem(), {
      async readdir(absolutePath) {
        if (absolutePath === monthPath.replace(root, root5)) return ['.'];
        return createNodeArchiveFileSystem().readdir(absolutePath);
      },
    }),
  }));
  assert.equal(malformed.code, 'TRAVERSAL');
});

test('previewDigest binds INDEX, rows, quarantine and collisions between preview and commit', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const indexDir = path.join(root, 'archive', '2026-12');
  await mkdir(indexDir, { recursive: true });
  await writeFile(path.join(indexDir, 'INDEX.md'), '2026-12-01 · Other · #999 · item-999-other/\n', 'utf8');
  const stale = await commitFromPreview(request, preview);
  assert.equal(stale.result.ok, false);
  if (!stale.result.ok) assert.equal(stale.result.code, 'PREVIEW_STALE');
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  const request2 = previewRequest(root2, BASE_ITEM);
  const preview2 = expectPreview(await buildArchivePreview(request2));
  const junk = path.join(root2, 'archive', '2026-12', '_junk');
  await mkdir(junk, { recursive: true });
  await writeFile(path.join(junk, 'note.md'), 'unknown', 'utf8');
  const quarantineStale = await commitFromPreview(request2, preview2);
  assert.equal(quarantineStale.result.ok, false);
  if (!quarantineStale.result.ok) assert.equal(quarantineStale.result.code, 'PREVIEW_STALE');
  assert.equal(await exists(preview2.sourcePath), true);

  const root3 = await tempRoot();
  await writeActive(root3, BASE_ITEM);
  const request3 = previewRequest(root3, BASE_ITEM);
  const preview3 = expectPreview(await buildArchivePreview(request3));
  await writeArchived(root3, BASE_ITEM, 0, { month: '2026-11' });
  const collisionChanged = await commitFromPreview(request3, preview3);
  assert.equal(collisionChanged.result.ok, false);
  if (!collisionChanged.result.ok) assert.equal(collisionChanged.result.code, 'ALREADY_ARCHIVED_ELSEWHERE');
  assert.equal(await exists(preview3.sourcePath), true);
});

test('commit proves the actual source directory volume before moving and again before INDEX', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const parentDirectory = path.dirname(preview.sourcePath);
  const monthDirectory = path.dirname(preview.destinationPath);
  assert.equal(parentDirectory, path.join(root, 'active'));

  // The source *parent* shares the destination identity while the actual source
  // folder differs. Comparing the parent (the old behavior) would pass; the
  // source directory comparison must reject before any move or INDEX write.
  const sourceMismatch = await commitFromPreview(request, preview, {
    fileSystem: wrapper(base, {
      async volumeIdentity(absolutePath) {
        if (absolutePath === preview.sourcePath) return 'volume-source';
        if (absolutePath === parentDirectory) return 'volume-destination';
        return 'volume-destination';
      },
    }),
  });
  assert.equal(sourceMismatch.result.ok, false);
  if (!sourceMismatch.result.ok) {
    assert.equal(sourceMismatch.result.code, 'VOLUME_MISMATCH');
    assert.equal(sourceMismatch.result.effects, undefined);
    assert.match(sourceMismatch.result.message, /actual source directory/);
  }
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);
  assert.equal(await exists(preview.monthIndexPath), false);
  assert.equal(await exists(path.join(root, 'archive')), false);
  assert.equal(sourceMismatch.journal.records.size, 0);

  // A destination that differs from the proven source after the move must
  // report the completed move instead of implying nothing happened.
  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  const request2 = previewRequest(root2, BASE_ITEM);
  const preview2 = expectPreview(await buildArchivePreview(request2));
  const afterMove = await commitFromPreview(request2, preview2, {
    fileSystem: wrapper(base, {
      async volumeIdentity(absolutePath) {
        if (absolutePath === preview2.destinationPath) return 'volume-wrong';
        return 'volume-one';
      },
    }),
  });
  assert.equal(afterMove.result.ok, false);
  if (!afterMove.result.ok) {
    assert.equal(afterMove.result.code, 'VOLUME_MISMATCH');
    assert.equal(afterMove.result.effects?.moved, true);
    assert.equal(afterMove.result.effects?.sourceExists, false);
    assert.equal(afterMove.result.effects?.destinationExists, true);
    assert.equal(afterMove.result.effects?.indexExists, false);
    assert.equal(afterMove.result.effects?.journalPhase, 'failed');
    assert.match(afterMove.result.effects?.requiredAction ?? '', /retry/i);
  }
  assert.equal(await exists(preview2.sourcePath), false);
  assert.equal(await exists(preview2.destinationPath), true);
  assert.equal(await exists(preview2.monthIndexPath), false);
  const journal = afterMove.journal.records.get(preview2.idempotencyKey);
  assert.equal(journal?.phase, 'failed');
  assert.equal(journal?.lastError, 'volume');

  // An INDEX volume that differs after the move is also a post-move failure.
  const root3 = await tempRoot();
  await writeActive(root3, BASE_ITEM);
  const request3 = previewRequest(root3, BASE_ITEM);
  const preview3 = expectPreview(await buildArchivePreview(request3));
  const indexMismatch = await commitFromPreview(request3, preview3, {
    fileSystem: wrapper(base, {
      async volumeIdentity(absolutePath) {
        if (absolutePath === path.dirname(preview3.destinationPath)) {
          return 'volume-index-wrong';
        }
        return 'volume-one';
      },
    }),
  });
  assert.equal(indexMismatch.result.ok, false);
  if (!indexMismatch.result.ok) {
    assert.equal(indexMismatch.result.code, 'VOLUME_MISMATCH');
    assert.equal(indexMismatch.result.effects?.moved, true);
    assert.equal(indexMismatch.result.effects?.indexUpdated, false);
  }
  assert.equal(await exists(preview3.destinationPath), true);
  assert.equal(await exists(preview3.monthIndexPath), false);
});

test('journal corruption and illegal phase transitions fail closed without preparatory writes', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));

  const corruptJournal = new MemoryJournal();
  const corruptRecord = journalRecordFor(preview, 'prepared') as unknown as Record<string, unknown>;
  corruptRecord.phase = 'teleported';
  corruptJournal.records.set(preview.idempotencyKey, corruptRecord as unknown as ArchiveJournalRecord);
  const corrupt = await commitFromPreview(request, preview, { journal: corruptJournal });
  assert.equal(corrupt.result.ok, false);
  if (!corrupt.result.ok) assert.equal(corrupt.result.code, 'JOURNAL_UNAVAILABLE');
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(path.join(root, 'archive')), false);

  const transitionJournal = new MemoryJournal();
  transitionJournal.records.set(preview.idempotencyKey, journalRecordFor(preview, 'moved'));
  const savedPhases: string[] = [];
  const saveTransition = transitionJournal.save.bind(transitionJournal);
  transitionJournal.save = async (record) => {
    savedPhases.push(record.phase);
    return saveTransition(record);
  };
  const illegal = await commitFromPreview(request, preview, { journal: transitionJournal });
  assert.equal(illegal.result.ok, false);
  if (!illegal.result.ok) assert.equal(illegal.result.code, 'JOURNAL_UNAVAILABLE');
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);
  // The rejection happens before archive/month directories or a journal write.
  assert.equal(await exists(path.join(root, 'archive')), false);
  assert.deepEqual(savedPhases, []);
});

test('a retry never duplicates a moving record and INDEX temps are cleaned up', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const phases: string[] = [];
  const journal = new MemoryJournal();
  const saveJournal = journal.save.bind(journal);
  journal.save = async (record) => {
    phases.push(record.phase);
    return saveJournal(record);
  };
  const failingMove = wrapper(base, {
    async rename(fromPath, toPath) {
      if (toPath === preview.destinationPath) throw new Error('injected move failure');
      return base.rename(fromPath, toPath);
    },
  });
  const firstRequest = { ...request, fileSystem: failingMove };
  const firstPreview = expectPreview(await buildArchivePreview(firstRequest));
  const first = await commitFromPreview(firstRequest, firstPreview, {
    journal,
    fileSystem: failingMove,
  });
  assert.equal(first.result.ok, false);
  assert.deepEqual(phases, ['prepared', 'moving', 'failed']);

  // Retry from the persisted `failed` phase: `moving` is recorded once in this
  // retry, never twice.
  phases.length = 0;
  const retryPreview = expectPreview(await buildArchivePreview(request));
  const retry = await commitFromPreview(request, retryPreview, { journal });
  assert.equal(retry.result.ok, true);
  assert.deepEqual(phases, ['moving', 'moved', 'indexing', 'complete']);
  assert.equal(phases.filter((phase) => phase === 'moving').length, 1);

  // Retry directly from a persisted `moving` phase (crash after the journal
  // write, before the rename): no second moving write at all.
  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  const request2 = previewRequest(root2, BASE_ITEM);
  const preview2 = expectPreview(await buildArchivePreview(request2));
  const movingJournal = new MemoryJournal();
  movingJournal.records.set(preview2.idempotencyKey, journalRecordFor(preview2, 'moving'));
  const movingPhases: string[] = [];
  const saveMoving = movingJournal.save.bind(movingJournal);
  movingJournal.save = async (record) => {
    movingPhases.push(record.phase);
    return saveMoving(record);
  };
  const resumed = await commitFromPreview(request2, preview2, { journal: movingJournal });
  assert.equal(resumed.result.ok, true);
  assert.deepEqual(movingPhases, ['moved', 'indexing', 'complete']);
  assert.equal(movingPhases.includes('moving'), false);

  // A failed INDEX publication removes only its owned temporary file.
  const root3 = await tempRoot();
  await writeActive(root3, BASE_ITEM);
  const request3 = previewRequest(root3, BASE_ITEM);
  const preview3 = expectPreview(await buildArchivePreview(request3));
  let failed = false;
  const faultyIndex = wrapper(base, {
    async rename(fromPath, toPath) {
      if (!failed && toPath === preview3.monthIndexPath) {
        failed = true;
        throw new Error('injected index failure');
      }
      return base.rename(fromPath, toPath);
    },
  });
  const firstRequest3 = { ...request3, fileSystem: faultyIndex };
  const firstPreview3 = expectPreview(await buildArchivePreview(firstRequest3));
  const second = await commitFromPreview(firstRequest3, firstPreview3, { fileSystem: faultyIndex });
  assert.equal(second.result.ok, false);
  const leftovers = (await readdir(path.dirname(preview3.monthIndexPath)))
    .filter((name) => name.startsWith('.INDEX.'));
  assert.deepEqual(leftovers, []);
});

test('a crash-retry from a persisted indexing journal resumes INDEX and complete legally', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const phases: string[] = [];
  const journal = new MemoryJournal();
  const saveJournal = journal.save.bind(journal);
  // Simulate a process stop after `indexing` persisted: the failure-journal
  // write never reaches the store.
  journal.save = async (record) => {
    if (record.phase === 'failed') throw new Error('injected process stop before failure journal');
    phases.push(record.phase);
    return saveJournal(record);
  };
  let indexWrites = 0;
  const faultyIndex = wrapper(base, {
    async rename(fromPath, toPath) {
      if (toPath === preview.monthIndexPath) {
        indexWrites += 1;
        throw new Error('injected index publication failure');
      }
      return base.rename(fromPath, toPath);
    },
  });
  const firstRequest = { ...request, fileSystem: faultyIndex };
  const firstPreview = expectPreview(await buildArchivePreview(firstRequest));
  const stopped = await commitFromPreview(firstRequest, firstPreview, {
    journal,
    fileSystem: faultyIndex,
  });
  assert.equal(stopped.result.ok, false);
  assert.equal(indexWrites, 1);
  assert.equal(journal.records.get(preview.idempotencyKey)?.phase, 'indexing');
  assert.equal(await exists(preview.sourcePath), false);
  assert.equal(await exists(preview.destinationPath), true);
  assert.deepEqual(phases, ['prepared', 'moving', 'moved', 'indexing']);

  const retryPreview = expectPreview(await buildArchivePreview(request));
  phases.length = 0;
  const retry = await commitFromPreview(request, retryPreview, { journal });
  assert.equal(retry.result.ok, true);
  if (!retry.result.ok) return;
  assert.equal(retry.result.moved, true);
  assert.equal(retry.result.indexUpdated, true);
  assert.equal(retry.result.journalPhase, 'complete');
  // No illegal `indexing -> moved` and no duplicate moving record.
  assert.deepEqual(phases, ['complete']);
  assert.equal(phases.includes('moved'), false);
  assert.equal(journal.records.get(retryPreview.idempotencyKey)?.phase, 'complete');
  assert.equal(await readFile(retryPreview.monthIndexPath, 'utf8'), `${retryPreview.row}\n`);
  const rows = (await readFile(retryPreview.monthIndexPath, 'utf8'))
    .split('\n')
    .filter((line) => line.trim().length > 0);
  assert.deepEqual(rows, [retryPreview.row]);
});

test('journal timestamps must be real calendar instants, not regex shapes', async () => {
  for (const updatedAt of ['2026-99-99T99:99:99Z', '2026-02-30T00:00:00.000Z']) {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    const journal = new MemoryJournal();
    journal.records.set(preview.idempotencyKey, {
      ...journalRecordFor(preview, 'prepared'),
      updatedAt,
    });
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
    assert.equal(await exists(preview.sourcePath), true);
    assert.equal(await exists(path.join(root, 'archive')), false);
  }
});

test('unknown, malformed and non-closed item states block preview and commit with the Orca action', async () => {
  const cases: readonly { label: string; state: unknown; code: string }[] = [
    { label: 'open', state: { status: 'open', version: BASE_ITEM.version, closeReceipt: 'confirmed' }, code: 'ITEM_NOT_CLOSED' },
    { label: 'closing', state: { status: 'closing', version: BASE_ITEM.version, closeReceipt: 'confirmed' }, code: 'ITEM_NOT_CLOSED' },
    { label: 'unknown', state: { status: 'unknown', version: BASE_ITEM.version, closeReceipt: 'confirmed' }, code: 'ITEM_STATE_UNKNOWN' },
    { label: 'unknown-status', state: { status: 'sideways', version: BASE_ITEM.version, closeReceipt: 'confirmed' }, code: 'ITEM_STATE_UNKNOWN' },
    { label: 'null', state: null, code: 'ITEM_STATE_UNKNOWN' },
    { label: 'malformed', state: {}, code: 'ITEM_STATE_UNKNOWN' },
    { label: 'non-record', state: 'closed', code: 'ITEM_STATE_UNKNOWN' },
  ];
  for (const fixture of cases) {
    const root = await tempRoot();
    const sourcePath = await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    const blockedPreview = expectPreviewBlocked(await buildArchivePreview({
      ...request,
      observedItemState: fixture.state as ArchiveItemState,
    }));
    assert.equal(blockedPreview.code, fixture.code, fixture.label);
    assert.equal(blockedPreview.requiredAction, ARCHIVE_FINISH_IN_ORCA_ACTION, fixture.label);

    const commit = await commitFromPreview(request, preview, {
      stateReader: { read: async () => fixture.state as ArchiveItemState },
    });
    assert.equal(commit.result.ok, false, fixture.label);
    if (!commit.result.ok) {
      assert.equal(commit.result.code, fixture.code, fixture.label);
      assert.equal(commit.result.requiredAction, ARCHIVE_FINISH_IN_ORCA_ACTION, fixture.label);
      assert.notEqual(commit.result.code, 'ITEM_CHANGED', fixture.label);
    }
    assert.equal(await exists(sourcePath), true, fixture.label);
    assert.equal(await exists(preview.destinationPath), false, fixture.label);
    assert.equal(await exists(path.join(root, 'archive')), false, fixture.label);
    assert.equal(commit.journal.records.size, 0, fixture.label);
  }
});

test('journal temporaries are unique, exclusively created and only the owned object is removed', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const record = journalRecordFor(preview, 'prepared');
  const journalDirectory = path.join(root, 'archive', '.journal');

  // A pre-existing regular file at the generated temporary path is preserved.
  let capturedTemp: string | null = null;
  const preexisting = wrapper(base, {
    async createExclusive(absolutePath, data) {
      if (absolutePath.endsWith('.json.tmp')) {
        capturedTemp = absolutePath;
        await base.writeFile(absolutePath, 'preexisting-sentinel');
      }
      return base.createExclusive!(absolutePath, data);
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(preexisting, root).save(record),
    (error: unknown) => {
      assert.ok(error instanceof ArchiveJournalStoreError);
      assert.equal(error.code, 'temporary-unowned');
      assert.equal(error.temporaryRetained, null);
      assert.equal(error.temporaryState, 'unproven-owner');
      assert.equal(error.temporaryPathPresent, true);
      assert.equal(error.providerError?.code, 'EEXIST');
      return /could not be created exclusively/.test(error.message);
    },
  );
  assert.ok(capturedTemp !== null);
  assert.equal(await readFile(capturedTemp as unknown as string, 'utf8'), 'preexisting-sentinel');
  assert.equal(await exists(path.join(journalDirectory, `${record.idempotencyKey}.json`)), false);

  // A hardlink at the generated temporary path is preserved.
  const linkTarget = path.join(root, 'hardlink-target.txt');
  await writeFile(linkTarget, 'hardlink-bytes', 'utf8');
  let capturedLink: string | null = null;
  const hardlink = wrapper(base, {
    async createExclusive(absolutePath, data) {
      if (absolutePath.endsWith('.json.tmp')) {
        capturedLink = absolutePath;
        await link(linkTarget, absolutePath);
      }
      return base.createExclusive!(absolutePath, data);
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(hardlink, root).save(record),
    /could not be created exclusively/,
  );
  assert.ok(capturedLink !== null);
  assert.equal(await readFile(linkTarget, 'utf8'), 'hardlink-bytes');
  assert.equal((await stat(linkTarget)).nlink, 2);

  // A replacement between creation and cleanup is left untouched.
  let replacementPath: string | null = null;
  const replaced = wrapper(base, {
    async syncFile(absolutePath) {
      await base.remove!(absolutePath);
      await base.createExclusive!(absolutePath, 'replacement-object');
      replacementPath = absolutePath;
      throw new Error('injected sync failure after replacement');
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(replaced, root).save(record),
    /left untouched/,
  );
  assert.ok(replacementPath !== null);
  assert.equal(
    await readFile(replacementPath as unknown as string, 'utf8'),
    'replacement-object',
  );

  // A cleanup failure is reported, never swallowed.
  const cleanupFails = wrapper(base, {
    async rename() {
      throw new Error('injected publication failure');
    },
    async remove() {
      throw new Error('injected cleanup failure');
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(cleanupFails, root).save(record),
    /could not be removed/,
  );
});

test('INDEX temporaries are unique, exclusively created and never overwrite or remove foreign objects', async () => {
  const base = createNodeArchiveFileSystem();

  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  let capturedTemp: string | null = null;
  const preserving = wrapper(base, {
    async createExclusive(absolutePath, data) {
      if (path.basename(absolutePath).startsWith('.INDEX.')) {
        capturedTemp = absolutePath;
        await base.writeFile(absolutePath, 'sentinel-index');
      }
      return base.createExclusive!(absolutePath, data);
    },
  });
  const preserved = await commitFromPreview(request, preview, { fileSystem: preserving });
  assert.equal(preserved.result.ok, false);
  if (!preserved.result.ok) {
    assert.equal(preserved.result.code, 'RECOVERY_REQUIRED');
    assert.match(preserved.result.message, /left untouched/);
    assert.equal(preserved.result.temporaryState, 'unproven-owner');
    assert.equal(preserved.result.temporaryRetained, null);
    assert.equal(preserved.result.temporaryPathPresent, true);
    assert.equal(preserved.result.effects?.moved, true);
    assert.equal(preserved.result.effects?.indexUpdated, false);
    assert.equal(preserved.result.effects?.indexExists, false);
    assert.match(preserved.result.effects?.requiredAction ?? '', /retry/i);
  }
  assert.ok(capturedTemp !== null);
  assert.equal(await readFile(capturedTemp as unknown as string, 'utf8'), 'sentinel-index');
  assert.equal(await exists(preview.monthIndexPath), false);

  // A hardlink at the generated INDEX temporary path is preserved.
  const rootHard = await tempRoot();
  await writeActive(rootHard, BASE_ITEM);
  const requestHard = previewRequest(rootHard, BASE_ITEM);
  const previewHard = expectPreview(await buildArchivePreview(requestHard));
  const hardlinkTarget = path.join(rootHard, 'index-hardlink-target.txt');
  await writeFile(hardlinkTarget, 'index-hardlink-bytes', 'utf8');
  const hardlink = wrapper(base, {
    async createExclusive(absolutePath, data) {
      if (path.basename(absolutePath).startsWith('.INDEX.')) {
        await link(hardlinkTarget, absolutePath);
      }
      return base.createExclusive!(absolutePath, data);
    },
  });
  const hardlinkResult = await commitFromPreview(requestHard, previewHard, {
    fileSystem: hardlink,
  });
  assert.equal(hardlinkResult.result.ok, false);
  if (!hardlinkResult.result.ok) {
    assert.equal(hardlinkResult.result.code, 'RECOVERY_REQUIRED');
    assert.equal(hardlinkResult.result.temporaryRetained, null);
    assert.equal(hardlinkResult.result.temporaryPathPresent, true);
    assert.equal(hardlinkResult.result.effects?.moved, true);
  }
  assert.equal(await readFile(hardlinkTarget, 'utf8'), 'index-hardlink-bytes');
  assert.equal((await stat(hardlinkTarget)).nlink, 2);
  assert.equal(await exists(previewHard.monthIndexPath), false);

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  const request2 = previewRequest(root2, BASE_ITEM);
  const preview2 = expectPreview(await buildArchivePreview(request2));
  const cleanupFails = wrapper(base, {
    async rename(fromPath, toPath) {
      if (toPath === preview2.monthIndexPath) throw new Error('injected index rename failure');
      return base.rename(fromPath, toPath);
    },
    async remove(absolutePath) {
      if (path.basename(absolutePath).startsWith('.INDEX.')) {
        throw new Error('injected cleanup failure');
      }
      return base.remove!(absolutePath);
    },
  });
  const cleanupFailure = await commitFromPreview(request2, preview2, { fileSystem: cleanupFails });
  assert.equal(cleanupFailure.result.ok, false);
  if (!cleanupFailure.result.ok) {
    assert.equal(cleanupFailure.result.code, 'WRITE_FAILED');
    assert.match(cleanupFailure.result.message, /could not be removed/);
    assert.equal(cleanupFailure.result.temporaryState, 'removal-failed');
    assert.equal(cleanupFailure.result.temporaryRetained, true);
    assert.equal(cleanupFailure.result.effects?.moved, true);
    assert.equal(cleanupFailure.result.effects?.indexUpdated, false);
  }
  assert.equal(await exists(preview2.monthIndexPath), false);
});

test('journal temporary ownership requires a proven identity and single link at creation and cleanup', async () => {
  const base = createNodeArchiveFileSystem();

  // Missing identity at creation: the object was created but cannot be proven ours.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, identity: undefined };
        return stats;
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(hidden, root).save(record),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-retention-unknown');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'unproven-identity');
        return /no usable identity/.test(error.message);
      },
    );
    assert.ok(temporary !== null);
    assert.match(await readFile(temporary as unknown as string, 'utf8'), /"phase": "prepared"/);
  }

  // Link-count uncertainty at creation is also unproven ownership.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, nlink: undefined };
        return stats;
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(hidden, root).save(record),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-retention-unknown');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'unproven-links');
        // Path presence is observed separately from ownership.
        assert.equal(error.temporaryPathPresent, true);
        return /hard-link count was not proven/.test(error.message);
      },
    );
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), JSON.stringify(record, null, 2) + '\n');
  }

  // A hard-linked object (nlink 2) at creation is present but never owned.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    const linked = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, nlink: 2 };
        return stats;
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(linked, root).save(record),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-retention-unknown');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'unproven-links');
        assert.equal(error.temporaryPathPresent, true);
        return true;
      },
    );
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
  }

  // A non-regular object at creation is present but not the created file.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    const nonRegular = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, kind: 'other' };
        return stats;
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(nonRegular, root).save(record),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-unowned');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'unproven-owner');
        assert.equal(error.temporaryPathPresent, true);
        return /left untouched/.test(error.message);
      },
    );
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
  }

  // Identity disappears between creation and cleanup: leave it untouched.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    let hideIdentity = false;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary && hideIdentity) {
          return { ...stats, identity: undefined };
        }
        return stats;
      },
      async syncFile(absolutePath) {
        await base.syncFile!(absolutePath);
        if (absolutePath === temporary) hideIdentity = true;
      },
      async rename() {
        throw new Error('injected publication failure');
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(hidden, root).save(record),
      /identity could not be proven/,
    );
    assert.ok(temporary !== null);
    assert.match(await readFile(temporary as unknown as string, 'utf8'), /"phase": "prepared"/);
  }

  // A same-size pathname replacement is not ours even though its size matches.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    const replacing = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async syncFile(absolutePath) {
        await base.syncFile!(absolutePath);
        if (absolutePath === temporary) {
          const size = (await base.lstat(absolutePath))?.size ?? 0;
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, Buffer.alloc(size, 0x78));
        }
      },
      async rename() {
        throw new Error('injected publication failure');
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(replacing, root).save(record),
      /left untouched/,
    );
    assert.ok(temporary !== null);
    const replaced = await readFile(temporary as unknown as string);
    assert.equal(replaced.equals(Buffer.alloc(replaced.length, 0x78)), true);
  }

  // Link-count uncertainty at cleanup leaves the object untouched.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(previewRequest(root, BASE_ITEM)));
    const record = journalRecordFor(preview, 'prepared');
    let temporary: string | null = null;
    let hideLinks = false;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary && hideLinks) {
          return { ...stats, nlink: undefined };
        }
        return stats;
      },
      async syncFile(absolutePath) {
        await base.syncFile!(absolutePath);
        if (absolutePath === temporary) hideLinks = true;
      },
      async rename() {
        throw new Error('injected publication failure');
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(hidden, root).save(record),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-unremoved');
        assert.equal(error.temporaryRetained, true);
        assert.equal(error.temporaryState, 'unproven-links');
        assert.equal(error.temporaryPathPresent, true);
        return /hard-link count could not be proven/.test(error.message);
      },
    );
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), JSON.stringify(record, null, 2) + '\n');
  }

  // Transaction-level: an unproven link count at creation is unknown ownership,
  // not a retained claim, while the path presence is still reported.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    let temporary: string | null = null;
    let hideCreationLinks = false;
    const store = createFileArchiveJournalStore(
      wrapper(base, {
        async createExclusive(absolutePath, data) {
          const result = await base.createExclusive!(absolutePath, data);
          if (absolutePath.endsWith('.json.tmp')) {
            temporary = absolutePath;
            hideCreationLinks = true;
          }
          return result;
        },
        async lstat(absolutePath) {
          const stats = await base.lstat(absolutePath);
          if (stats !== null && absolutePath === temporary && hideCreationLinks) {
            return { ...stats, nlink: undefined };
          }
          return stats;
        },
      }),
      root,
    );
    const journal = new MemoryJournal();
    journal.load = (key) => store.load(key);
    journal.save = (record) => store.save(record);
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(result.result.journalFailure?.temporaryRetained, null);
      assert.equal(result.result.journalFailure?.temporaryState, 'unproven-links');
      assert.equal(result.result.journalFailure?.temporaryPathPresent, true);
      assert.doesNotMatch(result.result.message, /retained/i);
    }
    assert.ok(temporary !== null);
    assert.match(await readFile(temporary as unknown as string, 'utf8'), /"phase": "prepared"/);
    assert.equal(await exists(preview.sourcePath), true);
    assert.equal(await exists(preview.destinationPath), false);
  }

  // Transaction-level: a link count lost after the identity was proven still
  // reports exact owned retention=true and preserves the object.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    let temporary: string | null = null;
    let hideCleanupLinks = false;
    const store = createFileArchiveJournalStore(
      wrapper(base, {
        async createExclusive(absolutePath, data) {
          const result = await base.createExclusive!(absolutePath, data);
          if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
          return result;
        },
        async lstat(absolutePath) {
          const stats = await base.lstat(absolutePath);
          if (stats !== null && absolutePath === temporary && hideCleanupLinks) {
            return { ...stats, nlink: undefined };
          }
          return stats;
        },
        async syncFile(absolutePath) {
          if (absolutePath.endsWith('.json.tmp')) {
            hideCleanupLinks = true;
            throw new Error('injected journal publication failure');
          }
          return base.syncFile!(absolutePath);
        },
      }),
      root,
    );
    const journal = new MemoryJournal();
    journal.load = (key) => store.load(key);
    journal.save = (record) => store.save(record);
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.result.journalFailure?.kind, 'temporary-unremoved');
      assert.equal(result.result.journalFailure?.temporaryRetained, true);
      assert.equal(result.result.journalFailure?.temporaryState, 'unproven-links');
      assert.equal(result.result.journalFailure?.temporaryPathPresent, true);
    }
    assert.ok(temporary !== null);
    assert.match(await readFile(temporary as unknown as string, 'utf8'), /"phase": "prepared"/);
    assert.equal(await exists(preview.sourcePath), true);
    assert.equal(await exists(preview.destinationPath), false);
  }
});

test('INDEX temporary ownership requires a proven identity and single link at creation and cleanup', async () => {
  const base = createNodeArchiveFileSystem();
  const setup = async (): Promise<{
    request: ArchivePreviewRequest;
    preview: ArchivePreview;
  }> => {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    return { request, preview };
  };

  // Missing identity at creation.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, identity: undefined };
        return stats;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: hidden });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.match(result.result.message, /no usable identity/);
      assert.equal(result.result.temporaryState, 'unproven-identity');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.match(result.result.requiredAction ?? '', /left untouched/);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // Link-count uncertainty at creation.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, nlink: undefined };
        return stats;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: hidden });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.match(result.result.message, /hard-link count was not proven/);
      assert.equal(result.result.temporaryState, 'unproven-links');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.match(result.result.requiredAction ?? '', /ownership could not be proven/);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A hard-linked object (nlink 2) at creation is present but never owned.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const linked = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, nlink: 2 };
        return stats;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: linked });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-links');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.effects?.indexUpdated, false);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), `${preview.row}\n`);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A non-regular or reparse object at creation cannot be claimed as owned.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const nonRegular = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) {
          return { ...stats, kind: 'directory', reparsePoint: true };
        }
        return stats;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: nonRegular });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-owner');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.effects?.indexUpdated, false);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A blank identity is unproven, never treated as ownership.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const blank = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary) return { ...stats, identity: '   ' };
        return stats;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: blank });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-identity');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
  }

  // Missing identity at cleanup.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    let hideIdentity = false;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary && hideIdentity) {
          return { ...stats, identity: undefined };
        }
        return stats;
      },
      async syncFile(absolutePath) {
        await base.syncFile!(absolutePath);
        if (absolutePath === temporary) hideIdentity = true;
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: hidden });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.match(result.result.message, /identity could not be proven/);
      assert.equal(result.result.temporaryState, 'unproven-identity');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.providerError?.name, 'Error');
      assert.equal(archiveFailureCauses(result.result).length, 1);
      assert.equal(archiveFailureCause(result.result) instanceof Error, true);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
  }

  // Same-size pathname replacement.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const replacing = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async syncFile(absolutePath) {
        await base.syncFile!(absolutePath);
        if (absolutePath === temporary) {
          const size = (await base.lstat(absolutePath))?.size ?? 0;
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, Buffer.alloc(size, 0x79));
        }
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: replacing });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.match(result.result.message, /left untouched/);
      assert.equal(result.result.temporaryState, 'unproven-owner');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.requiredAction ?? '', /remove it only after confirming it is not the month INDEX/);
    }
    assert.ok(temporary !== null);
    const replaced = await readFile(temporary as unknown as string);
    assert.equal(replaced.equals(Buffer.alloc(replaced.length, 0x79)), true);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // Link-count uncertainty at cleanup.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    let hideLinks = false;
    const hidden = wrapper(base, {
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        if (stats !== null && absolutePath === temporary && hideLinks) {
          return { ...stats, nlink: undefined };
        }
        return stats;
      },
      async syncFile(absolutePath) {
        await base.syncFile!(absolutePath);
        if (absolutePath === temporary) hideLinks = true;
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: hidden });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.match(result.result.message, /hard-link count could not be proven/);
      assert.equal(result.result.temporaryState, 'unproven-links');
      assert.equal(result.result.temporaryRetained, true);
      assert.equal(result.result.temporaryPathPresent, true);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
  }
});

test('INDEX temporary cleanup distinguishes unsupported removal, partial creation and an absent object', async () => {
  const base = createNodeArchiveFileSystem();
  const setup = async (): Promise<{
    request: ArchivePreviewRequest;
    preview: ArchivePreview;
  }> => {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    return { request, preview };
  };
  const fileJournal = (root: string): MemoryJournal => {
    const store = createFileArchiveJournalStore(base, root);
    const journal = new MemoryJournal();
    journal.load = (key) => store.load(key);
    journal.save = (record) => store.save(record);
    return journal;
  };
  const assertFailedJournal = async (root: string, preview: ArchivePreview): Promise<void> => {
    const directory = path.join(root, 'archive', '.journal');
    const file = path.join(directory, `${preview.idempotencyKey}.json`);
    const text = await readFile(file, 'utf8');
    const record = JSON.parse(text) as ArchiveJournalRecord;
    assert.equal(`${JSON.stringify(record, null, 2)}\n`, text);
    assert.deepEqual(await readdir(directory), [`${preview.idempotencyKey}.json`]);
    assert.equal(record.phase, 'failed');
    assert.equal(record.lastError, 'index-write');
    assert.equal(record.idempotencyKey, preview.idempotencyKey);
    assert.equal(record.previewDigest, preview.previewDigest);
    assert.equal(record.itemId, preview.item.itemId);
    assert.equal(record.itemNumber, preview.item.itemNumber);
    assert.equal(record.itemVersion, preview.itemVersion);
    assert.equal(record.sourcePath, preview.sourcePath);
    assert.equal(record.destinationPath, preview.destinationPath);
    assert.equal(record.month, preview.month);
    assert.equal(record.indexPath, preview.monthIndexPath);
    assert.equal(record.row, preview.row);
    assert.deepEqual(record.inventory, preview.inventory);
    assert.match(record.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  };

  // Removal is unsupported: the INDEX temp exists and is retained, not unowned.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const noRemove = wrapper(base, {
      remove: undefined,
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return result;
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: noRemove });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.match(result.result.message, /removal is unsupported/);
      assert.equal(result.result.temporaryState, 'unsupported-removal');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
    }
    assert.ok(temporary !== null);
    assert.equal(await exists(temporary as unknown as string), true);
    assert.match(await readFile(temporary as unknown as string, 'utf8'), /2026-12-06/);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A partial object from a failed exclusive create is never cleaned and is
  // reported as an uncertain effect with unknown ownership, not as retained.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const partial = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'partial-index-object');
          throw new Error('injected partial INDEX create failure');
        }
        return base.createExclusive!(absolutePath, data);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: partial });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.match(result.result.message, /left untouched/);
      assert.equal(result.result.temporaryState, 'uncertain-effect');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.equal(result.result.providerError?.name, 'Error');
      assert.match(result.result.requiredAction ?? '', /A temporary object was observed/);
      assert.doesNotMatch(result.result.requiredAction ?? '', /already in their archive state/);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'partial-index-object');
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A generic create throw after the full expected content was written is still
  // an uncertain, unowned effect: no identity was returned to prove ownership.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const full = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, String(data));
          throw new Error('injected full INDEX create failure');
        }
        return base.createExclusive!(absolutePath, data);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: full });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'uncertain-effect');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.effects?.indexUpdated, false);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), `${preview.row}\n`);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A replacement installed between the generic create throw and observation is
  // unowned and untouched: no identity was recorded, so it is never removed.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const replaced = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'created-then-replaced');
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, 'replacement-after-create-throw');
          throw new Error('injected create failure with replacement');
        }
        return base.createExclusive!(absolutePath, data);
      },
      async lstat(absolutePath) {
        const stats = await base.lstat(absolutePath);
        // The replacement has no usable identity from this invocation.
        if (stats !== null && absolutePath === temporary) return { ...stats, identity: undefined };
        return stats;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: replaced });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'uncertain-effect');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.match(result.result.requiredAction ?? '', /ownership could not be proven/);
    }
    assert.ok(temporary !== null);
    assert.equal(
      await readFile(temporary as unknown as string, 'utf8'),
      'replacement-after-create-throw',
    );
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A failure before any object exists proves absence and reports no retention.
  {
    const { request, preview } = await setup();
    const sentinel = new Error('injected INDEX create failure before write');
    const beforeCreate = wrapper(base, {
      async createExclusive(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          throw sentinel;
        }
        return base.createExclusive!(absolutePath, '');
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: beforeCreate });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.match(result.result.message, /not observed/);
      assert.equal(result.result.temporaryState, 'absent');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.providerError?.name, 'Error');
      assert.equal(archiveFailureCauses(result.result).includes(sentinel), true);
    }
    const leftovers = (await readdir(path.dirname(preview.monthIndexPath)))
      .filter((name) => name.startsWith('.INDEX.'));
    assert.deepEqual(leftovers, []);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // Unsupported creation is observed: absence is reported only when the path
  // was observed absent, and no object is ever claimed as owned.
  {
    const { request, preview } = await setup();
    const noCreate = wrapper(base, { createExclusive: undefined });
    const result = await commitFromPreview(request, preview, {
      fileSystem: noCreate,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.temporaryState, 'not-created');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /cannot create files exclusively/);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
    }
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath)))
        .filter((name) => name.startsWith('.INDEX.')),
      [],
    );
    assert.equal(await exists(preview.monthIndexPath), false);
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }

  // Unsupported creation with a preexisting foreign object: the object is
  // observed present, never called ours, and never deleted.
  {
    const { request, preview } = await setup();
    let seeded: string | null = null;
    let seededOnce = false;
    const foreignBytes = 'preexisting-unsupported-index-object';
    const noCreateForeign = wrapper(base, {
      createExclusive: undefined,
      async lstat(absolutePath) {
        if (!seededOnce && path.basename(absolutePath).startsWith('.INDEX.')) {
          seededOnce = true;
          seeded = absolutePath;
          await base.writeFile(absolutePath, foreignBytes);
        }
        return base.lstat(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: noCreateForeign,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-owner');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /cannot create files exclusively/);
      assert.match(result.result.message, /left untouched/);
      assert.match(result.result.requiredAction ?? '', /A temporary object was observed/);
      assert.doesNotMatch(result.result.requiredAction ?? '', /could not be observed/);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
    }
    assert.ok(seeded !== null);
    assert.equal(await readFile(seeded as unknown as string, 'utf8'), foreignBytes);
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath)))
        .filter((name) => name.startsWith('.INDEX.')),
      [path.basename(seeded as unknown as string)],
    );
    assert.equal(await exists(preview.monthIndexPath), false);
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }

  // Unsupported creation with an unreadable path: presence stays unknown.
  {
    const { request, preview } = await setup();
    const noCreateUnreadable = wrapper(base, {
      createExclusive: undefined,
      async lstat(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          throw new Error('injected unsupported lstat failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: noCreateUnreadable,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'existence-unknown');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, null);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /cannot create files exclusively/);
      assert.match(result.result.message, /could not be observed/);
      assert.match(result.result.requiredAction ?? '', /could not be observed/);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
    }
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath)))
        .filter((name) => name.startsWith('.INDEX.')),
      [],
    );
    assert.equal(await exists(preview.monthIndexPath), false);
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }

  // EEXIST is observed, not assumed: an absent path, a foreign object and an
  // unreadable path are distinct, and this invocation never owns any of them.
  {
    // Path absent when observed.
    const { request, preview } = await setup();
    const eexistAbsent = wrapper(base, {
      async createExclusive(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          const error = new Error('injected exclusive conflict');
          (error as { code?: string }).code = 'EEXIST';
          throw error;
        }
        return base.createExclusive!(absolutePath, '');
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: eexistAbsent,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.temporaryState, 'absent');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.providerError?.code, 'EEXIST');
      assert.equal(result.result.message.includes(preview.sourcePath), false);
    }
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath)))
        .filter((name) => name.startsWith('.INDEX.')),
      [],
    );
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }
  {
    // A foreign object is present and preserved; the attempt owns nothing but
    // path presence is not collapsed into absence or retention.
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const eexistForeign = wrapper(base, {
      async createExclusive(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'foreign-index-object');
          const error = new Error('injected exclusive conflict');
          (error as { code?: string }).code = 'EEXIST';
          throw error;
        }
        return base.createExclusive!(absolutePath, '');
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: eexistForeign,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-owner');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.providerError?.code, 'EEXIST');
      assert.match(result.result.message, /left untouched/);
      assert.match(result.result.requiredAction ?? '', /A temporary object was observed/);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'foreign-index-object');
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath)))
        .filter((name) => name.startsWith('.INDEX.')),
      [path.basename(temporary as unknown as string)],
    );
    assert.equal(await exists(preview.monthIndexPath), false);
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }
  {
    // The path cannot be observed after EEXIST: presence and retention unknown.
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const eexistUnreadable = wrapper(base, {
      async createExclusive(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          const error = new Error('injected exclusive conflict');
          (error as { code?: string }).code = 'EEXIST';
          throw error;
        }
        return base.createExclusive!(absolutePath, '');
      },
      async lstat(absolutePath) {
        if (absolutePath === temporary) throw new Error('injected lstat failure');
        return base.lstat(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: eexistUnreadable,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'existence-unknown');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, null);
      assert.equal(result.result.providerError?.code, 'EEXIST');
      assert.match(result.result.requiredAction ?? '', /could not be observed/);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
    }
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath)))
        .filter((name) => name.startsWith('.INDEX.')),
      [],
    );
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }
});

test('journal cleanup failures stay typed at the transaction boundary', async () => {
  const base = createNodeArchiveFileSystem();

  // Initial journal write: publication fails and its temp cannot be removed.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    const faulty = wrapper(base, {
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
        return base.syncFile!(absolutePath);
      },
      async remove(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected cleanup failure');
        return base.remove!(absolutePath);
      },
    });
    const store = createFileArchiveJournalStore(faulty, root);
    const journal = new MemoryJournal();
    journal.load = (key) => store.load(key);
    journal.save = (record) => store.save(record);
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
      assert.match(result.result.message, /temporary object could not be removed/);
      assert.equal(result.result.journalFailure?.kind, 'temporary-unremoved');
      assert.equal(result.result.journalFailure?.temporaryRetained, true);
      assert.equal(result.result.journalFailure?.temporaryState, 'removal-failed');
    }
    assert.equal(await exists(preview.sourcePath), true);
    assert.equal(await exists(preview.destinationPath), false);
  }

  // Failure-journal write: the move fails, then the failed-record temp is retained.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    const healthy = createFileArchiveJournalStore(base, root);
    const faulty = createFileArchiveJournalStore(
      wrapper(base, {
        async rename(fromPath, toPath) {
          if (toPath.endsWith('.json')) throw new Error('injected journal publication failure');
          return base.rename(fromPath, toPath);
        },
        async remove(absolutePath) {
          if (absolutePath.endsWith('.json.tmp')) throw new Error('injected cleanup failure');
          return base.remove!(absolutePath);
        },
      }),
      root,
    );
    const journal = new MemoryJournal();
    journal.load = (key) => healthy.load(key);
    journal.save = (record) => (
      record.phase === 'failed' ? faulty.save(record) : healthy.save(record)
    );
    const moveFault = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === preview.destinationPath) throw new Error('injected move failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, preview, {
      journal,
      fileSystem: moveFault,
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.match(result.result.message, /failure journal record also could not be written/);
      assert.match(result.result.message, /temporary object could not be removed/);
      assert.equal(result.result.journalFailure?.kind, 'temporary-unremoved');
      assert.equal(result.result.journalFailure?.temporaryRetained, true);
      assert.equal(result.result.journalFailure?.temporaryState, 'removal-failed');
    }
    assert.equal(await exists(preview.sourcePath), true);
    assert.equal(await exists(preview.destinationPath), false);
  }
});

test('journal cleanup reports unsupported removal as a retained unremoved object, not unowned', async () => {
  const base = createNodeArchiveFileSystem();
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  let temporary: string | null = null;
  const noRemove = wrapper(base, {
    remove: undefined,
    async createExclusive(absolutePath, data) {
      const result = await base.createExclusive!(absolutePath, data);
      if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
      return result;
    },
    async syncFile(absolutePath) {
      if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
      return base.syncFile!(absolutePath);
    },
  });
  const store = createFileArchiveJournalStore(noRemove, root);
  const journal = new MemoryJournal();
  journal.load = (key) => store.load(key);
  journal.save = (record) => store.save(record);
  const result = await commitFromPreview(request, preview, { journal });
  assert.equal(result.result.ok, false);
  if (!result.result.ok) {
    assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
    assert.match(result.result.message, /removal is unsupported/);
    assert.equal(result.result.journalFailure?.kind, 'temporary-unremoved');
    assert.equal(result.result.journalFailure?.temporaryRetained, true);
    assert.equal(result.result.journalFailure?.temporaryState, 'unsupported-removal');
    assert.doesNotMatch(result.result.message, /ownership could not be proven/);
  }
  assert.ok(temporary !== null);
  assert.equal(await exists(temporary as unknown as string), true);
  assert.match(await readFile(temporary as unknown as string, 'utf8'), /"phase": "prepared"/);
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);
});

test('failure-journal unsupported removal retains its temp and reports typed detail', async () => {
  const base = createNodeArchiveFileSystem();
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const journalDirectory = path.join(root, 'archive', '.journal');
  const healthy = createFileArchiveJournalStore(base, root);
  const temporaryPaths: string[] = [];
  const faulty = createFileArchiveJournalStore(
    wrapper(base, {
      remove: undefined,
      async createExclusive(absolutePath, data) {
        const result = await base.createExclusive!(absolutePath, data);
        if (absolutePath.endsWith('.json.tmp')) temporaryPaths.push(absolutePath);
        return result;
      },
      async rename(fromPath, toPath) {
        if (toPath.startsWith(journalDirectory) && toPath.endsWith('.json')) {
          throw new Error('injected journal publication failure');
        }
        return base.rename(fromPath, toPath);
      },
    }),
    root,
  );
  const journal = new MemoryJournal();
  journal.load = (key) => healthy.load(key);
  journal.save = (record) => (
    record.phase === 'failed' ? faulty.save(record) : healthy.save(record)
  );
  const moveFault = wrapper(base, {
    async rename(fromPath, toPath) {
      if (toPath === preview.destinationPath) throw new Error('injected move failure');
      return base.rename(fromPath, toPath);
    },
  });
  const result = await commitFromPreview(request, preview, {
    journal,
    fileSystem: moveFault,
  });
  assert.equal(result.result.ok, false);
  if (!result.result.ok) {
    assert.equal(result.result.code, 'WRITE_FAILED');
    assert.match(result.result.message, /failure journal record also could not be written/);
    assert.match(result.result.message, /removal is unsupported/);
    assert.equal(result.result.journalFailure?.kind, 'temporary-unremoved');
    assert.equal(result.result.journalFailure?.temporaryRetained, true);
    assert.equal(result.result.journalFailure?.temporaryState, 'unsupported-removal');
  }
  assert.equal(temporaryPaths.length, 1);
  const retained = temporaryPaths[0];
  assert.equal(await exists(retained), true);
  assert.match(await readFile(retained, 'utf8'), /"phase": "failed"/);
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);
});

test('journal creation failures model unknown existence instead of assuming retention', async () => {
  const base = createNodeArchiveFileSystem();
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const record = journalRecordFor(preview, 'prepared');
  const journalDirectory = path.join(root, 'archive', '.journal');
  const assertNoJournalPublished = async (
    rootPath: string,
    key: string,
    entries: readonly string[],
  ): Promise<void> => {
    const directory = path.join(rootPath, 'archive', '.journal');
    const destination = path.join(directory, `${key}.json`);
    assert.equal(await exists(destination), false);
    assert.deepEqual(await readdir(directory), [...entries]);
  };

  // A failed exclusive write can leave a partial object. It is never cleaned and
  // must be reported with unknown ownership and observed path presence, never as
  // an owned-retained object.
  let partialPath: string | null = null;
  const partialError = new Error('injected partial create failure');
  const partial = wrapper(base, {
    async createExclusive(absolutePath, data) {
      if (absolutePath.endsWith('.json.tmp')) {
        partialPath = absolutePath;
        await base.writeFile(absolutePath, 'partial-journal-object');
        throw partialError;
      }
      return base.createExclusive!(absolutePath, data);
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(partial, root).save(record),
    (error: unknown) => {
      assert.ok(error instanceof ArchiveJournalStoreError);
      assert.equal(error.code, 'temporary-unowned');
      assert.equal(error.temporaryRetained, null);
      assert.equal(error.temporaryState, 'uncertain-effect');
      assert.equal(error.temporaryPathPresent, true);
      assert.equal(error.providerError?.name, 'Error');
      assert.equal(error.causes.includes(partialError), true);
      assert.match(error.message, /left untouched/);
      return true;
    },
  );
  assert.ok(partialPath !== null);
  assert.equal(await readFile(partialPath as unknown as string, 'utf8'), 'partial-journal-object');
  assert.deepEqual(
    (await readdir(journalDirectory)).filter((name) => name.endsWith('.json.tmp')),
    [path.basename(partialPath as unknown as string)],
  );

  // Unsupported exclusive creation is observed, not assumed: absence is
  // reported only when the path was observed absent.
  {
    const rootNoCreate = await tempRoot();
    await writeActive(rootNoCreate, BASE_ITEM);
    const previewNoCreate = expectPreview(
      await buildArchivePreview(previewRequest(rootNoCreate, BASE_ITEM)),
    );
    const recordNoCreate = journalRecordFor(previewNoCreate, 'prepared');
    const noCreate = wrapper(base, { createExclusive: undefined });
    assert.equal(
      await exists(
        path.join(rootNoCreate, 'archive', '.journal', `${recordNoCreate.idempotencyKey}.json`),
      ),
      false,
    );
    await assert.rejects(
      createFileArchiveJournalStore(noCreate, rootNoCreate).save(recordNoCreate),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'journal-unavailable');
        assert.equal(error.temporaryRetained, false);
        assert.equal(error.temporaryState, 'not-created');
        assert.equal(error.temporaryPathPresent, false);
        assert.match(error.message, /cannot create files exclusively/);
        assert.equal(error.message.includes(rootNoCreate), false);
        return true;
      },
    );
    await assertNoJournalPublished(rootNoCreate, recordNoCreate.idempotencyKey, []);
  }

  // Unsupported creation with a preexisting foreign object keeps the observed
  // presence and never claims or deletes the object.
  {
    const rootNoCreateForeign = await tempRoot();
    await writeActive(rootNoCreateForeign, BASE_ITEM);
    const previewNoCreateForeign = expectPreview(
      await buildArchivePreview(previewRequest(rootNoCreateForeign, BASE_ITEM)),
    );
    const recordNoCreateForeign = journalRecordFor(previewNoCreateForeign, 'prepared');
    let seeded: string | null = null;
    let seededOnce = false;
    const foreignBytes = 'preexisting-unsupported-journal-object';
    const noCreateForeign = wrapper(base, {
      createExclusive: undefined,
      async lstat(absolutePath) {
        if (!seededOnce && absolutePath.endsWith('.json.tmp')) {
          seededOnce = true;
          seeded = absolutePath;
          await base.writeFile(absolutePath, foreignBytes);
        }
        return base.lstat(absolutePath);
      },
    });
    assert.equal(
      await exists(
        path.join(
          rootNoCreateForeign,
          'archive',
          '.journal',
          `${recordNoCreateForeign.idempotencyKey}.json`,
        ),
      ),
      false,
    );
    await assert.rejects(
      createFileArchiveJournalStore(noCreateForeign, rootNoCreateForeign).save(recordNoCreateForeign),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-retention-unknown');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'unproven-owner');
        assert.equal(error.temporaryPathPresent, true);
        assert.match(error.message, /cannot create files exclusively/);
        assert.match(error.message, /left untouched/);
        assert.equal(error.message.includes(rootNoCreateForeign), false);
        return true;
      },
    );
    assert.ok(seeded !== null);
    assert.equal(await readFile(seeded as unknown as string, 'utf8'), foreignBytes);
    await assertNoJournalPublished(rootNoCreateForeign, recordNoCreateForeign.idempotencyKey, [
      path.basename(seeded as unknown as string),
    ]);
  }

  // Unsupported creation with an unreadable path keeps presence unknown.
  {
    const rootNoCreateUnreadable = await tempRoot();
    await writeActive(rootNoCreateUnreadable, BASE_ITEM);
    const previewNoCreateUnreadable = expectPreview(
      await buildArchivePreview(previewRequest(rootNoCreateUnreadable, BASE_ITEM)),
    );
    const recordNoCreateUnreadable = journalRecordFor(previewNoCreateUnreadable, 'prepared');
    const noCreateUnreadable = wrapper(base, {
      createExclusive: undefined,
      async lstat(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          throw new Error('injected unsupported lstat failure');
        }
        return base.lstat(absolutePath);
      },
    });
    assert.equal(
      await exists(
        path.join(
          rootNoCreateUnreadable,
          'archive',
          '.journal',
          `${recordNoCreateUnreadable.idempotencyKey}.json`,
        ),
      ),
      false,
    );
    await assert.rejects(
      createFileArchiveJournalStore(noCreateUnreadable, rootNoCreateUnreadable).save(
        recordNoCreateUnreadable,
      ),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-retention-unknown');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'existence-unknown');
        assert.equal(error.temporaryPathPresent, null);
        assert.match(error.message, /cannot create files exclusively/);
        assert.match(error.message, /could not be observed/);
        assert.equal(error.message.includes(rootNoCreateUnreadable), false);
        return true;
      },
    );
    await assertNoJournalPublished(rootNoCreateUnreadable, recordNoCreateUnreadable.idempotencyKey, []);
  }

  // A replacement installed between the create throw and observation is not
  // ours: unknown ownership, path present, and the replacement is preserved.
  {
    let temporary: string | null = null;
    const replacementBytes = 'replacement-journal-object';
    const replaced = wrapper(base, {
      async createExclusive(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'created-journal-object');
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, replacementBytes);
          throw new Error('injected create failure with replacement');
        }
        return base.createExclusive!(absolutePath, '');
      },
    });
    await assert.rejects(
      createFileArchiveJournalStore(replaced, root).save(record),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-unowned');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'uncertain-effect');
        assert.equal(error.temporaryPathPresent, true);
        return true;
      },
    );
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), replacementBytes);
  }

  // A failure before any object exists reports no retention.
  const rootBefore = await tempRoot();
  await writeActive(rootBefore, BASE_ITEM);
  const requestBefore = previewRequest(rootBefore, BASE_ITEM);
  const previewBefore = expectPreview(await buildArchivePreview(requestBefore));
  const recordBefore = journalRecordFor(previewBefore, 'prepared');
  const journalDirectoryBefore = path.join(rootBefore, 'archive', '.journal');
  const beforeCreate = wrapper(base, {
    async createExclusive(absolutePath) {
      if (absolutePath.endsWith('.json.tmp')) throw new Error('injected create failure before write');
      return base.createExclusive!(absolutePath, '');
    },
  });
  await assert.rejects(
    createFileArchiveJournalStore(beforeCreate, rootBefore).save(recordBefore),
    (error: unknown) => {
      assert.ok(error instanceof ArchiveJournalStoreError);
      assert.equal(error.code, 'journal-unavailable');
      assert.equal(error.temporaryRetained, false);
      assert.equal(error.temporaryState, 'absent');
      assert.equal(error.temporaryPathPresent, false);
      assert.match(error.message, /not observed/);
      return true;
    },
  );
  assert.deepEqual(
    (await readdir(journalDirectoryBefore)).filter((name) => name.endsWith('.json.tmp')),
    [],
  );

  // EEXIST is observed: absent path, foreign object, and unreadable path stay
  // distinct and are never claimed as this invocation's retained object.
  {
    const rootEexistAbsent = await tempRoot();
    await writeActive(rootEexistAbsent, BASE_ITEM);
    const previewEexistAbsent = expectPreview(
      await buildArchivePreview(previewRequest(rootEexistAbsent, BASE_ITEM)),
    );
    const recordEexistAbsent = journalRecordFor(previewEexistAbsent, 'prepared');
    const eexistAbsent = wrapper(base, {
      async createExclusive(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          const error = new Error('injected journal exclusive conflict');
          (error as { code?: string }).code = 'EEXIST';
          throw error;
        }
        return base.createExclusive!(absolutePath, '');
      },
    });
    assert.equal(
      await exists(
        path.join(rootEexistAbsent, 'archive', '.journal', `${recordEexistAbsent.idempotencyKey}.json`),
      ),
      false,
    );
    await assert.rejects(
      createFileArchiveJournalStore(eexistAbsent, rootEexistAbsent).save(recordEexistAbsent),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'journal-unavailable');
        assert.equal(error.temporaryRetained, false);
        assert.equal(error.temporaryState, 'absent');
        assert.equal(error.temporaryPathPresent, false);
        assert.equal(error.providerError?.code, 'EEXIST');
        assert.equal(error.message.includes(rootEexistAbsent), false);
        return true;
      },
    );
    await assertNoJournalPublished(rootEexistAbsent, recordEexistAbsent.idempotencyKey, []);
  }
  {
    const rootEexistForeign = await tempRoot();
    await writeActive(rootEexistForeign, BASE_ITEM);
    const previewEexistForeign = expectPreview(
      await buildArchivePreview(previewRequest(rootEexistForeign, BASE_ITEM)),
    );
    const recordEexistForeign = journalRecordFor(previewEexistForeign, 'prepared');
    let temporary: string | null = null;
    const eexistForeign = wrapper(base, {
      async createExclusive(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'foreign-journal-object');
          const error = new Error('injected journal exclusive conflict');
          (error as { code?: string }).code = 'EEXIST';
          throw error;
        }
        return base.createExclusive!(absolutePath, '');
      },
    });
    assert.equal(
      await exists(
        path.join(rootEexistForeign, 'archive', '.journal', `${recordEexistForeign.idempotencyKey}.json`),
      ),
      false,
    );
    await assert.rejects(
      createFileArchiveJournalStore(eexistForeign, rootEexistForeign).save(recordEexistForeign),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-unowned');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'unproven-owner');
        assert.equal(error.temporaryPathPresent, true);
        assert.equal(error.providerError?.code, 'EEXIST');
        assert.match(error.message, /left untouched/);
        assert.equal(error.message.includes(rootEexistForeign), false);
        return true;
      },
    );
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'foreign-journal-object');
    await assertNoJournalPublished(rootEexistForeign, recordEexistForeign.idempotencyKey, [
      path.basename(temporary as unknown as string),
    ]);
  }
  {
    const rootEexistUnreadable = await tempRoot();
    await writeActive(rootEexistUnreadable, BASE_ITEM);
    const previewEexistUnreadable = expectPreview(
      await buildArchivePreview(previewRequest(rootEexistUnreadable, BASE_ITEM)),
    );
    const recordEexistUnreadable = journalRecordFor(previewEexistUnreadable, 'prepared');
    let temporary: string | null = null;
    const eexistUnreadable = wrapper(base, {
      async createExclusive(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          temporary = absolutePath;
          const error = new Error('injected journal exclusive conflict');
          (error as { code?: string }).code = 'EEXIST';
          throw error;
        }
        return base.createExclusive!(absolutePath, '');
      },
      async lstat(absolutePath) {
        if (absolutePath === temporary) throw new Error('injected lstat failure');
        return base.lstat(absolutePath);
      },
    });
    assert.equal(
      await exists(
        path.join(
          rootEexistUnreadable,
          'archive',
          '.journal',
          `${recordEexistUnreadable.idempotencyKey}.json`,
        ),
      ),
      false,
    );
    await assert.rejects(
      createFileArchiveJournalStore(eexistUnreadable, rootEexistUnreadable).save(
        recordEexistUnreadable,
      ),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.code, 'temporary-retention-unknown');
        assert.equal(error.temporaryRetained, null);
        assert.equal(error.temporaryState, 'existence-unknown');
        assert.equal(error.temporaryPathPresent, null);
        assert.equal(error.providerError?.code, 'EEXIST');
        assert.match(error.message, /could not be read back/);
        assert.equal(error.message.includes(rootEexistUnreadable), false);
        return true;
      },
    );
    await assertNoJournalPublished(rootEexistUnreadable, recordEexistUnreadable.idempotencyKey, []);
  }

  // Publication and cleanup errors stay available internally; the thrown
  // message never contains a path or provider message.
  {
    const sentinelRoot = await tempRoot();
    await writeActive(sentinelRoot, BASE_ITEM);
    const sentinelPreview = expectPreview(
      await buildArchivePreview(previewRequest(sentinelRoot, BASE_ITEM)),
    );
    const sentinelRecord = journalRecordFor(sentinelPreview, 'prepared');
    const publicationSentinel = new Error('sentinel journal publication secret');
    const cleanupSentinel = new Error('sentinel journal cleanup secret');
    let temporary: string | null = null;
    const sentinelStore = createFileArchiveJournalStore(
      wrapper(base, {
        async createExclusive(absolutePath, data) {
          const result = await base.createExclusive!(absolutePath, data);
          if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
          return result;
        },
        async syncFile(absolutePath) {
          if (absolutePath.endsWith('.json.tmp')) throw publicationSentinel;
          return base.syncFile!(absolutePath);
        },
        async remove(absolutePath) {
          if (absolutePath.endsWith('.json.tmp')) throw cleanupSentinel;
          return base.remove!(absolutePath);
        },
      }),
      sentinelRoot,
    );
    await assert.rejects(
      sentinelStore.save(sentinelRecord),
      (error: unknown) => {
        assert.ok(error instanceof ArchiveJournalStoreError);
        assert.equal(error.causes[0], publicationSentinel);
        assert.equal(error.causes.includes(cleanupSentinel), true);
        assert.deepEqual(error.providerError, { name: 'Error', code: null });
        assert.equal(error.code, 'temporary-unremoved');
        assert.equal(error.temporaryRetained, true);
        assert.equal(error.temporaryState, 'removal-failed');
        assert.equal(error.temporaryPathPresent, true);
        assert.equal(error.message.includes(sentinelRoot), false);
        assert.equal(error.message.includes(publicationSentinel.message), false);
        assert.equal(error.message.includes(cleanupSentinel.message), false);
        return true;
      },
    );
    assert.ok(temporary !== null);
    assert.equal(
      await readFile(temporary as unknown as string, 'utf8'),
      `${JSON.stringify(sentinelRecord, null, 2)}\n`,
    );
  }
});

test('journal failure outcomes distinguish absent, unreadable and retention-unknown cleanup', async () => {
  const base = createNodeArchiveFileSystem();
  const journalDirectoryOf = (root: string): string => path.join(root, 'archive', '.journal');
  const transaction = async (
    overrides: Partial<ArchiveFileSystem>,
  ): Promise<{
    root: string;
    preview: ArchivePreview;
    result: ArchiveCommitResult;
    temporary: () => string | null;
    journalFile: string;
    journalPresentBefore: boolean;
  }> => {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    const journalFile = path.join(journalDirectoryOf(root), `${preview.idempotencyKey}.json`);
    const journalPresentBefore = await exists(journalFile);
    let temporary: string | null = null;
    const store = createFileArchiveJournalStore(
      wrapper(base, {
        async createExclusive(absolutePath, data) {
          if (absolutePath.endsWith('.json.tmp')) temporary = absolutePath;
          return overrides.createExclusive === undefined
            ? base.createExclusive!(absolutePath, data)
            : overrides.createExclusive(absolutePath, data);
        },
        ...overrides,
      }),
      root,
    );
    const journal = new MemoryJournal();
    journal.load = (key) => store.load(key);
    journal.save = (record) => store.save(record);
    const result = await commitFromPreview(request, preview, { journal });
    return {
      root,
      preview,
      result: result.result,
      temporary: () => temporary,
      journalFile,
      journalPresentBefore,
    };
  };

  // Unknown lstat after a partial exclusive create: retention is unknown, not true.
  {
    let temporary: string | null = null;
    const outcome = await transaction({
      async createExclusive(absolutePath, data) {
        temporary = absolutePath;
        await base.writeFile(absolutePath, 'partial-journal-object');
        throw new Error('injected partial create failure');
      },
      async lstat(absolutePath) {
        if (absolutePath === temporary) throw new Error('injected lstat failure');
        return base.lstat(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, null);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'existence-unknown');
      assert.match(outcome.result.message, /unknown/);
    }
    const temporaryPath = temporary as unknown as string;
    assert.deepEqual(
      await readdir(journalDirectoryOf(outcome.root)),
      [path.basename(temporaryPath)],
    );
    assert.equal(await readFile(temporaryPath, 'utf8'), 'partial-journal-object');
    assert.equal(outcome.result.message.includes(outcome.root), false);
    assert.equal(outcome.result.message.includes(path.basename(temporaryPath)), false);
    assert.equal(await exists(outcome.preview.sourcePath), true);
    assert.equal(await exists(outcome.preview.destinationPath), false);
  }

  // Already absent after a publication failure: reported absent, not retained.
  {
    const outcome = await transaction({
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          await base.remove!(absolutePath);
          throw new Error('injected publication failure');
        }
        return base.syncFile!(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, false);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'absent');
      assert.match(outcome.result.message, /reported absent/);
    }
    assert.deepEqual(await readdir(journalDirectoryOf(outcome.root)), []);
    assert.equal(await exists(outcome.preview.sourcePath), true);
    assert.equal(await exists(outcome.preview.destinationPath), false);
  }

  // remove() unlinks and then throws: absence is observed but removal is not proven.
  {
    const outcome = await transaction({
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
        return base.syncFile!(absolutePath);
      },
      async remove(absolutePath) {
        await base.remove!(absolutePath);
        throw new Error('injected remove failure after unlink');
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, false);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'absent');
      assert.match(outcome.result.message, /reported absent without proof of removal/);
    }
    assert.deepEqual(await readdir(journalDirectoryOf(outcome.root)), []);
  }

  // The journal rename published the record and then threw: temp absent, record kept.
  {
    const outcome = await transaction({
      async rename(fromPath, toPath) {
        await base.rename(fromPath, toPath);
        if (toPath.endsWith('.json')) {
          throw new Error('injected failure after journal publication');
        }
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, false);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'absent');
      assert.match(outcome.result.message, /reported absent/);
    }
    assert.deepEqual(
      await readdir(journalDirectoryOf(outcome.root)),
      [`${outcome.preview.idempotencyKey}.json`],
    );
    const published = JSON.parse(
      await readFile(
        path.join(journalDirectoryOf(outcome.root), `${outcome.preview.idempotencyKey}.json`),
        'utf8',
      ),
    ) as { phase: string };
    assert.equal(published.phase, 'prepared');
  }

  // Post-remove lstat failure: unknown, never retained.
  {
    let failObservation = false;
    const outcome = await transaction({
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
        return base.syncFile!(absolutePath);
      },
      async remove(absolutePath) {
        await base.remove!(absolutePath);
        failObservation = true;
      },
      async lstat(absolutePath) {
        if (failObservation && absolutePath.endsWith('.json.tmp')) {
          throw new Error('injected post-remove lstat failure');
        }
        return base.lstat(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, null);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'existence-unknown');
      assert.match(outcome.result.message, /unknown/);
    }
    assert.deepEqual(await readdir(journalDirectoryOf(outcome.root)), []);
  }

  // A foreign object replaces the owned temporary between the pre-remove
  // ownership check and the post-remove observation: known presence is kept,
  // ownership is unproven, exact replacement bytes remain, and the injected
  // remove error is preserved.
  {
    const replacementBytes = 'post-remove-replacement-journal-object';
    const removeSentinel = new Error('injected remove failure after replacement');
    const outcome = await transaction({
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
        return base.syncFile!(absolutePath);
      },
      async remove(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, replacementBytes);
          throw removeSentinel;
        }
        return base.remove!(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, null);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'unproven-owner');
      assert.equal(outcome.result.journalFailure?.temporaryPathPresent, true);
      assert.match(outcome.result.message, /observed at the temporary path/);
      assert.match(outcome.result.message, /ownership could not be proven/);
      assert.equal(archiveFailureCauses(outcome.result).includes(removeSentinel), true);
      assert.equal(outcome.result.message.includes(outcome.root), false);
    }
    const temporaryPath = outcome.temporary() as unknown as string;
    assert.equal(await readFile(temporaryPath, 'utf8'), replacementBytes);
    assert.deepEqual(
      await readdir(journalDirectoryOf(outcome.root)),
      [path.basename(temporaryPath)],
    );
    assert.equal(outcome.result.message.includes(path.basename(temporaryPath)), false);
    assert.equal(await exists(outcome.preview.sourcePath), true);
    assert.equal(await exists(outcome.preview.destinationPath), false);
    assert.equal(outcome.journalPresentBefore, false);
    assert.equal(await exists(outcome.journalFile), false);
  }

  // The same foreign replacement, but remove returns normally instead of
  // throwing: known presence and unproven ownership are preserved, the
  // replacement is never deleted, and no failure journal record is published.
  {
    const replacementBytes = 'post-remove-replacement-journal-object-nonthrowing';
    const outcome = await transaction({
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
        return base.syncFile!(absolutePath);
      },
      async remove(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, replacementBytes);
          return;
        }
        return base.remove!(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(outcome.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, null);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'unproven-owner');
      assert.equal(outcome.result.journalFailure?.temporaryPathPresent, true);
      assert.match(outcome.result.message, /observed at the temporary path/);
      assert.match(outcome.result.message, /ownership could not be proven/);
      assert.equal(outcome.result.message.includes(outcome.root), false);
    }
    const temporaryPath = outcome.temporary() as unknown as string;
    assert.equal(await readFile(temporaryPath, 'utf8'), replacementBytes);
    assert.deepEqual(
      await readdir(journalDirectoryOf(outcome.root)),
      [path.basename(temporaryPath)],
    );
    assert.equal(outcome.result.message.includes(path.basename(temporaryPath)), false);
    assert.equal(await exists(outcome.preview.sourcePath), true);
    assert.equal(await exists(outcome.preview.destinationPath), false);
    assert.equal(outcome.journalPresentBefore, false);
    assert.equal(await exists(outcome.journalFile), false);
  }
  {
    const outcome = await transaction({
      remove: undefined,
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) throw new Error('injected publication failure');
        return base.syncFile!(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.journalFailure?.kind, 'temporary-unremoved');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, true);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'unsupported-removal');
      assert.match(outcome.result.message, /removal is unsupported/);
    }
    assert.equal(await exists(outcome.temporary() as unknown as string), true);
  }

  // Unsupported removal with an unreadable path: unknown retention.
  {
    let failObservation = false;
    const outcome = await transaction({
      remove: undefined,
      async syncFile(absolutePath) {
        if (absolutePath.endsWith('.json.tmp')) {
          failObservation = true;
          throw new Error('injected publication failure');
        }
        return base.syncFile!(absolutePath);
      },
      async lstat(absolutePath) {
        if (failObservation && absolutePath.endsWith('.json.tmp')) {
          throw new Error('injected cleanup lstat failure');
        }
        return base.lstat(absolutePath);
      },
    });
    assert.equal(outcome.result.ok, false);
    if (!outcome.result.ok) {
      assert.equal(outcome.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(outcome.result.journalFailure?.temporaryRetained, null);
      assert.equal(outcome.result.journalFailure?.temporaryState, 'existence-unknown');
      assert.match(outcome.result.message, /unknown/);
    }
    assert.equal(await exists(outcome.temporary() as unknown as string), true);
  }

  // A generic store failure after an effect is uncertainty, not "not-created".
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    const marker = path.join(root, 'generic-store-effect.txt');
    const journal = new MemoryJournal();
    const save = journal.save.bind(journal);
    journal.save = async (record) => {
      await save(record);
      if (record.phase === 'moving') {
        await writeFile(marker, 'written-before-throw', 'utf8');
        throw new Error('injected generic store failure after an effect');
      }
    };
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(result.result.journalFailure?.temporaryRetained, null);
      assert.equal(result.result.journalFailure?.temporaryState, 'existence-unknown');
      assert.notEqual(result.result.journalFailure?.temporaryState, 'not-created');
    }
    assert.equal(await readFile(marker, 'utf8'), 'written-before-throw');
    assert.equal(await exists(preview.sourcePath), true);
    assert.equal(await exists(preview.destinationPath), false);
  }
});

test('INDEX failure outcomes distinguish absent, unreadable, removal and publication observation', async () => {
  const base = createNodeArchiveFileSystem();
  const setup = async (): Promise<{
    root: string;
    request: ArchivePreviewRequest;
    preview: ArchivePreview;
  }> => {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    return { root, request, preview };
  };
  const leftovers = async (preview: ArchivePreview): Promise<string[]> => (
    await readdir(path.dirname(preview.monthIndexPath))
  ).filter((name) => name.startsWith('.INDEX.'));
  const fileJournal = (root: string): MemoryJournal => {
    const store = createFileArchiveJournalStore(base, root);
    const journal = new MemoryJournal();
    journal.load = (key) => store.load(key);
    journal.save = (record) => store.save(record);
    return journal;
  };
  const assertFailedJournal = async (root: string, preview: ArchivePreview): Promise<void> => {
    const directory = path.join(root, 'archive', '.journal');
    const file = path.join(directory, `${preview.idempotencyKey}.json`);
    const text = await readFile(file, 'utf8');
    const record = JSON.parse(text) as ArchiveJournalRecord;
    assert.equal(`${JSON.stringify(record, null, 2)}\n`, text);
    assert.deepEqual(await readdir(directory), [`${preview.idempotencyKey}.json`]);
    assert.equal(record.phase, 'failed');
    assert.equal(record.lastError, 'index-write');
    assert.equal(record.idempotencyKey, preview.idempotencyKey);
    assert.equal(record.previewDigest, preview.previewDigest);
    assert.equal(record.itemId, preview.item.itemId);
    assert.equal(record.itemNumber, preview.item.itemNumber);
    assert.equal(record.itemVersion, preview.itemVersion);
    assert.equal(record.sourcePath, preview.sourcePath);
    assert.equal(record.destinationPath, preview.destinationPath);
    assert.equal(record.month, preview.month);
    assert.equal(record.indexPath, preview.monthIndexPath);
    assert.equal(record.row, preview.row);
    assert.deepEqual(record.inventory, preview.inventory);
    assert.match(record.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  };

  // Unknown lstat after a partial INDEX create: retention is unknown, not true.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const partial = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'partial-index-object');
          throw new Error('injected partial INDEX create failure');
        }
        return base.createExclusive!(absolutePath, data);
      },
      async lstat(absolutePath) {
        if (absolutePath === temporary) throw new Error('injected lstat failure');
        return base.lstat(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: partial });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'existence-unknown');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, null);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /could not be read back/);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.requiredAction ?? '', /Whether a temporary INDEX object remains could not be observed/);
      assert.equal(result.result.message.includes(path.dirname(preview.monthIndexPath)), false);
    }
    assert.deepEqual(await leftovers(preview), [path.basename(temporary as unknown as string)]);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'partial-index-object');
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // Unsupported removal with the exact owned object present: retained.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const noRemove = wrapper(base, {
      remove: undefined,
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return base.createExclusive!(absolutePath, data);
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: noRemove });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.temporaryState, 'unsupported-removal');
      assert.equal(result.result.temporaryRetained, true);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /removal is unsupported/);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.deepEqual(await leftovers(preview), [path.basename(temporary as unknown as string)]);
    assert.equal(await exists(temporary as unknown as string), true);
  }

  // Unsupported removal with the path already absent: observed absent, no retention.
  {
    const { request, preview } = await setup();
    const noRemove = wrapper(base, {
      remove: undefined,
      async syncFile(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          await base.remove!(absolutePath);
          throw new Error('injected publication failure');
        }
        return base.syncFile!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: noRemove });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.temporaryState, 'absent');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /already absent/);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.deepEqual(await leftovers(preview), []);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // Unsupported removal with an unreadable path: unknown retention.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    let failObservation = false;
    const noRemove = wrapper(base, {
      remove: undefined,
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return base.createExclusive!(absolutePath, data);
      },
      async syncFile(absolutePath) {
        if (absolutePath === temporary) {
          failObservation = true;
          throw new Error('injected publication failure');
        }
        return base.syncFile!(absolutePath);
      },
      async lstat(absolutePath) {
        if (failObservation && absolutePath === temporary) {
          throw new Error('injected cleanup lstat failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: noRemove });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.temporaryState, 'existence-unknown');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, null);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /removal is unsupported/);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /Whether a temporary INDEX object remains could not be observed/);
    }
    assert.deepEqual(await leftovers(preview), [path.basename(temporary as unknown as string)]);
    assert.equal(await exists(temporary as unknown as string), true);
  }

  // remove() unlinks and then throws: absence is observed, removal is not proven.
  {
    const { request, preview } = await setup();
    const fault = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
      async remove(absolutePath) {
        await base.remove!(absolutePath);
        throw new Error('injected remove failure after unlink');
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: fault });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.temporaryState, 'absent');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /reported absent/);
      assert.equal(archiveFailureCauses(result.result).length >= 2, true);
    }
    assert.deepEqual(await leftovers(preview), []);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // Post-remove lstat failure: unknown, never retained.
  {
    const { request, preview } = await setup();
    let failObservation = false;
    const fault = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
      async remove(absolutePath) {
        await base.remove!(absolutePath);
        failObservation = true;
      },
      async lstat(absolutePath) {
        if (failObservation && path.basename(absolutePath).startsWith('.INDEX.')) {
          throw new Error('injected post-remove lstat failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: fault });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.temporaryState, 'existence-unknown');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, null);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /unknown whether it remains/);
      assert.match(result.result.effects?.requiredAction ?? '', /inspect the archive month and retry/);
    }
    assert.deepEqual(await leftovers(preview), []);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // A foreign object that replaces the owned temporary between the pre-remove
  // ownership check and the post-remove observation keeps its known presence:
  // ownership is unproven, the exact replacement bytes and entry remain, and the
  // injected remove error is preserved.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const replacementBytes = 'post-remove-replacement-index-object';
    const removeSentinel = new Error('injected remove failure after replacement');
    const fault = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return base.createExclusive!(absolutePath, data);
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
      async remove(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, replacementBytes);
          throw removeSentinel;
        }
        return base.remove!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: fault,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-owner');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /changed owner/);
      assert.match(result.result.message, /left untouched/);
      assert.match(result.result.requiredAction ?? '', /ownership could not be proven/);
      assert.doesNotMatch(result.result.requiredAction ?? '', /could not be observed/);
      assert.equal(archiveFailureCauses(result.result).includes(removeSentinel), true);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
      assert.equal(result.result.message.includes(preview.monthIndexPath), false);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), replacementBytes);
    assert.deepEqual(await leftovers(preview), [path.basename(temporary as unknown as string)]);
    assert.equal(await exists(preview.monthIndexPath), false);
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }

  // The same foreign replacement, but remove returns normally instead of
  // throwing: known presence and unproven ownership are preserved, the
  // replacement is never deleted, and the INDEX failure journal is still
  // persisted as a `failed`/`index-write` record.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const replacementBytes = 'post-remove-replacement-index-object-nonthrowing';
    const fault = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return base.createExclusive!(absolutePath, data);
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
      async remove(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          await base.remove!(absolutePath);
          await base.writeFile(absolutePath, replacementBytes);
          return;
        }
        return base.remove!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, {
      fileSystem: fault,
      journal: fileJournal(request.approvedJobsRoot),
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'RECOVERY_REQUIRED');
      assert.equal(result.result.temporaryState, 'unproven-owner');
      assert.equal(result.result.temporaryRetained, null);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /changed owner/);
      assert.match(result.result.message, /left untouched/);
      assert.match(result.result.requiredAction ?? '', /ownership could not be proven/);
      assert.doesNotMatch(result.result.requiredAction ?? '', /could not be observed/);
      assert.equal(result.result.message.includes(preview.sourcePath), false);
      assert.equal(result.result.message.includes(preview.monthIndexPath), false);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), replacementBytes);
    assert.deepEqual(await leftovers(preview), [path.basename(temporary as unknown as string)]);
    assert.equal(await exists(preview.monthIndexPath), false);
    await assertFailedJournal(request.approvedJobsRoot, preview);
  }

  // Ordinary remove failure with the exact owned object still present: retained.
  {
    const { request, preview } = await setup();
    let temporary: string | null = null;
    const fault = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) temporary = absolutePath;
        return base.createExclusive!(absolutePath, data);
      },
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
      async remove(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          throw new Error('injected remove failure');
        }
        return base.remove!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: fault });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.temporaryState, 'removal-failed');
      assert.equal(result.result.temporaryRetained, true);
      assert.equal(result.result.temporaryPathPresent, true);
      assert.equal(result.result.indexPublication, 'not-published');
      assert.match(result.result.message, /could not be removed/);
      assert.match(result.result.message, /observed to remain/);
      assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.deepEqual(await leftovers(preview), [path.basename(temporary as unknown as string)]);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), `${preview.row}\n`);
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // The rename published the INDEX and then threw: observe the published content.
  {
    const { request, preview } = await setup();
    const fault = wrapper(base, {
      async rename(fromPath, toPath) {
        await base.rename(fromPath, toPath);
        if (toPath === preview.monthIndexPath) {
          throw new Error('injected failure after successful publication');
        }
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: fault });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.temporaryState, 'absent');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.indexPublication, 'verified');
      assert.match(result.result.message, /expected content was observed/);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, true);
      assert.equal(result.result.effects?.indexExists, true);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /published with the expected content/);
      assert.doesNotMatch(result.result.effects?.requiredAction ?? '', /could not be verified/);
    }
    assert.deepEqual(await leftovers(preview), []);
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
  }

  // An existing but mismatching INDEX remains untouched when the rewrite fails
  // before publication; the result distinguishes mismatch from absence.
  {
    const { request, preview } = await setup();
    await mkdir(path.dirname(preview.monthIndexPath), { recursive: true });
    await writeFile(preview.monthIndexPath, 'stale-index-bytes\n', 'utf8');
    const freshPreview = expectPreview(await buildArchivePreview(request));
    const publicationSentinel = new Error('injected index publication sentinel');
    const fault = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === freshPreview.monthIndexPath) throw publicationSentinel;
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(request, freshPreview, { fileSystem: fault });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.indexPublication, 'mismatched');
      assert.equal(result.result.temporaryState, 'removed');
      assert.equal(result.result.temporaryRetained, false);
      assert.equal(result.result.temporaryPathPresent, false);
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, true);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /content does not match the rebuilt archive INDEX/);
      assert.equal(result.result.effects?.requiredAction.includes('missing'), false);
      assert.equal(archiveFailureCauses(result.result).includes(publicationSentinel), true);
      assert.equal(result.result.providerError?.name, 'Error');
      assert.equal(JSON.stringify(result.result).includes(publicationSentinel.message), false);
    }
    assert.equal(await readFile(freshPreview.monthIndexPath, 'utf8'), 'stale-index-bytes\n');
    assert.deepEqual(await leftovers(freshPreview), []);
  }

  // Original publication and cleanup errors are preserved internally while the
  // public payload stays bounded and path-free.
  {
    const { request, preview } = await setup();
    const publicationSentinel = new Error('sentinel publication failure with secret payload');
    (publicationSentinel as { code?: string }).code = 'EACCES';
    const cleanupSentinel = new Error('sentinel cleanup failure with secret payload');
    const fault = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw publicationSentinel;
        return base.rename(fromPath, toPath);
      },
      async remove(absolutePath) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) throw cleanupSentinel;
        return base.remove!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: fault });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      const causes = archiveFailureCauses(result.result);
      assert.equal(causes[0], publicationSentinel);
      assert.equal(causes.includes(cleanupSentinel), true);
      assert.equal(archiveFailureCause(result.result), publicationSentinel);
      assert.deepEqual(result.result.providerError, { name: 'Error', code: 'EACCES' });
      assert.equal(result.result.temporaryState, 'removal-failed');
      assert.equal(result.result.temporaryRetained, true);
      assert.equal(result.result.temporaryPathPresent, true);
      const serialized = JSON.stringify(result.result);
      assert.equal(serialized.includes(publicationSentinel.message), false);
      assert.equal(serialized.includes(cleanupSentinel.message), false);
      assert.equal(serialized.includes(request.approvedJobsRoot), false);
      assert.equal(result.result.message.includes(request.approvedJobsRoot), false);
      assert.deepEqual(Object.keys(result.result.providerError ?? {}).sort(), ['code', 'name']);
    }
    assert.equal(await exists(preview.monthIndexPath), false);
  }
});

test('an existing journal record is bound to the identity loaded before save', async () => {
  const base = createNodeArchiveFileSystem();
  const root = await tempRoot();
  const key = 'f'.repeat(64);
  const journalFile = path.join(root, 'archive', '.journal', `${key}.json`);
  let journalIdentity = 'dev:1';
  const tracked = wrapper(base, {
    async lstat(absolutePath) {
      const stats = await base.lstat(absolutePath);
      if (stats !== null && absolutePath === journalFile) {
        return { ...stats, identity: journalIdentity };
      }
      return stats;
    },
  });
  const store = createFileArchiveJournalStore(tracked, root);
  const firstRecord = {
    schemaVersion: 1,
    idempotencyKey: key,
    previewDigest: 'a'.repeat(64),
    itemId: 'item-190',
    itemNumber: 190,
    itemVersion: 'v1',
    sourcePath: path.join(root, 'active', 'item-190-oabc-redesign'),
    destinationPath: path.join(root, 'archive', '2026-12', 'item-190-oabc-redesign'),
    month: '2026-12',
    indexPath: path.join(root, 'archive', '2026-12', 'INDEX.md'),
    row: 'row',
    inventory: [],
    phase: 'prepared',
    updatedAt: '2026-12-07T00:00:00.000Z',
  } as ArchiveJournalRecord;
  await store.save(firstRecord);
  const loaded = await store.load(key);
  assert.equal(loaded?.phase, 'prepared');

  // Replace the loaded object with an equal-size ordinary file at the same key.
  const original = await readFile(journalFile);
  await rm(journalFile);
  const replacement = Buffer.alloc(original.length, 0x72);
  await writeFile(journalFile, replacement);
  journalIdentity = 'dev:2';
  await assert.rejects(
    store.save({ ...firstRecord, phase: 'moving', updatedAt: '2026-12-07T00:01:00.000Z' }),
    /unexpected journal destination/,
  );
  assert.equal((await readFile(journalFile)).equals(replacement), true);
  assert.equal(await readFile(journalFile, 'utf8'), replacement.toString('utf8'));
});

test('retries report prior move and index effects instead of claiming none', async () => {
  const base = createNodeArchiveFileSystem();

  // Persisted `moving`: the rename happened but the journal never advanced.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const initial = expectPreview(await buildArchivePreview(request));
    const journal = new MemoryJournal();
    journal.records.set(initial.idempotencyKey, journalRecordFor(initial, 'moving'));
    await mkdir(path.join(root, 'archive', initial.month), { recursive: true });
    await base.rename(initial.sourcePath, initial.destinationPath);
    const retryRequest = previewRequest(root, BASE_ITEM);
    const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
    const faulty = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === retryPreview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(retryRequest, retryPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.match(result.result.effects?.requiredAction ?? '', /retry/i);
      assert.doesNotMatch(result.result.effects?.requiredAction ?? '', /No archive effect/);
    }
  }

  // Persisted `indexing`: the move and a prior index attempt both happened.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const initial = expectPreview(await buildArchivePreview(request));
    await mkdir(path.join(root, 'archive', initial.month), { recursive: true });
    await base.rename(initial.sourcePath, initial.destinationPath);
    const journal = new MemoryJournal();
    journal.records.set(initial.idempotencyKey, journalRecordFor(initial, 'indexing'));
    const retryRequest = previewRequest(root, BASE_ITEM);
    const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
    const faulty = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === retryPreview.monthIndexPath) throw new Error('injected index publication failure');
        return base.rename(fromPath, toPath);
      },
    });
    const result = await commitFromPreview(retryRequest, retryPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'WRITE_FAILED');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.doesNotMatch(result.result.effects?.requiredAction ?? '', /No archive effect/);
    }
  }

  // Persisted `complete` replay: a repair error still reports completed effects.
  {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const initial = expectPreview(await buildArchivePreview(request));
    const journal = new MemoryJournal();
    const first = await commitFromPreview(request, initial, { journal });
    assert.equal(first.result.ok, true);
    await rm(initial.monthIndexPath);
    const replayRequest = previewRequest(root, BASE_ITEM);
    const replayPreview = expectPreview(await buildArchivePreview(replayRequest));
    const faulty = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === replayPreview.monthIndexPath) throw new Error('injected index repair failure');
        return base.rename(fromPath, toPath);
      },
    });
    const replay = await commitFromPreview(replayRequest, replayPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(replay.result.ok, false);
    if (!replay.result.ok) {
      assert.equal(replay.result.code, 'WRITE_FAILED');
      assert.equal(replay.result.effects?.moved, true);
      // The INDEX was deleted and the repair failed before publication, so the
      // truthful current effect is "not updated", not the prior complete state.
      assert.equal(replay.result.effects?.indexUpdated, false);
      assert.equal(replay.result.effects?.sourceExists, false);
      assert.equal(replay.result.effects?.destinationExists, true);
      assert.equal(replay.result.effects?.indexExists, false);
      assert.equal(replay.result.effects?.journalPhase, 'complete');
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /No archive effect/);
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /already in their archive state/);
      assert.match(replay.result.effects?.requiredAction ?? '', /INDEX is missing and could not be repaired/);
    }
    assert.equal(await exists(replayPreview.monthIndexPath), false);
  }
});

test('post-move and post-INDEX failures report completed effects and the retry action', async () => {
  const base = createNodeArchiveFileSystem();

  // Failure after INDEX publication (readback): effects must say the INDEX
  // changed even though the result is blocked.
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  let published = false;
  const readbackFault = wrapper(base, {
    async rename(fromPath, toPath) {
      await base.rename(fromPath, toPath);
      if (toPath === preview.monthIndexPath) published = true;
    },
    async readFile(absolutePath) {
      if (published && absolutePath === preview.monthIndexPath) {
        return Buffer.from('corrupted-readback\n', 'utf8');
      }
      return base.readFile(absolutePath);
    },
  });
  const readback = await commitFromPreview(request, preview, { fileSystem: readbackFault });
  assert.equal(readback.result.ok, false);
  if (!readback.result.ok) {
    assert.equal(readback.result.code, 'INTEGRITY_MISMATCH');
    // Readback did not match, so the INDEX is present but NOT verified updated.
    assert.equal(readback.result.indexPublication, 'mismatched');
    assert.equal(readback.result.effects?.moved, true);
    assert.equal(readback.result.effects?.indexUpdated, false);
    assert.equal(readback.result.effects?.sourceExists, false);
    assert.equal(readback.result.effects?.destinationExists, true);
    assert.equal(readback.result.effects?.indexExists, true);
    assert.equal(readback.result.effects?.journalPhase, 'failed');
    assert.match(readback.result.effects?.requiredAction ?? '', /content does not match the rebuilt archive INDEX/);
    assert.match(readback.result.effects?.requiredAction ?? '', /retry the same commit confirmation/);
    // Reject a generic /retry/i-only check: the action must not claim the
    // already-archived state nor that the INDEX is missing.
    assert.doesNotMatch(readback.result.effects?.requiredAction ?? '', /already in their archive state/);
    assert.doesNotMatch(readback.result.effects?.requiredAction ?? '', /missing/);
  }
  // The persisted INDEX bytes are the rebuilt row even though readback was
  // artificially corrupted; no temporary is left behind.
  assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
  assert.deepEqual(
    (await readdir(path.dirname(preview.monthIndexPath))).filter((name) => name.startsWith('.INDEX.')),
    [],
  );
  const persistedIndex = readback.journal.records.get(preview.idempotencyKey);
  assert.equal(persistedIndex?.phase, 'failed');
  assert.equal(persistedIndex?.lastError, 'index-write');
  const readbackRetry = await commitFromPreview(
    request,
    expectPreview(await buildArchivePreview(request)),
    { journal: readback.journal },
  );
  assert.equal(readbackRetry.result.ok, true);

  // Failure on the terminal journal publication.
  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM);
  const request2 = previewRequest(root2, BASE_ITEM);
  const preview2 = expectPreview(await buildArchivePreview(request2));
  const journal = new MemoryJournal();
  const saveJournal = journal.save.bind(journal);
  let failComplete = true;
  journal.save = async (record) => {
    if (failComplete && record.phase === 'complete') {
      failComplete = false;
      throw new Error('injected terminal journal failure');
    }
    return saveJournal(record);
  };
  const terminal = await commitFromPreview(request2, preview2, { journal });
  assert.equal(terminal.result.ok, false);
  if (!terminal.result.ok) {
    assert.equal(terminal.result.code, 'JOURNAL_UNAVAILABLE');
    assert.equal(terminal.result.journalFailure?.kind, 'temporary-retention-unknown');
    assert.equal(terminal.result.journalFailure?.temporaryRetained, null);
    assert.equal(terminal.result.effects?.moved, true);
    assert.equal(terminal.result.effects?.indexUpdated, true);
    assert.equal(terminal.result.effects?.sourceExists, false);
    assert.equal(terminal.result.effects?.destinationExists, true);
    assert.equal(terminal.result.effects?.indexExists, true);
    assert.equal(terminal.result.effects?.journalPhase, 'indexing');
    assert.match(terminal.result.effects?.requiredAction ?? '', /already in their archive state/);
    assert.match(terminal.result.message, /terminal archive journal/);
  }
  const terminalRetry = await commitFromPreview(
    request2,
    expectPreview(await buildArchivePreview(request2)),
    { journal },
  );
  assert.equal(terminalRetry.result.ok, true);
  if (terminalRetry.result.ok) {
    assert.equal(terminalRetry.result.status, 'already-archived');
    assert.equal(terminalRetry.result.moved, true);
    assert.equal(terminalRetry.result.indexUpdated, true);
    assert.equal(terminalRetry.result.journalPhase, 'complete');
  }
  assert.equal(await readFile(preview2.monthIndexPath, 'utf8'), `${preview2.row}\n`);
});

test('an indexing retry with an already-matching INDEX reports updated effects before terminal journaling', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const journal = new MemoryJournal();
  const saveJournal = journal.save.bind(journal);
  let failComplete = true;
  journal.save = async (record) => {
    if (record.phase === 'complete' && failComplete) {
      throw new Error('injected terminal journal failure');
    }
    return saveJournal(record);
  };

  const first = await commitFromPreview(request, preview, { journal });
  assert.equal(first.result.ok, false);
  if (!first.result.ok) {
    assert.equal(first.result.code, 'JOURNAL_UNAVAILABLE');
    assert.equal(first.result.effects?.indexUpdated, true);
    assert.equal(first.result.effects?.journalPhase, 'indexing');
  }
  assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
  assert.equal(journal.records.get(preview.idempotencyKey)?.phase, 'indexing');

  // The retry finds INDEX.md already matching, so `writeIndexAtomically` returns
  // `updated: false`; the terminal journal failure must still report the INDEX as
  // present/updated and must not claim it is unconfirmed.
  const retryRequest = previewRequest(root, BASE_ITEM);
  const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
  const retry = await commitFromPreview(retryRequest, retryPreview, { journal });
  assert.equal(retry.result.ok, false);
  if (!retry.result.ok) {
    assert.equal(retry.result.code, 'JOURNAL_UNAVAILABLE');
    assert.match(retry.result.message, /terminal archive journal/);
    assert.equal(retry.result.effects?.moved, true);
    assert.equal(retry.result.effects?.indexUpdated, true);
    assert.equal(retry.result.effects?.sourceExists, false);
    assert.equal(retry.result.effects?.destinationExists, true);
    assert.equal(retry.result.effects?.indexExists, true);
    assert.equal(retry.result.effects?.journalPhase, 'indexing');
    assert.match(retry.result.effects?.requiredAction ?? '', /already in their archive state/);
    assert.doesNotMatch(retry.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
  }
  assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
  assert.deepEqual(
    (await readdir(path.dirname(preview.monthIndexPath))).filter((name) => name.startsWith('.INDEX.')),
    [],
  );

  failComplete = false;
  const finalRequest = previewRequest(root, BASE_ITEM);
  const finalPreview = expectPreview(await buildArchivePreview(finalRequest));
  const final = await commitFromPreview(finalRequest, finalPreview, { journal });
  assert.equal(final.result.ok, true);
  if (final.result.ok) {
    assert.equal(final.result.status, 'already-archived');
    assert.equal(final.result.moved, true);
    assert.equal(final.result.indexUpdated, true);
    assert.equal(final.result.journalPhase, 'complete');
  }
  assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
});

test('post-move retry failures report prior movement, current existence and the retry action', async () => {
  const base = createNodeArchiveFileSystem();

  const preparePersistedMove = async (): Promise<{
    root: string;
    request: ArchivePreviewRequest;
    preview: ArchivePreview;
    journal: MemoryJournal;
    record: ArchiveJournalRecord;
  }> => {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    await mkdir(path.dirname(preview.destinationPath), { recursive: true });
    await base.rename(preview.sourcePath, preview.destinationPath);
    const record = journalRecordFor(preview, 'moving');
    const journal = new MemoryJournal();
    journal.records.set(preview.idempotencyKey, record);
    return { root, request, preview, journal, record };
  };
  const assertPriorMoveEffects = (
    blockedResult: ArchiveBlocked,
    journalPhase: ArchiveJournalPhase,
  ): void => {
    assert.equal(blockedResult.effects?.moved, true);
    assert.equal(blockedResult.effects?.sourceExists, false);
    assert.equal(blockedResult.effects?.destinationExists, true);
    assert.equal(blockedResult.effects?.indexExists, false);
    assert.equal(blockedResult.effects?.journalPhase, journalPhase);
    assert.match(blockedResult.effects?.requiredAction ?? '', /retry/i);
    assert.doesNotMatch(blockedResult.effects?.requiredAction ?? '', /No archive effect/);
    assert.doesNotMatch(blockedResult.message, /no move or INDEX publication was attempted/);
  };

  // Destination inventory verification fails after the verified prior move. The
  // extra file is added during journal load, after the rebuilt preview digest has
  // been checked, so the retry path itself (not preview staleness) is exercised.
  {
    const { request, preview, journal, record } = await preparePersistedMove();
    const retryRequest = previewRequest(request.approvedJobsRoot, BASE_ITEM);
    const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
    const mutatingJournal = new MemoryJournal();
    mutatingJournal.load = async () => {
      await writeFile(path.join(retryPreview.destinationPath, 'EXTRA.md'), '# extra\n', 'utf8');
      return record;
    };
    const result = await commitFromPreview(retryRequest, retryPreview, {
      journal: mutatingJournal,
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'INTEGRITY_MISMATCH');
      assertPriorMoveEffects(result.result, 'moving');
    }
    assert.equal(await exists(preview.monthIndexPath), false);
    assert.equal(journal.records.get(preview.idempotencyKey)?.phase, 'moving');
  }

  // The pre-move volume check runs on the retry path with the source gone, so a
  // mismatch must describe the already-moved folder instead of "no move".
  {
    const { request, preview, journal } = await preparePersistedMove();
    const retryRequest = previewRequest(request.approvedJobsRoot, BASE_ITEM);
    const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
    const monthDirectory = path.dirname(retryPreview.destinationPath);
    const faulty = wrapper(base, {
      async volumeIdentity(absolutePath) {
        if (absolutePath === monthDirectory) return 'volume-destination';
        if (absolutePath === retryPreview.destinationPath) return 'volume-source';
        return base.volumeIdentity!(absolutePath);
      },
    });
    const result = await commitFromPreview(retryRequest, retryPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'VOLUME_MISMATCH');
      assert.match(result.result.message, /already moved by an earlier attempt/);
      assertPriorMoveEffects(result.result, 'moving');
    }
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // ensureDirectory fails after the prior move: the retry still reports effects.
  {
    const { root, request, preview, journal, record } = await preparePersistedMove();
    const archiveDirectory = path.join(root, 'archive');
    let failArchiveInspection = false;
    const faulty = wrapper(base, {
      async lstat(absolutePath) {
        if (failArchiveInspection && absolutePath === archiveDirectory) {
          throw new Error('injected archive inspection failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const failingJournal = new MemoryJournal();
    failingJournal.load = async () => {
      failArchiveInspection = true;
      return record;
    };
    const retryRequest = previewRequest(request.approvedJobsRoot, BASE_ITEM);
    const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
    const result = await commitFromPreview(retryRequest, retryPreview, {
      journal: failingJournal,
      fileSystem: faulty,
    });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'UNREADABLE_ENTRY');
      assertPriorMoveEffects(result.result, 'moving');
    }
    assert.equal(await exists(preview.monthIndexPath), false);
  }
});

test('retry and post-move exits report observed effects or a typed pre-effect block', async () => {
  const base = createNodeArchiveFileSystem();
  const fresh = async (): Promise<{
    root: string;
    request: ArchivePreviewRequest;
    preview: ArchivePreview;
  }> => {
    const root = await tempRoot();
    await writeActive(root, BASE_ITEM);
    const request = previewRequest(root, BASE_ITEM);
    const preview = expectPreview(await buildArchivePreview(request));
    return { root, request, preview };
  };
  const persistedMove = async (): Promise<{
    root: string;
    request: ArchivePreviewRequest;
    preview: ArchivePreview;
    journal: MemoryJournal;
    record: ArchiveJournalRecord;
  }> => {
    const { root, request, preview } = await fresh();
    await mkdir(path.dirname(preview.destinationPath), { recursive: true });
    await base.rename(preview.sourcePath, preview.destinationPath);
    const record = journalRecordFor(preview, 'moving');
    const journal = new MemoryJournal();
    journal.records.set(preview.idempotencyKey, record);
    return { root, request, preview, journal, record };
  };
  const retryOn = async (
    prepared: Awaited<ReturnType<typeof persistedMove>>,
    fileSystem: ArchiveFileSystem,
    journal: MemoryJournal = prepared.journal,
  ): Promise<ArchiveCommitResult> => {
    const retryRequest = previewRequest(prepared.request.approvedJobsRoot, BASE_ITEM);
    const retryPreview = expectPreview(await buildArchivePreview(retryRequest));
    const result = await commitFromPreview(retryRequest, retryPreview, { journal, fileSystem });
    return result.result;
  };
  const assertMoved = (
    result: ArchiveCommitResult,
    journalPhase: ArchiveJournalPhase,
    moved: boolean | null = true,
  ): void => {
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.effects?.moved, moved);
    assert.equal(result.effects?.sourceExists, false);
    assert.equal(result.effects?.destinationExists, true);
    assert.equal(result.effects?.indexUpdated, false);
    assert.equal(result.effects?.indexExists, false);
    assert.equal(result.effects?.journalPhase, journalPhase);
    assert.doesNotMatch(result.effects?.requiredAction ?? '', /No archive effect/);
  };

  // Both folders exist after the commit rebuilds its preview.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await mkdir(preview.destinationPath, { recursive: true });
      return null;
    };
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'DESTINATION_EXISTS');
      assert.equal(result.result.effects, undefined);
    }
    assert.equal(await exists(preview.sourcePath), true);
  }

  // Neither folder exists.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await rm(preview.sourcePath, { recursive: true, force: true });
      return null;
    };
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'SOURCE_MISSING');
      assert.equal(result.result.effects, undefined);
    }
  }

  // The active folder is not a directory.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await rm(preview.sourcePath, { recursive: true, force: true });
      await writeFile(preview.sourcePath, 'not-a-folder', 'utf8');
      return null;
    };
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'SOURCE_MISSING');
      assert.equal(result.result.effects, undefined);
    }
  }

  // A retry whose archive destination is not a directory is a conflict, never a
  // moved claim, even with a persisted `moving` journal.
  {
    const prepared = await persistedMove();
    const faulty = wrapper(base, {});
    const journal = new MemoryJournal();
    journal.load = async () => {
      await rm(prepared.preview.destinationPath, { recursive: true, force: true });
      await writeFile(prepared.preview.destinationPath, 'not-a-folder', 'utf8');
      return prepared.record;
    };
    const result = await retryOn(prepared, faulty, journal);
    assertMoved(result, 'moving', null);
    if (!result.ok) {
      assert.equal(result.code, 'INTEGRITY_MISMATCH');
      assert.equal(result.effects?.requiredAction.includes('not reported as moved'), true);
      assert.doesNotMatch(result.effects?.requiredAction ?? '', /already at the archive destination/);
      assert.doesNotMatch(result.effects?.requiredAction ?? '', /already in their archive state/);
    }
    assert.equal(await readFile(prepared.preview.destinationPath, 'utf8'), 'not-a-folder');
  }

  // The same non-directory destination with no journal at all: the observed
  // conflict is surfaced with exact effects and no move claim.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await rm(preview.sourcePath, { recursive: true, force: true });
      await mkdir(path.dirname(preview.destinationPath), { recursive: true });
      await writeFile(preview.destinationPath, 'same-path-not-a-folder', 'utf8');
      return null;
    };
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'INTEGRITY_MISMATCH');
      assert.equal(result.result.effects?.moved, null);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.journalPhase, null);
      assert.match(result.result.effects?.requiredAction ?? '', /not a directory/);
      assert.match(result.result.effects?.requiredAction ?? '', /not reported as moved/);
    }
    assert.equal(await readFile(preview.destinationPath, 'utf8'), 'same-path-not-a-folder');
    assert.equal(await exists(preview.sourcePath), false);
  }

  // Source inventory verification before the move.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await writeFile(path.join(preview.sourcePath, 'EXTRA.md'), '# extra\n', 'utf8');
      return null;
    };
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'INTEGRITY_MISMATCH');
      assert.equal(result.result.effects, undefined);
    }
  }

  // Source and destination inspections fail after a persisted completed move.
  {
    const prepared = await persistedMove();
    const record = journalRecordFor(prepared.preview, 'moved');
    let fail = false;
    const faulty = wrapper(base, {
      async lstat(absolutePath) {
        if (fail && absolutePath === prepared.preview.sourcePath) {
          throw new Error('injected source inspection failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const journal = new MemoryJournal();
    journal.load = async () => {
      fail = true;
      return record;
    };
    const result = await retryOn(prepared, faulty, journal);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'UNREADABLE_ENTRY');
      assert.equal(result.effects?.moved, null);
      assert.equal(result.effects?.sourceExists, null);
      assert.equal(result.effects?.destinationExists, true);
      assert.equal(result.effects?.journalPhase, 'moved');
      assert.match(result.effects?.requiredAction ?? '', /could not be verified from the observed paths/);
    }
  }
  {
    const prepared = await persistedMove();
    const record = journalRecordFor(prepared.preview, 'moved');
    let fail = false;
    const faulty = wrapper(base, {
      async lstat(absolutePath) {
        if (fail && absolutePath === prepared.preview.destinationPath) {
          throw new Error('injected destination inspection failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const journal = new MemoryJournal();
    journal.load = async () => {
      fail = true;
      return record;
    };
    const result = await retryOn(prepared, faulty, journal);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'UNREADABLE_ENTRY');
      assert.equal(result.effects?.moved, null);
      assert.equal(result.effects?.sourceExists, false);
      assert.equal(result.effects?.destinationExists, null);
      assert.equal(result.effects?.journalPhase, 'moved');
      assert.match(result.effects?.requiredAction ?? '', /could not be verified from the observed paths/);
    }
  }

  // The persisted indexing phase cannot legally move an existing source again.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    journal.records.set(preview.idempotencyKey, journalRecordFor(preview, 'indexing'));
    const result = await commitFromPreview(request, preview, { journal });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'JOURNAL_UNAVAILABLE');
      // The item is observed at the active source and nowhere at the archive
      // destination, so no move is claimed despite the persisted `indexing`.
      assert.equal(result.result.effects?.moved, false);
      assert.equal(result.result.effects?.sourceExists, true);
      assert.equal(result.result.effects?.destinationExists, false);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.journalPhase, 'indexing');
      assert.match(result.result.effects?.requiredAction ?? '', /No archive effect completed/);
      assert.match(result.result.message, /no preparatory directory, move or INDEX write/);
    }
  }

  // The moved/journal indexing writes fail after the rename.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    const save = journal.save.bind(journal);
    journal.save = async (record) => {
      if (record.phase === 'moved') throw new Error('injected moved journal failure');
      return save(record);
    };
    const result = (await commitFromPreview(request, preview, { journal })).result;
    assertMoved(result, 'moving');
    if (!result.ok) {
      assert.equal(result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(result.journalFailure?.temporaryRetained, null);
      assert.equal(result.journalFailure?.temporaryState, 'existence-unknown');
      assert.match(result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.equal(await exists(preview.destinationPath), true);
  }
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    const save = journal.save.bind(journal);
    journal.save = async (record) => {
      if (record.phase === 'indexing') throw new Error('injected indexing journal failure');
      return save(record);
    };
    const result = (await commitFromPreview(request, preview, { journal })).result;
    assertMoved(result, 'moved');
    if (!result.ok) {
      assert.equal(result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.journalFailure?.kind, 'temporary-retention-unknown');
      assert.equal(result.journalFailure?.temporaryRetained, null);
      assert.match(result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.equal(await exists(preview.destinationPath), true);
  }

  // ensureDirectory for the month fails after a prior move.
  {
    const prepared = await persistedMove();
    const monthDirectory = path.dirname(prepared.preview.destinationPath);
    let fail = false;
    const faulty = wrapper(base, {
      async lstat(absolutePath) {
        if (fail && absolutePath === monthDirectory) {
          throw new Error('injected month inspection failure');
        }
        return base.lstat(absolutePath);
      },
    });
    const journal = new MemoryJournal();
    journal.load = async () => {
      fail = true;
      return prepared.record;
    };
    const result = await retryOn(prepared, faulty, journal);
    assertMoved(result, 'moving');
    if (!result.ok) assert.equal(result.code, 'UNREADABLE_ENTRY');
  }

  // The INDEX volume check after the move fails.
  {
    const { request, preview } = await fresh();
    const monthDirectory = path.dirname(preview.monthIndexPath);
    const faulty = wrapper(base, {
      async volumeIdentity(absolutePath) {
        if (absolutePath === monthDirectory) return 'volume-mismatch';
        return base.volumeIdentity!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: faulty });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'VOLUME_MISMATCH');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // The archive scan after the move fails.
  {
    const { root, request, preview } = await fresh();
    let fail = false;
    const faulty = wrapper(base, {
      async readdir(absolutePath) {
        if (fail && absolutePath === path.join(root, 'archive')) {
          throw new Error('injected scan failure');
        }
        return base.readdir(absolutePath);
      },
    });
    const journal = new MemoryJournal();
    journal.load = async () => {
      fail = true;
      return null;
    };
    const result = await commitFromPreview(request, preview, { journal, fileSystem: faulty });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'UNREADABLE_ENTRY');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // The rebuilt INDEX omits the archived item.
  {
    const { request, preview } = await fresh();
    const faulty = wrapper(base, {
      async volumeIdentity(absolutePath) {
        const value = await base.volumeIdentity!(absolutePath);
        if (absolutePath === preview.destinationPath) {
          await writeFile(
            path.join(preview.destinationPath, 'BRIEF.md'),
            briefText(item({ itemId: 'item-other', itemNumber: 999, slug: 'other' })),
            'utf8',
          );
        }
        return value;
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: faulty });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'INDEX_REBUILD_FAILED');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, false);
      assert.equal(result.result.effects?.indexExists, false);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.equal(await exists(preview.monthIndexPath), false);
  }

  // The published INDEX resolves to a different volume.
  {
    const { request, preview } = await fresh();
    const faulty = wrapper(base, {
      async volumeIdentity(absolutePath) {
        if (absolutePath === preview.monthIndexPath) return 'volume-mismatch';
        return base.volumeIdentity!(absolutePath);
      },
    });
    const result = await commitFromPreview(request, preview, { fileSystem: faulty });
    assert.equal(result.result.ok, false);
    if (!result.result.ok) {
      assert.equal(result.result.code, 'VOLUME_MISMATCH');
      assert.equal(result.result.effects?.moved, true);
      assert.equal(result.result.effects?.indexUpdated, true);
      assert.equal(result.result.effects?.indexExists, true);
      assert.equal(result.result.effects?.sourceExists, false);
      assert.equal(result.result.effects?.destinationExists, true);
      assert.equal(result.result.effects?.journalPhase, 'failed');
      assert.match(result.result.effects?.requiredAction ?? '', /already in their archive state/);
    }
    assert.equal(await exists(preview.monthIndexPath), true);
  }

  // A complete replay whose destination inventory cannot be verified.
  {
    const { request, preview } = await fresh();
    const journal = new MemoryJournal();
    const first = await commitFromPreview(request, preview, { journal });
    assert.equal(first.result.ok, true);
    journal.load = async () => {
      await writeFile(path.join(preview.destinationPath, 'FINAL_REPORT.md'), 'corrupted', 'utf8');
      return journal.records.get(preview.idempotencyKey) ?? null;
    };
    const replayRequest = previewRequest(request.approvedJobsRoot, BASE_ITEM);
    const replayPreview = expectPreview(await buildArchivePreview(replayRequest));
    const replay = await commitFromPreview(replayRequest, replayPreview, { journal });
    assert.equal(replay.result.ok, false);
    if (!replay.result.ok) {
      assert.equal(replay.result.code, 'INTEGRITY_MISMATCH');
      assert.equal(replay.result.effects?.moved, true);
      assert.equal(replay.result.effects?.indexUpdated, true);
      assert.equal(replay.result.effects?.indexExists, true);
      assert.equal(replay.result.effects?.sourceExists, false);
      assert.equal(replay.result.effects?.destinationExists, true);
      assert.equal(replay.result.effects?.journalPhase, 'complete');
      assert.match(replay.result.effects?.requiredAction ?? '', /contents could not be verified/);
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /already in their archive state/);
    }
    assert.equal(await exists(preview.monthIndexPath), true);
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
  }

  // A complete replay whose archive scan fails.
  {
    const { root, request, preview } = await fresh();
    const journal = new MemoryJournal();
    const first = await commitFromPreview(request, preview, { journal });
    assert.equal(first.result.ok, true);
    let fail = false;
    const journalFault = new MemoryJournal();
    journalFault.load = async () => {
      fail = true;
      return journal.records.get(preview.idempotencyKey) ?? null;
    };
    const faulty = wrapper(base, {
      async readdir(absolutePath) {
        if (fail && absolutePath === path.join(root, 'archive')) {
          throw new Error('injected complete replay scan failure');
        }
        return base.readdir(absolutePath);
      },
    });
    const replayRequest = previewRequest(request.approvedJobsRoot, BASE_ITEM);
    const replayPreview = expectPreview(await buildArchivePreview(replayRequest));
    const replay = await commitFromPreview(replayRequest, replayPreview, {
      journal: journalFault,
      fileSystem: faulty,
    });
    assert.equal(replay.result.ok, false);
    if (!replay.result.ok) {
      assert.equal(replay.result.code, 'UNREADABLE_ENTRY');
      assert.equal(replay.result.effects?.moved, true);
      assert.equal(replay.result.effects?.indexUpdated, true);
      assert.equal(replay.result.effects?.indexExists, true);
      assert.equal(replay.result.effects?.sourceExists, false);
      assert.equal(replay.result.effects?.destinationExists, true);
      assert.equal(replay.result.effects?.journalPhase, 'complete');
      assert.match(replay.result.effects?.requiredAction ?? '', /INDEX could not be rebuilt/);
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /already in their archive state/);
    }
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
  }

  // Both folders exist on a retry with a persisted moved journal.
  {
    const prepared = await persistedMove();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await mkdir(prepared.preview.sourcePath, { recursive: true });
      return journalRecordFor(prepared.preview, 'moved');
    };
    const result = await retryOn(prepared, base, journal);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'DESTINATION_EXISTS');
      assert.equal(result.effects?.moved, false);
      assert.equal(result.effects?.sourceExists, true);
      assert.equal(result.effects?.destinationExists, true);
      assert.equal(result.effects?.indexUpdated, false);
      assert.equal(result.effects?.indexExists, false);
      assert.equal(result.effects?.journalPhase, 'moved');
      assert.match(result.effects?.requiredAction ?? '', /No archive effect completed/);
      assert.doesNotMatch(result.effects?.requiredAction ?? '', /already at the archive destination/);
    }
  }

  // Neither folder exists on a retry with a persisted moved journal: no moved
  // claim is made for paths that cannot be observed.
  {
    const prepared = await persistedMove();
    const journal = new MemoryJournal();
    journal.load = async () => {
      await rm(prepared.preview.destinationPath, { recursive: true, force: true });
      return journalRecordFor(prepared.preview, 'moved');
    };
    const result = await retryOn(prepared, base, journal);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'SOURCE_MISSING');
      assert.equal(result.effects?.moved, false);
      assert.equal(result.effects?.sourceExists, false);
      assert.equal(result.effects?.destinationExists, false);
      assert.equal(result.effects?.indexUpdated, false);
      assert.equal(result.effects?.indexExists, false);
      assert.equal(result.effects?.journalPhase, 'moved');
      assert.match(result.effects?.requiredAction ?? '', /No archive effect completed/);
    }
  }

  // A complete replay with an existing but mismatching INDEX that cannot be
  // repaired: the INDEX is present (not missing), unverified, and not reported
  // as updated. Its persisted bytes are preserved.
  {
    const { root, request, preview } = await fresh();
    const journal = new MemoryJournal();
    const first = await commitFromPreview(request, preview, { journal });
    assert.equal(first.result.ok, true);
    const staleBytes = 'stale-mismatching-index\n';
    await writeFile(preview.monthIndexPath, staleBytes, 'utf8');
    const repairSentinel = new Error('injected complete repair publication failure');
    const faulty = wrapper(base, {
      async rename(fromPath, toPath) {
        if (toPath === preview.monthIndexPath) throw repairSentinel;
        return base.rename(fromPath, toPath);
      },
    });
    const replayRequest = previewRequest(root, BASE_ITEM);
    const replayPreview = expectPreview(await buildArchivePreview(replayRequest));
    const replay = await commitFromPreview(replayRequest, replayPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(replay.result.ok, false);
    if (!replay.result.ok) {
      assert.equal(replay.result.code, 'WRITE_FAILED');
      assert.equal(replay.result.indexPublication, 'mismatched');
      assert.equal(replay.result.effects?.moved, true);
      assert.equal(replay.result.effects?.indexUpdated, false);
      assert.equal(replay.result.effects?.indexExists, true);
      assert.equal(replay.result.effects?.sourceExists, false);
      assert.equal(replay.result.effects?.destinationExists, true);
      assert.equal(replay.result.effects?.journalPhase, 'complete');
      assert.match(replay.result.effects?.requiredAction ?? '', /exists and could not be verified/);
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /missing/);
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /already in their archive state/);
      assert.equal(archiveFailureCauses(replay.result).includes(repairSentinel), true);
    }
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), staleBytes);
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath))).filter((name) => name.startsWith('.INDEX.')),
      [],
    );
    const persistedJournal = journal.records.get(preview.idempotencyKey);
    assert.equal(persistedJournal?.phase, 'complete');
  }

  // A complete replay whose INDEX repair is published and then throws: the
  // expected bytes are observed, so the publication is verified and reported.
  {
    const { root, request, preview } = await fresh();
    const journal = new MemoryJournal();
    const first = await commitFromPreview(request, preview, { journal });
    assert.equal(first.result.ok, true);
    await rm(preview.monthIndexPath);
    const faulty = wrapper(base, {
      async rename(fromPath, toPath) {
        await base.rename(fromPath, toPath);
        if (toPath === preview.monthIndexPath) {
          throw new Error('injected complete repair after publication');
        }
      },
    });
    const replayRequest = previewRequest(root, BASE_ITEM);
    const replayPreview = expectPreview(await buildArchivePreview(replayRequest));
    const replay = await commitFromPreview(replayRequest, replayPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(replay.result.ok, false);
    if (!replay.result.ok) {
      assert.equal(replay.result.code, 'WRITE_FAILED');
      assert.equal(replay.result.indexPublication, 'verified');
      assert.equal(replay.result.effects?.moved, true);
      assert.equal(replay.result.effects?.indexUpdated, true);
      assert.equal(replay.result.effects?.indexExists, true);
      assert.equal(replay.result.effects?.journalPhase, 'complete');
      assert.match(replay.result.effects?.requiredAction ?? '', /published with the expected content/);
    }
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
    assert.deepEqual(
      (await readdir(path.dirname(preview.monthIndexPath))).filter((name) => name.startsWith('.INDEX.')),
      [],
    );
  }

  // A complete replay repair whose exclusive create throws after writing a
  // partial object: ownership is unknown, the object is preserved, and the
  // existing mismatching INDEX is not claimed as updated.
  {
    const { root, request, preview } = await fresh();
    const journal = new MemoryJournal();
    const first = await commitFromPreview(request, preview, { journal });
    assert.equal(first.result.ok, true);
    const staleBytes = 'complete-stale-index\n';
    await writeFile(preview.monthIndexPath, staleBytes, 'utf8');
    let temporary: string | null = null;
    const faulty = wrapper(base, {
      async createExclusive(absolutePath, data) {
        if (path.basename(absolutePath).startsWith('.INDEX.')) {
          temporary = absolutePath;
          await base.writeFile(absolutePath, 'partial-complete-repair');
          throw new Error('injected complete repair create failure');
        }
        return base.createExclusive!(absolutePath, data);
      },
    });
    const replayRequest = previewRequest(root, BASE_ITEM);
    const replayPreview = expectPreview(await buildArchivePreview(replayRequest));
    const replay = await commitFromPreview(replayRequest, replayPreview, {
      journal,
      fileSystem: faulty,
    });
    assert.equal(replay.result.ok, false);
    if (!replay.result.ok) {
      assert.equal(replay.result.code, 'RECOVERY_REQUIRED');
      assert.equal(replay.result.indexPublication, 'not-published');
      assert.equal(replay.result.temporaryState, 'uncertain-effect');
      assert.equal(replay.result.temporaryRetained, null);
      assert.equal(replay.result.temporaryPathPresent, true);
      assert.equal(replay.result.effects?.indexUpdated, false);
      assert.equal(replay.result.effects?.indexExists, true);
      assert.equal(replay.result.effects?.journalPhase, 'complete');
      assert.match(replay.result.effects?.requiredAction ?? '', /exists and could not be verified/);
      assert.doesNotMatch(replay.result.effects?.requiredAction ?? '', /missing/);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'partial-complete-repair');
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), staleBytes);
  }

  // A terminal complete journal save whose temporary is left with unknown
  // ownership is reported as typed uncertainty, with the INDEX already verified.
  {
    const { root, request, preview } = await fresh();
    const healthy = createFileArchiveJournalStore(base, root);
    const journalDirectory = path.join(root, 'archive', '.journal');
    let temporary: string | null = null;
    const faulty = createFileArchiveJournalStore(
      wrapper(base, {
        async createExclusive(absolutePath, data) {
          const result = await base.createExclusive!(absolutePath, data);
          if (absolutePath.endsWith('.json.tmp')) {
            temporary = absolutePath;
            await base.writeFile(absolutePath, 'partial-complete-journal');
            throw new Error('injected complete journal create failure');
          }
          return result;
        },
      }),
      root,
    );
    const journal = new MemoryJournal();
    journal.load = (key) => healthy.load(key);
    journal.save = (record) => (
      record.phase === 'complete' ? faulty.save(record) : healthy.save(record)
    );
    const result = (await commitFromPreview(request, preview, { journal, fileSystem: base })).result;
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.journalFailure?.kind, 'temporary-unowned');
      assert.equal(result.journalFailure?.temporaryRetained, null);
      assert.equal(result.journalFailure?.temporaryState, 'uncertain-effect');
      assert.equal(result.journalFailure?.temporaryPathPresent, true);
      assert.equal(result.effects?.moved, true);
      assert.equal(result.effects?.indexUpdated, true);
      assert.equal(result.effects?.indexExists, true);
      assert.equal(result.effects?.sourceExists, false);
      assert.equal(result.effects?.destinationExists, true);
      assert.equal(result.effects?.journalPhase, 'indexing');
      assert.match(result.effects?.requiredAction ?? '', /already in their archive state/);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'partial-complete-journal');
    assert.equal(await readFile(preview.monthIndexPath, 'utf8'), `${preview.row}\n`);
    const persistedComplete = JSON.parse(
      await readFile(path.join(journalDirectory, `${preview.idempotencyKey}.json`), 'utf8'),
    ) as { phase: string };
    assert.equal(persistedComplete.phase, 'indexing');
  }

  // A post-move `moved` journal save whose temporary is retained with unknown
  // ownership is surfaced with the prior move and the typed store detail.
  {
    const { root, request, preview } = await fresh();
    const healthy = createFileArchiveJournalStore(base, root);
    let temporary: string | null = null;
    const faulty = createFileArchiveJournalStore(
      wrapper(base, {
        async createExclusive(absolutePath, data) {
          const result = await base.createExclusive!(absolutePath, data);
          if (absolutePath.endsWith('.json.tmp')) {
            temporary = absolutePath;
            await base.writeFile(absolutePath, 'partial-moved-journal');
            throw new Error('injected moved journal create failure');
          }
          return result;
        },
      }),
      root,
    );
    const journal = new MemoryJournal();
    journal.load = (key) => healthy.load(key);
    journal.save = (record) => (
      record.phase === 'moved' ? faulty.save(record) : healthy.save(record)
    );
    const result = (await commitFromPreview(request, preview, { journal, fileSystem: base })).result;
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'JOURNAL_UNAVAILABLE');
      assert.equal(result.journalFailure?.kind, 'temporary-unowned');
      assert.equal(result.journalFailure?.temporaryRetained, null);
      assert.equal(result.journalFailure?.temporaryState, 'uncertain-effect');
      assert.equal(result.journalFailure?.temporaryPathPresent, true);
      assert.equal(result.effects?.moved, true);
      assert.equal(result.effects?.indexUpdated, false);
      assert.equal(result.effects?.indexExists, false);
      assert.equal(result.effects?.sourceExists, false);
      assert.equal(result.effects?.destinationExists, true);
      assert.equal(result.effects?.journalPhase, 'moving');
      assert.match(result.effects?.requiredAction ?? '', /INDEX is not confirmed/);
    }
    assert.ok(temporary !== null);
    assert.equal(await readFile(temporary as unknown as string, 'utf8'), 'partial-moved-journal');
    assert.equal(await exists(preview.destinationPath), true);
    assert.equal(await exists(preview.monthIndexPath), false);
  }
});

test('a failed failure-journal write is reported instead of silently swallowed', async () => {
  const root = await tempRoot();
  await writeActive(root, BASE_ITEM);
  const request = previewRequest(root, BASE_ITEM);
  const preview = expectPreview(await buildArchivePreview(request));
  const base = createNodeArchiveFileSystem();
  const journal = new MemoryJournal();
  const saveJournal = journal.save.bind(journal);
  journal.save = async (record) => {
    if (record.phase === 'failed') throw new Error('injected failure journal outage');
    return saveJournal(record);
  };
  const moveFault = wrapper(base, {
    async rename(fromPath, toPath) {
      if (toPath === preview.destinationPath) throw new Error('injected move failure');
      return base.rename(fromPath, toPath);
    },
  });
  const result = await commitFromPreview(request, preview, {
    journal,
    fileSystem: moveFault,
  });
  assert.equal(result.result.ok, false);
  if (!result.result.ok) {
    assert.equal(result.result.code, 'WRITE_FAILED');
    assert.match(result.result.message, /failure journal record also could not be written/);
  }
  assert.equal(await exists(preview.sourcePath), true);
  assert.equal(await exists(preview.destinationPath), false);
});

test('closedAt is compared as the exact instant, not the UTC calendar date', async () => {
  const root = await tempRoot();
  await writeArchived(root, BASE_ITEM, 0, {
    brief: briefText(BASE_ITEM, { closedAt: '2026-12-06T11:00:00.000Z' }),
  });
  const differentInstant = await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(differentInstant.ok, true);
  if (!differentInstant.ok) return;
  assert.equal(differentInstant.entries.length, 0);
  assert.equal(differentInstant.quarantine[0].reason, 'metadata-mismatch');

  const root2 = await tempRoot();
  await writeArchived(root2, BASE_ITEM, 0, {
    brief: briefText(BASE_ITEM, { closedAt: '2026-12-06T17:00:00.000+07:00' }),
  });
  const sameInstant = await scanArchiveIndex({
    approvedJobsRoot: root2,
    verifiedItems: [BASE_ITEM],
    timeZoneOffsetMinutes: 0,
  });
  assert.equal(sameInstant.ok, true);
  if (!sameInstant.ok) return;
  assert.equal(sameInstant.entries.length, 1);

  const boundary = item({
    itemId: 'item-boundary',
    itemNumber: 8,
    slug: 'boundary',
    title: 'Boundary',
    closedAt: '2026-12-31T23:30:00.000Z',
  });
  const root3 = await tempRoot();
  await writeArchived(root3, boundary, 60, {
    brief: briefText(boundary, { closedAt: '2027-01-01T06:30:00.000+07:00' }),
  });
  const localMonth = await scanArchiveIndex({
    approvedJobsRoot: root3,
    verifiedItems: [boundary],
    timeZoneOffsetMinutes: 60,
  });
  assert.equal(localMonth.ok, true);
  if (!localMonth.ok) return;
  assert.equal(localMonth.entries[0].month, '2027-01');
});

test('reference-style links, HTML-bearing IDs and FINAL_REPORT markup stay inert', async () => {
  for (const title of ['[ref][1]', '![img][1]', '[x]: javascript:alert(1)', '<b>bold</b>']) {
    const unsafe = item({
      itemId: `item-${title.length}`,
      itemNumber: 20 + title.length,
      slug: `unsafe-${title.length}`,
      title,
    });
    const root = await tempRoot();
    const result = expectScanFailure(await scanArchiveIndex({
      approvedJobsRoot: root,
      verifiedItems: [unsafe],
      timeZoneOffsetMinutes: 0,
    }));
    assert.equal(result.code, 'HTML_INJECTION');
  }

  const htmlId = item({ itemId: '<img src=x>', itemNumber: 30, slug: 'html-id' });
  const root = await tempRoot();
  const idResult = expectScanFailure(await scanArchiveIndex({
    approvedJobsRoot: root,
    verifiedItems: [htmlId],
    timeZoneOffsetMinutes: 0,
  }));
  assert.equal(idResult.code, 'INVALID_INPUT');

  const root2 = await tempRoot();
  await writeActive(root2, BASE_ITEM, { finalReport: '# Report\n\n<script>alert(1)</script>\n' });
  const preview = expectPreview(await buildArchivePreview(previewRequest(root2, BASE_ITEM)));
  assert.equal(preview.row.includes('<script>'), false);
  assert.equal(preview.indexDiff.after.includes('<script>'), false);
  assert.equal(preview.finalReport.valid, true);
});

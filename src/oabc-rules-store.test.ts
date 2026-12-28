import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  LOCKED_GROUP_CANONICAL_SHA256,
  RULES_CATALOG_SCHEMA_VERSION,
  RULES_MAX_FILE_BYTES,
  RULES_MAX_TOTAL_BYTES,
  RULES_REQUIRED_GROUPS,
  RULES_UPGRADE_BACKUP_PAYLOAD_DIR,
  RULES_UPGRADE_BACKUP_SCHEMA_VERSION,
  RULES_UPGRADE_TRANSACTION_FILE,
  RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION,
  RulesStoreError,
  RulesMarkdownError,
  canonicalJsonBytes,
  canonicalJsonSerialize,
  canonicalizeMarkdown,
  computeSourceRevision,
  inspectInstalledRules,
  loadPackagedDefaults,
  loadRulesStore,
  markdownEofLine,
  parseStrictJsonBytes,
  resolveDefaultsRulesDir,
  resolveRulesBackupRoot,
  runRulesMigrationCli,
  sanitizeCatalog,
  sanitizeTemplateGroups,
  scanRulesMarkdown,
  saveRulesStore,
  seedRulesStore,
  setTemplateGroups,
  sha256CanonicalJson,
  sha256HexBytes,
  upgradeInstalledRules,
  type RulesMarkdownKind,
} from './oabc-rules-store';
import {
  CONFLICTS_MAX_PATTERNS,
  RulesConflictError,
  canonicalizeConflictText,
  matchConflicts,
  validateConflictsBundle,
  type ConflictsBundle,
} from './oabc-rules-conflicts';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

const repoRoot = path.resolve(__dirname, '..');
const packagedRulesDir = path.join(repoRoot, 'bot-system', 'templates', 'rules');

function snapshotDirectory(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (directory: string, prefix: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, relative);
      else result[relative] = readFileSync(full).toString('base64');
    }
  };
  walk(root, '');
  return result;
}

function assertStoreError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof RulesStoreError, true, String(error));
    assert.equal((error as RulesStoreError).code, code);
    return true;
  });
}

async function assertStoreErrorAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.equal(error instanceof RulesStoreError, true, String(error));
    assert.equal((error as RulesStoreError).code, code);
    return true;
  });
}

test('packaged defaults are provenance-verified and canonical', () => {
  const defaults = loadPackagedDefaults();
  assert.equal(defaults.catalog.schemaVersion, RULES_CATALOG_SCHEMA_VERSION);
  assert.deepEqual(defaults.catalog.groups.map((group) => group.id), RULES_REQUIRED_GROUPS.map((group) => group.id));
  for (const [index, required] of RULES_REQUIRED_GROUPS.entries()) {
    const group = defaults.catalog.groups[index];
    assert.equal(group.heading, required.heading);
    assert.equal(group.locked, required.locked);
    assert.equal(group.locked, group.id === '8');
    const canonicalBytes = Buffer.from(canonicalizeMarkdown(defaults.groups[group.id]), 'utf8');
    assert.equal(sha256HexBytes(canonicalBytes), group.sha256);
    assert.equal(canonicalBytes.toString('utf8').split('\n')[0], required.heading);
  }
  const expectedTemplates = [
    ['main-coordinator', 'main-coordinator', '# Main Coordinator'],
    ['systems', 'department', '# Systems'],
    ['development', 'department', '# Development'],
    ['design', 'department', '# Design'],
    ['security', 'department', '# Security'],
    ['research', 'department', '# Research'],
    ['resources', 'department', '# Resources'],
  ] as const;
  assert.deepEqual(
    defaults.catalog.templates.map((template) => [template.id, template.role, defaults.templates[template.id].split('\n')[0]]),
    expectedTemplates,
  );
  for (const template of defaults.catalog.templates) {
    assert.deepEqual(template.groups, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    assert.equal(sha256HexBytes(Buffer.from(defaults.templates[template.id], 'utf8')), template.sha256);
  }
  assert.equal(defaults.conflicts.schemaVersion, 1);
  assert.equal(defaults.conflicts.version, 1);
  assert.deepEqual(defaults.conflicts.patterns.map((pattern) => pattern.id), [
    'cleanup-old-owner',
    'cleanup-legacy-copy',
    'quota-reserve-inline',
    'quota-stop-inline',
  ]);
  assert.equal(defaults.catalog.conflicts.version, defaults.conflicts.version);
  assert.equal(sha256CanonicalJson(defaults.conflicts), defaults.catalog.conflicts.sha256);
  assert.equal(defaults.catalogSha256, sha256CanonicalJson(defaults.catalog));
  assert.equal(defaults.sourceRevision, defaults.catalogSha256);
  const manifest = JSON.parse(readFileSync(path.join(packagedRulesDir, 'defaults-manifest.json'), 'utf8')) as {
    sourceRevision: string;
    catalogSha256: string;
  };
  assert.equal(manifest.catalogSha256, defaults.catalogSha256);
  assert.equal(manifest.sourceRevision, defaults.catalogSha256);
  // Group 8 keeps generic cleanup rules and the single canonical safe deletion rule.
  assert.match(defaults.groups['8'], /Remove only work that is safe to remove/);
  assert.match(defaults.groups['8'], /Commit or stash unfinished work on its own branch/);
  assert.match(defaults.groups['8'], /node_modules/);
  assert.match(defaults.groups['8'], /Before running recursive or destructive commands/);
  assert.equal(defaults.groups['8'].split('### Safe deletion').length, 2);
  assert.deepEqual(defaults.groups['8'].split('### Safe deletion\n\n')[1].trimEnd().split('\n'), [
    '- Never name PowerShell variables after built-in automatic variables (`$home`, `$pid`, `$host`, `$input`, `$args`, `$pwd`) or give PowerShell functions short names that collide with built-in aliases/commands (`rd`, `rm`, `del`, `ri`, `rmdir`, `erase`, `h`, `cp`, `mv`, `cat`, `ls`, `dir`, `cd`, `sc`, `sp`); use explicit `Verb-Noun` names (e.g. `Read-SafeText`).',
    '- Before any delete command (`Remove-Item`, `del`, `rm`, `rd`), verify the full resolved path is non-empty and inside the intended target scope, use `-LiteralPath` when appropriate, and never run `-Recurse` on a root, home, or unverified variable path.',
    '- If unexpected missing files are noticed during work, stop immediately and report — do not continue running commands.',
  ]);
  assert.doesNotMatch(defaults.groups['8'], /Never use `\$home` as a variable name/);
  assert.doesNotMatch(defaults.groups['8'], /owner rule/);
  assert.doesNotMatch(defaults.groups['8'], /Needs you/);
  assert.doesNotMatch(defaults.groups['8'], /git-bundles/);
  assert.doesNotMatch(defaults.templates['main-coordinator'], /resources department/);
  assert.doesNotMatch(defaults.templates['main-coordinator'], /security department/);
  assert.doesNotMatch(defaults.templates['main-coordinator'], /worker or reviewer start/);
  // Shared groups and every starter template stay free of owner-specific workflow mandates.
  const packagedRuleText = [
    ...Object.values(defaults.groups),
    ...Object.values(defaults.templates),
  ].join('\n');
  for (const forbidden of [
    /resources department/i,
    /security department/i,
    /fresh live quota/i,
    /model-profile/i,
    /launch-worker\.py/i,
    /ORCA_LAUNCHER_PATH/,
    /coordinators' providers/i,
    /coordinator bots as read from/i,
    /skills\/model-profile/,
  ]) {
    assert.doesNotMatch(packagedRuleText, forbidden, `owner-specific rule remains: ${forbidden}`);
  }
  assert.match(defaults.groups['1'], /confirm current capacity and approvals before every dispatch/);
  assert.match(defaults.groups['2'], /configured worker-start workflow/);
  assert.match(defaults.groups['2'], /pre-publication security review/);
  assert.match(defaults.groups['10'], /active resource-reserve policy/);
  assert.match(defaults.groups['9'], /<WORKSPACE_ROOT>/);
  assert.match(defaults.groups['10'], /data\/thresholds\.json/);
});

test('packaged defaults location is relative to the bundled module directory', () => {
  const moduleDir = path.join(repoRoot, 'dist');
  assert.equal(resolveDefaultsRulesDir(moduleDir), packagedRulesDir);
  const originalCwd = process.cwd();
  try {
    process.chdir(path.parse(repoRoot).root);
    assert.equal(loadPackagedDefaults({ moduleDir }).catalogSha256, loadPackagedDefaults().catalogSha256);
  } finally {
    process.chdir(originalCwd);
  }
});

test('runtime seeding is locked, canonical and refuses incomplete or tampered stores without overwriting', async () => {
  const dataDir = await createSuiteTempDir('rules-seed-');
  try {
    const defaults = loadPackagedDefaults();
    const seeded = await seedRulesStore({ dataDir });
    assert.equal(seeded.catalogSha256, defaults.catalogSha256);
    const rulesDir = path.join(dataDir, 'rules');
    assert.deepEqual(
      readFileSync(path.join(rulesDir, 'catalog.json')),
      canonicalJsonBytes(defaults.catalog),
    );
    assert.equal(readFileSync(path.join(rulesDir, 'groups', '8.md'), 'utf8'), defaults.groups['8']);
    assert.equal(readFileSync(path.join(rulesDir, 'templates', 'systems.md'), 'utf8'), defaults.templates.systems);
    // Re-seeding an intact store is a verified no-op.
    const again = await seedRulesStore({ dataDir });
    assert.equal(again.catalogSha256, defaults.catalogSha256);
    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.catalogSha256, defaults.catalogSha256);

    const group8Path = path.join(rulesDir, 'groups', '8.md');
    const originalGroup8 = readFileSync(group8Path, 'utf8');
    writeFileSync(group8Path, `${originalGroup8}\n- tampered\n`, 'utf8');
    const tamperedBytes = readFileSync(group8Path);
    await assertStoreErrorAsync(() => seedRulesStore({ dataDir }), 'RULE_DIGEST_MISMATCH');
    assert.deepEqual(readFileSync(group8Path), tamperedBytes, 'existing store must not be overwritten');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }

  const incompleteDir = await createSuiteTempDir('rules-incomplete-');
  try {
    await seedRulesStore({ dataDir: incompleteDir });
    const rulesDir = path.join(incompleteDir, 'rules');
    const missingGroup = path.join(rulesDir, 'groups', '10.md');
    rmSync(missingGroup);
    const catalogBefore = readFileSync(path.join(rulesDir, 'catalog.json'));
    await assertStoreErrorAsync(() => seedRulesStore({ dataDir: incompleteDir }), 'RULE_STORE_INCOMPLETE');
    assert.equal(existsSync(missingGroup), false);
    assert.deepEqual(readFileSync(path.join(rulesDir, 'catalog.json')), catalogBefore);
  } finally {
    await cleanupSuiteTempDir(incompleteDir);
  }
});

test('custom template missing group 8 gets group 8 inserted once and removal is refused', async () => {
  assert.deepEqual(sanitizeTemplateGroups(['1', '2', '9']), ['1', '2', '8', '9']);
  assert.deepEqual(sanitizeTemplateGroups(['1', '2', '9']), ['1', '2', '8', '9']);
  assert.deepEqual(sanitizeTemplateGroups(['10', '8', '1']), ['1', '8', '10']);
  assert.deepEqual(
    setTemplateGroups({ groups: ['1', '2', '9'] }, ['1', '2', '9']),
    ['1', '2', '8', '9'],
  );
  assertStoreError(
    () => setTemplateGroups({ groups: ['1', '2', '8', '9'] }, ['1', '2', '9']),
    'RULE_LOCKED_GROUP',
  );
  assertStoreError(() => sanitizeTemplateGroups(['1', '1', '2']), 'RULE_SCHEMA_INVALID');
  assertStoreError(() => sanitizeTemplateGroups(['1', '99']), 'RULE_SCHEMA_INVALID');

  const dataDir = await createSuiteTempDir('rules-custom-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const catalogPath = path.join(rulesDir, 'catalog.json');
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as ReturnType<typeof sanitizeCatalog>;
    for (const template of catalog.templates) {
      template.groups = template.groups.filter((id) => id !== '8');
    }
    writeFileSync(catalogPath, canonicalJsonBytes(catalog));
    const loaded = loadRulesStore({ dataDir });
    for (const template of loaded.catalog.templates) {
      assert.deepEqual(template.groups, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    }
    const sanitized = sanitizeCatalog(catalog);
    for (const template of sanitized.templates) {
      assert.equal(template.groups.filter((id) => id === '8').length, 1);
    }
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('bad digest or locked group 8 changes are refused', async () => {
  const badDigestModule = await createSuiteTempDir('rules-bad-digest-');
  try {
    const pkg = path.join(badDigestModule, 'pkg');
    cpSync(packagedRulesDir, path.join(pkg, 'bot-system', 'templates', 'rules'), { recursive: true });
    const group8 = path.join(pkg, 'bot-system', 'templates', 'rules', 'groups', '8.md');
    writeFileSync(group8, `${readFileSync(group8, 'utf8')}extra\n`, 'utf8');
    assertStoreError(
      () => loadPackagedDefaults({ moduleDir: path.join(pkg, 'dist') }),
      'RULE_DIGEST_MISMATCH',
    );
  } finally {
    await cleanupSuiteTempDir(badDigestModule);
  }

  const conflictTamper = await createSuiteTempDir('rules-bad-conflict-');
  try {
    const pkg = path.join(conflictTamper, 'pkg');
    cpSync(packagedRulesDir, path.join(pkg, 'bot-system', 'templates', 'rules'), { recursive: true });
    const conflictsPath = path.join(pkg, 'bot-system', 'templates', 'rules', 'conflicts.json');
    const bundle = JSON.parse(readFileSync(conflictsPath, 'utf8')) as ConflictsBundle;
    bundle.patterns = bundle.patterns.slice(0, 3);
    writeFileSync(conflictsPath, canonicalJsonBytes(bundle));
    assertStoreError(
      () => loadPackagedDefaults({ moduleDir: path.join(pkg, 'dist') }),
      'RULE_DIGEST_MISMATCH',
    );
  } finally {
    await cleanupSuiteTempDir(conflictTamper);
  }

  assertStoreError(
    () => sanitizeCatalog({
      ...loadPackagedDefaults().catalog,
      groups: loadPackagedDefaults().catalog.groups.filter((group) => group.id !== '8'),
    }),
    'RULE_SCHEMA_INVALID',
  );
  assertStoreError(
    () => sanitizeCatalog({
      ...loadPackagedDefaults().catalog,
      groups: loadPackagedDefaults().catalog.groups.map((group) =>
        group.id === '8' ? { ...group, locked: false } : group),
    }),
    'RULE_SCHEMA_INVALID',
  );

  const dataDir = await createSuiteTempDir('rules-save-locked-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const beforeGroup8 = readFileSync(path.join(rulesDir, 'groups', '8.md'));
    const beforeCatalog = readFileSync(path.join(rulesDir, 'catalog.json'));
    const changedGroup8 = `${defaults.groups['8']}\n- changed\n`;
    const changedGroup8Sha = sha256HexBytes(Buffer.from(changedGroup8, 'utf8'));
    const proposedCatalog = structuredClone(defaults.catalog);
    proposedCatalog.groups = proposedCatalog.groups.map((group) =>
      group.id === '8' ? { ...group, sha256: changedGroup8Sha } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: proposedCatalog,
        groups: { '8': changedGroup8 },
      }),
      'RULE_LOCKED_GROUP',
    );
    assert.deepEqual(readFileSync(path.join(rulesDir, 'groups', '8.md')), beforeGroup8);
    assert.deepEqual(readFileSync(path.join(rulesDir, 'catalog.json')), beforeCatalog);

    // Explicit removal through the template-group edit API is refused too.
    assertStoreError(
      () => setTemplateGroups({ groups: defaults.catalog.templates[0].groups }, ['1', '2', '3', '4', '5', '6', '7', '9', '10']),
      'RULE_LOCKED_GROUP',
    );
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('conflict matcher returns 1-based lines and bilingual messages with literal matching', () => {
  const defaults = loadPackagedDefaults();
  const bundle = defaults.conflicts;
  const oldOwnerLine = '- What I cannot remove, I report with the reason on the item the job already has and set it to Needs you for the owner. I never open a duplicate item for it.';
  const departmentText = [
    '### Quota checks',
    '',
    '- Reserve (5h 65% / week 75%) and stop at (5h 90% / week 95% / month 98%).',
    oldOwnerLine,
    '- What I cannot remove, I record with the reason and send it.',
    '',
  ].join('\r\n');

  const matches = matchConflicts(bundle, {
    source: 'current',
    label: 'groups/7.md',
    role: 'department',
    text: departmentText,
  });
  assert.deepEqual(
    matches.map((match) => [match.patternId, match.line]),
    [
      ['quota-reserve-inline', 3],
      ['quota-stop-inline', 3],
      ['cleanup-old-owner', 4],
      ['cleanup-legacy-copy', 5],
    ],
  );
  const oldOwner = matches.find((match) => match.patternId === 'cleanup-old-owner')!;
  assert.equal(oldOwner.source, 'current');
  assert.equal(oldOwner.label, 'groups/7.md');
  assert.deepEqual(oldOwner.message, {
    en: 'Replace the old owner-routing rule with Group 8.',
    th: 'เปลี่ยนกฎเดิมที่ส่งถึงเจ้าของเป็นกฎกลุ่ม 8',
  });

  // Exact Group 8 text (including the canonical Safe deletion rule), wrong case and
  // coordinator-role old owner text do not trigger false warnings.
  assert.equal(defaults.groups['8'].includes('### Safe deletion'), true);
  assert.equal(defaults.groups['8'].includes('Never name PowerShell variables after built-in automatic variables'), true);
  const exactGroup8 = matchConflicts(bundle, {
    source: 'proposed',
    label: 'groups/8.md',
    role: 'department',
    text: defaults.groups['8'],
  });
  assert.deepEqual(exactGroup8, []);

  const wrongCase = matchConflicts(bundle, {
    source: 'proposed',
    label: 'groups/9.md',
    role: 'department',
    text: `- what i cannot remove, i report with the reason on the item the job already has and set it to needs you for the owner. i never open a duplicate item for it.\n- what i cannot remove, i record with the reason\n`,
  });
  assert.deepEqual(wrongCase, []);

  assert.deepEqual(
    matchConflicts(bundle, {
      source: 'proposed',
      label: 'templates/main-coordinator.md',
      role: 'main-coordinator',
      text: `${oldOwnerLine}\n- What I cannot remove, I record with the reason\n`,
    }),
    [],
  );

  // `all`-scope patterns still apply to the coordinator role.
  const coordinatorQuota = matchConflicts(bundle, {
    source: 'proposed',
    label: 'templates/main-coordinator.md',
    role: 'main-coordinator',
    text: '- Reserve 5h 65% / week 75% and stop 5h 90% / week 95% / month 98%.\n',
  });
  assert.deepEqual(coordinatorQuota.map((match) => match.patternId), [
    'quota-reserve-inline',
    'quota-stop-inline',
  ]);
  assert.equal(coordinatorQuota[0].line, 1);

  // Exact `line` match fails with leading whitespace, while `contains` stays literal
  // and preserves the leading whitespace in its snippet.
  const leadingSpace = matchConflicts(bundle, {
    source: 'current',
    label: 'groups/4.md',
    role: 'department',
    text: `  ${oldOwnerLine}\n  - What I cannot remove, I record with the reason\n`,
  });
  assert.deepEqual(leadingSpace.map((match) => [match.patternId, match.line]), [['cleanup-legacy-copy', 2]]);
  assert.equal(leadingSpace[0].snippet, '  - What I cannot remove, I record with the reason');
});

test('canonical Markdown and strict canonical JSON enforce §12.2 bytes', () => {
  const decomposed = 'Cafe\u0301  \r\nline two\r\n\r\n';
  const expected = 'Caf\u00e9\nline two\n';
  assert.equal(canonicalizeMarkdown(Buffer.from(`\uFEFF${decomposed}`, 'utf8')), expected);
  assert.equal(canonicalizeMarkdown(''), '\n');
  assert.equal(canonicalizeMarkdown('\n\n\n'), '\n');
  assert.equal(canonicalizeMarkdown('a\r\n\r\nb\n'), 'a\n\nb\n');
  assert.equal(canonicalizeMarkdown('a\rb\rc'), 'a\nb\nc\n');
  assert.equal(canonicalizeConflictText(`\uFEFF${decomposed}`), expected);

  // Tabs are rejected everywhere, even trailing or in code.
  for (const tabText of ['\ta', 'a\tb', 'a\t', '```\n\tcode\n```\n']) {
    assertStoreError(() => canonicalizeMarkdown(tabText), 'RULE_SCHEMA_INVALID');
    assert.throws(
      () => canonicalizeMarkdown(tabText),
      (error: unknown) => error instanceof RulesStoreError
        && error.diagnostic?.reason === 'TAB',
    );
  }

  // Double BOM and UTF-16 BOM are rejected; controls other than CR/LF are rejected.
  assertStoreError(
    () => canonicalizeMarkdown(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x')])),
    'RULE_SCHEMA_INVALID',
  );
  assertStoreError(() => canonicalizeMarkdown(Buffer.from([0xff, 0xfe, 0x61, 0x00])), 'RULE_SCHEMA_INVALID');
  assertStoreError(() => canonicalizeMarkdown('a\u0000b'), 'RULE_SCHEMA_INVALID');
  assertStoreError(() => canonicalizeMarkdown('a\u0007b'), 'RULE_SCHEMA_INVALID');
  assertStoreError(() => canonicalizeMarkdown(Buffer.from([0xc3, 0x28])), 'RULE_SCHEMA_INVALID');
  assertStoreError(() => canonicalizeMarkdown('a\u2028b'), 'RULE_SCHEMA_INVALID');

  // Duplicate JSON keys, including post-NFC collisions, are rejected.
  assertStoreError(
    () => parseStrictJsonBytes(Buffer.from('{"a":1,"a":2}\n', 'utf8')),
    'RULE_SCHEMA_INVALID',
  );
  assertStoreError(
    () => parseStrictJsonBytes(Buffer.from('{"\u00e9":1,"e\u0301":2}\n', 'utf8')),
    'RULE_SCHEMA_INVALID',
  );
  // Non-canonical whitespace/key order is rejected when canonical bytes are required.
  assertStoreError(
    () => parseStrictJsonBytes(Buffer.from('{"b": 1, "a": 2}\n', 'utf8'), { requireCanonical: true }),
    'RULE_SCHEMA_INVALID',
  );
  const parsed = parseStrictJsonBytes(Buffer.from('{"b":"e\u0301","a":[1,true,null]}\n', 'utf8'), {
    requireCanonical: false,
  }) as { a: unknown[]; b: string };
  assert.equal(parsed.b, '\u00e9');
  assert.equal(canonicalJsonSerialize(parsed), '{"a":[1,true,null],"b":"\u00e9"}');
  assert.deepEqual(canonicalJsonBytes(parsed), Buffer.from('{"a":[1,true,null],"b":"\u00e9"}\n', 'utf8'));
  // A Windows Git checkout may turn the final canonical LF into CRLF.
  assert.deepEqual(
    parseStrictJsonBytes(Buffer.from('{"a":[1,true,null],"b":"\u00e9"}\r\n', 'utf8'), { requireCanonical: true }),
    parsed,
  );
});

test('conflict bundle closed schema limits and patterns', () => {
  const valid = loadPackagedDefaults().conflicts;
  const makePattern = (index: number) => ({
    id: `pattern-${index}`,
    scope: 'all',
    match: 'contains',
    text: `text ${index}`,
    message: { en: 'en', th: 'th' },
  });
  const tooMany = {
    schemaVersion: 1,
    version: 1,
    patterns: Array.from({ length: CONFLICTS_MAX_PATTERNS + 1 }, (_, index) => makePattern(index)),
  };
  assert.throws(() => validateConflictsBundle(tooMany), RulesConflictError);
  assert.throws(
    () => validateConflictsBundle({ ...valid, extra: true }),
    RulesConflictError,
  );
  assert.throws(
    () => validateConflictsBundle({ ...valid, patterns: [valid.patterns[0], valid.patterns[0]] }),
    RulesConflictError,
  );
  assert.throws(
    () => validateConflictsBundle({
      ...valid,
      patterns: [{ ...valid.patterns[0], id: 'not ascii \u00e9' }],
    }),
    RulesConflictError,
  );
  assert.throws(
    () => validateConflictsBundle({
      ...valid,
      patterns: [{ ...valid.patterns[0], text: 'a\nb' }],
    }),
    RulesConflictError,
  );
  assert.throws(
    () => validateConflictsBundle({
      ...valid,
      patterns: [{ ...valid.patterns[0], text: 'x'.repeat(513) }],
    }),
    RulesConflictError,
  );
  assert.throws(
    () => validateConflictsBundle({
      ...valid,
      patterns: [{ ...valid.patterns[0], scope: 'coordinator' }],
    }),
    RulesConflictError,
  );
  assert.throws(
    () => validateConflictsBundle({
      ...valid,
      patterns: [{ ...valid.patterns[0], message: { en: 'only en' } }],
    }),
    RulesConflictError,
  );
});

test('combined source revision is deterministic and requires locked group 8', () => {
  const defaults = loadPackagedDefaults();
  const groups = defaults.catalog.groups.map((group) => ({ id: group.id, sha256: group.sha256 }));
  const template = defaults.catalog.templates.find((entry) => entry.id === 'systems')!;
  const input = {
    catalogSha256: defaults.catalogSha256,
    conflictsSha256: defaults.conflictsSha256,
    templateId: template.id,
    templateSha256: template.sha256,
    groups,
    botSha256: sha256HexBytes(Buffer.from('bot', 'utf8')),
    machineValuesSha256: sha256HexBytes(Buffer.from('machine', 'utf8')),
    skillManifestSha256: sha256HexBytes(Buffer.from('[]', 'utf8')),
  };
  const revision = computeSourceRevision(input);
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.equal(computeSourceRevision({ ...input, groups: [...groups].reverse() }), revision);
  assert.notEqual(
    computeSourceRevision({ ...input, botSha256: sha256HexBytes(Buffer.from('other bot', 'utf8')) }),
    revision,
  );
  assertStoreError(
    () => computeSourceRevision({ ...input, groups: groups.filter((group) => group.id !== '8') }),
    'RULE_SCHEMA_INVALID',
  );
});

test('save refuses silently reinserting a removed locked group 8', async () => {
  const dataDir = await createSuiteTempDir('rules-save-remove-g8-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);
    const proposedCatalog = structuredClone(defaults.catalog);
    proposedCatalog.templates[0].groups = proposedCatalog.templates[0].groups.filter((id) => id !== '8');
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: proposedCatalog }),
      'RULE_LOCKED_GROUP',
    );
    assert.deepEqual(snapshotDirectory(rulesDir), before);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('load rejects an edited group 8 whose runtime digest differs from the pinned canonical digest', async () => {
  const defaults = loadPackagedDefaults();
  assert.equal(
    defaults.catalog.groups.find((group) => group.id === '8')!.sha256,
    LOCKED_GROUP_CANONICAL_SHA256,
  );
  const dataDir = await createSuiteTempDir('rules-pinned-g8-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const group8Path = path.join(rulesDir, 'groups', '8.md');
    const editedGroup8 = `${readFileSync(group8Path, 'utf8')}- edited group 8\n`;
    writeFileSync(group8Path, editedGroup8, 'utf8');
    const catalogPath = path.join(rulesDir, 'catalog.json');
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as ReturnType<typeof sanitizeCatalog>;
    const editedSha = sha256HexBytes(Buffer.from(editedGroup8, 'utf8'));
    catalog.groups = catalog.groups.map((group) => (group.id === '8' ? { ...group, sha256: editedSha } : group));
    writeFileSync(catalogPath, canonicalJsonBytes(catalog));
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULE_DIGEST_MISMATCH');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('validation rejects raw HTML outside code fences and indented extra H1 headings', async () => {
  const dataDir = await createSuiteTempDir('rules-markdown-html-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');

    const inlineHtml = canonicalizeMarkdown('# Main Coordinator\n\n- text with <span>inline</span> HTML.\n');
    const inlineCatalog = structuredClone(defaults.catalog);
    inlineCatalog.templates = inlineCatalog.templates.map((template) =>
      template.id === 'main-coordinator'
        ? { ...template, sha256: sha256HexBytes(Buffer.from(inlineHtml, 'utf8')) }
        : template);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: inlineCatalog,
        templates: { 'main-coordinator': inlineHtml },
      }),
      'RULE_SCHEMA_INVALID',
    );

    const blockHtml = canonicalizeMarkdown('# Main Coordinator\n\n<div>block</div>\n');
    const blockCatalog = structuredClone(defaults.catalog);
    blockCatalog.templates = blockCatalog.templates.map((template) =>
      template.id === 'main-coordinator'
        ? { ...template, sha256: sha256HexBytes(Buffer.from(blockHtml, 'utf8')) }
        : template);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: blockCatalog,
        templates: { 'main-coordinator': blockHtml },
      }),
      'RULE_SCHEMA_INVALID',
    );

    const groupHtml = canonicalizeMarkdown('### Quota checks\n\n<p>raw</p>\n');
    const groupCatalog = structuredClone(defaults.catalog);
    groupCatalog.groups = groupCatalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(groupHtml, 'utf8')) } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: groupCatalog,
        groups: { '1': groupHtml },
      }),
      'RULE_SCHEMA_INVALID',
    );

    const indentedHeading = canonicalizeMarkdown('# Main Coordinator\n\n   # Extra H1\n');
    const headingCatalog = structuredClone(defaults.catalog);
    headingCatalog.templates = headingCatalog.templates.map((template) =>
      template.id === 'main-coordinator'
        ? { ...template, sha256: sha256HexBytes(Buffer.from(indentedHeading, 'utf8')) }
        : template);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: headingCatalog,
        templates: { 'main-coordinator': indentedHeading },
      }),
      'RULE_SCHEMA_INVALID',
    );

    // HTML inside a fenced code block remains valid.
    const fencedHtml = canonicalizeMarkdown('# Main Coordinator\n\n```html\n<div>sample</div>\n```\n');
    const fencedCatalog = structuredClone(defaults.catalog);
    fencedCatalog.templates = fencedCatalog.templates.map((template) =>
      template.id === 'main-coordinator'
        ? { ...template, sha256: sha256HexBytes(Buffer.from(fencedHtml, 'utf8')) }
        : template);
    const saved = await saveRulesStore({
      dataDir,
      catalog: fencedCatalog,
      templates: { 'main-coordinator': fencedHtml },
    });
    assert.equal(saved.templates['main-coordinator'], fencedHtml);
    assert.equal(readFileSync(path.join(rulesDir, 'templates', 'main-coordinator.md'), 'utf8'), fencedHtml);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runtime store rejects CRLF and BOM catalog JSON bytes', async () => {
  const dataDir = await createSuiteTempDir('rules-strict-json-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const catalogPath = path.join(rulesDir, 'catalog.json');
    const canonicalCatalog = readFileSync(catalogPath);

    writeFileSync(catalogPath, Buffer.from(canonicalCatalog.toString('utf8').replace(/\n/g, '\r\n'), 'utf8'));
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULE_SCHEMA_INVALID');

    writeFileSync(catalogPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), canonicalCatalog]));
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULE_SCHEMA_INVALID');

    writeFileSync(catalogPath, canonicalCatalog);
    const conflictsPath = path.join(rulesDir, 'conflicts.json');
    const canonicalConflicts = readFileSync(conflictsPath);
    writeFileSync(conflictsPath, Buffer.from(canonicalConflicts.toString('utf8').replace(/\n/g, '\r\n'), 'utf8'));
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULE_SCHEMA_INVALID');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('save requires an integer conflicts version increment when conflicts are edited', async () => {
  const dataDir = await createSuiteTempDir('rules-conflicts-version-');
  try {
    const loaded = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const beforeConflicts = readFileSync(path.join(rulesDir, 'conflicts.json'));

    const edited = structuredClone(loaded.conflicts);
    edited.patterns[0].message.en = 'Updated owner-routing conflict message.';
    const catalogWithoutBump = structuredClone(loaded.catalog);
    catalogWithoutBump.conflicts.sha256 = sha256CanonicalJson(edited);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: catalogWithoutBump, conflicts: edited }),
      'RULE_SCHEMA_INVALID',
    );
    assert.deepEqual(readFileSync(path.join(rulesDir, 'conflicts.json')), beforeConflicts);

    const bumped = structuredClone(edited);
    bumped.version = loaded.conflicts.version + 1;
    const catalogBumped = structuredClone(loaded.catalog);
    catalogBumped.conflicts.version = bumped.version;
    catalogBumped.conflicts.sha256 = sha256CanonicalJson(bumped);
    const saved = await saveRulesStore({ dataDir, catalog: catalogBumped, conflicts: bumped });
    assert.equal(saved.conflicts.version, bumped.version);
    assert.equal(saved.conflicts.patterns[0].message.en, 'Updated owner-routing conflict message.');

    // Bumping the version without editing any conflict content is refused too.
    const unchangedBump = structuredClone(saved.conflicts);
    unchangedBump.version = saved.conflicts.version + 1;
    const catalogUnchanged = structuredClone(saved.catalog);
    catalogUnchanged.conflicts.version = unchangedBump.version;
    catalogUnchanged.conflicts.sha256 = sha256CanonicalJson(unchangedBump);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: catalogUnchanged, conflicts: unchangedBump }),
      'RULE_SCHEMA_INVALID',
    );
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('save enforces file, aggregate count and total byte limits', async () => {
  const dataDir = await createSuiteTempDir('rules-limits-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);

    const hugeGroup = `### Quota checks\n\n${'x'.repeat(RULES_MAX_FILE_BYTES)}\n`;
    const hugeCatalog = structuredClone(defaults.catalog);
    hugeCatalog.groups = hugeCatalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(hugeGroup, 'utf8')) } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: hugeCatalog, groups: { '1': hugeGroup } }),
      'RULES_LIMIT_EXCEEDED',
    );

    const makeExtraCatalog = (count: number, contentFor: (index: number) => string) => {
      const catalog = structuredClone(defaults.catalog);
      const templates: Record<string, string> = {};
      for (let index = 0; index < count; index += 1) {
        const id = `extra-${index}`;
        const text = canonicalizeMarkdown(contentFor(index));
        templates[id] = text;
        catalog.templates.push({
          id,
          role: 'department',
          groups: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
          sha256: sha256HexBytes(Buffer.from(text, 'utf8')),
        });
      }
      return { catalog, templates };
    };

    // 14 existing files + 243 new templates = 257 files, above the 256 file cap.
    const tooMany = makeExtraCatalog(243, (index) => `# Extra ${index}\n`);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: tooMany.catalog, templates: tooMany.templates }),
      'RULES_LIMIT_EXCEEDED',
    );

    // 33 near-1 MiB templates stay under the per-file cap but exceed the 32 MiB total cap.
    const tooBig = makeExtraCatalog(33, (index) => `# Extra ${index}\n${'y'.repeat(1_030_000)}\n`);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: tooBig.catalog, templates: tooBig.templates }),
      'RULES_LIMIT_EXCEEDED',
    );

    assert.deepEqual(snapshotDirectory(rulesDir), before);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('failed rename during save rolls back published files without leftovers', async () => {
  const dataDir = await createSuiteTempDir('rules-rollback-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);

    const editedDepartment = canonicalizeMarkdown('# Systems\n\n- Edited department bullet.\n');
    const editedCatalog = structuredClone(defaults.catalog);
    editedCatalog.templates = editedCatalog.templates.map((template) =>
      template.id === 'systems'
        ? { ...template, sha256: sha256HexBytes(Buffer.from(editedDepartment, 'utf8')) }
        : template);

    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    let injected = false;
    fsModule.renameSync = ((
      from: Parameters<typeof originalRename>[0],
      to: Parameters<typeof originalRename>[1],
    ) => {
      if (
        !injected &&
        String(from).endsWith('.tmp') &&
        String(to).replace(/\\/g, '/').endsWith('/groups/8.md')
      ) {
        injected = true;
        throw new Error('simulated rename failure');
      }
      return originalRename(from, to);
    }) as typeof fsModule.renameSync;
    try {
      await assert.rejects(
        () => saveRulesStore({
          dataDir,
          catalog: editedCatalog,
          templates: { systems: editedDepartment },
        }),
        /simulated rename failure/,
      );
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.equal(injected, true);
    assert.deepEqual(snapshotDirectory(rulesDir), before);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('validation counts empty ATX H1 headings and only strips balanced inline code spans', async () => {
  const dataDir = await createSuiteTempDir('rules-markdown-edge-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const saveMainTemplate = (raw: string): Promise<unknown> => {
      const text = canonicalizeMarkdown(raw);
      const catalog = structuredClone(defaults.catalog);
      catalog.templates = catalog.templates.map((template) =>
        template.id === 'main-coordinator'
          ? { ...template, sha256: sha256HexBytes(Buffer.from(text, 'utf8')) }
          : template);
      return saveRulesStore({
        dataDir,
        catalog,
        templates: { 'main-coordinator': text },
      });
    };

    // Empty ATX H1 headings with 0-3 leading spaces still count as extra H1s.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n#\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n   #\n'),
      'RULE_SCHEMA_INVALID',
    );
    // The same empty heading inside a fenced code block is not a heading.
    const fenced = await saveMainTemplate('# Main Coordinator\n\n```\n#\n```\n');
    assert.equal(
      (fenced as { templates: Record<string, string> }).templates['main-coordinator'],
      '# Main Coordinator\n\n```\n#\n```\n',
    );

    // Unequal backtick runs do not form a code span, so raw HTML is rejected.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\nUse ``<span>inline</span>` here.\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\nUse `<span>inline</span>`` here.\n'),
      'RULE_SCHEMA_INVALID',
    );
    // Balanced single-backtick code spans are allowed; multi-backtick runs are
    // rejected by the private grammar.
    const balanced = await saveMainTemplate('# Main Coordinator\n\nUse `<span>inline</span>` here.\n');
    assert.equal(
      (balanced as { templates: Record<string, string> }).templates['main-coordinator'],
      '# Main Coordinator\n\nUse `<span>inline</span>` here.\n',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\nUse ``<span>inline</span>`` here.\n'),
      'RULE_SCHEMA_INVALID',
    );
    // An unclosed backtick in one block must not pair with a later block and
    // hide raw HTML in between.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`unclosed\n\n<div>x</div>\n\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    // A blank line also ends the block for a code span, while a backtick in a
    // heading cannot pair with a later paragraph.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`unclosed\n\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n## `unclosed\n\n<div>x</div>\n\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    // Raw HTML outside the code span in the same block is still rejected.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`code`<div>x</div>\n'),
      'RULE_SCHEMA_INVALID',
    );
    // A thematic break (and a setext underline) ends the block, so a backtick
    // before it cannot pair with a backtick after raw HTML.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`unclosed\n---\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`unclosed\n***\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`unclosed\nHeading\n===\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    // Blockquote container prefixes are unwrapped: blank quote lines, ATX
    // headings, and thematic breaks inside a blockquote still end the block.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n> `unclosed\n> # heading\n> <div>x</div>\n> `later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n> `unclosed\n>\n> <div>x</div>\n> `later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n> `unclosed\n> ---\n> <div>x</div>\n> `later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    // Quoted fences are rejected under the shared grammar.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n> ```\n> <div>inside</div>\n> ```\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n> `unclosed\n> ```\n> fence\n> ```\n> <div>x</div>\n> `later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    // A list item marker also starts a new block, including nested list
    // markers indented 4+ spaces relative to the container.
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n`unclosed\n- item\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n- `unclosed\n    - nested item\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
    await assertStoreErrorAsync(
      () => saveMainTemplate('# Main Coordinator\n\n1. `unclosed\n    1. nested item\n<div>x</div>\n`later`\n'),
      'RULE_SCHEMA_INVALID',
    );
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runtime load counts raw on-disk Markdown bytes before normalization toward the aggregate limit', async () => {
  const dataDir = await createSuiteTempDir('rules-raw-limit-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const catalog = structuredClone(defaults.catalog);
    const rawPadding = ' '.repeat(900_000);
    const templateCount = Math.ceil(RULES_MAX_TOTAL_BYTES / 900_000) + 2;
    for (let index = 0; index < templateCount; index += 1) {
      const id = `raw-extra-${index}`;
      const canonicalText = `# Raw extra ${index}\n`;
      const rawText = `# Raw extra ${index}${rawPadding}\n`;
      assert.equal(Buffer.byteLength(rawText, 'utf8') <= RULES_MAX_FILE_BYTES, true);
      writeFileSync(path.join(rulesDir, 'templates', `${id}.md`), rawText, 'utf8');
      catalog.templates.push({
        id,
        role: 'department',
        groups: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
        sha256: sha256HexBytes(Buffer.from(canonicalText, 'utf8')),
      });
    }
    writeFileSync(path.join(rulesDir, 'catalog.json'), canonicalJsonBytes(catalog));
    // Canonicalized total is tiny and every file is under its per-file cap,
    // but the raw on-disk Markdown total exceeds the 32 MiB aggregate limit.
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULES_LIMIT_EXCEEDED');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('persistent destination rename failure during save restores exact incumbent files', async () => {
  const dataDir = await createSuiteTempDir('rules-rollback-persistent-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);

    const editedDepartment = canonicalizeMarkdown('# Systems\n\n- Edited department bullet.\n');
    const editedCatalog = structuredClone(defaults.catalog);
    editedCatalog.templates = editedCatalog.templates.map((template) =>
      template.id === 'systems'
        ? { ...template, sha256: sha256HexBytes(Buffer.from(editedDepartment, 'utf8')) }
        : template);

    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    let persistentFailure = false;
    fsModule.renameSync = ((
      from: Parameters<typeof originalRename>[0],
      to: Parameters<typeof originalRename>[1],
    ) => {
      const target = String(to).replace(/\\/g, '/');
      if (
        !persistentFailure &&
        String(from).endsWith('.tmp') &&
        target.endsWith('/groups/8.md')
      ) {
        persistentFailure = true;
        throw new Error('simulated persistent destination rename failure');
      }
      if (persistentFailure) {
        throw new Error('simulated persistent destination rename failure');
      }
      return originalRename(from, to);
    }) as typeof fsModule.renameSync;
    try {
      await assert.rejects(
        () => saveRulesStore({
          dataDir,
          catalog: editedCatalog,
          templates: { systems: editedDepartment },
        }),
        /simulated persistent destination rename failure/,
      );
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.equal(persistentFailure, true);
    assert.equal(existsSync(path.join(rulesDir, 'groups', '8.md')), true);
    assert.deepEqual(snapshotDirectory(rulesDir), before);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

// ---------------------------------------------------------------------------
// Item 339 / 2A shared Markdown grammar, transport and ordering
// ---------------------------------------------------------------------------

function makePrivateForStore(parts: Partial<Record<'title' | 'preface' | 'role' | 'work' | 'never', string>> = {}): string {
  return [
    '<!-- oabc:title -->',
    parts.title ?? '# Store title',
    '<!-- oabc:preface -->',
    parts.preface ?? '',
    '<!-- oabc:role -->',
    parts.role ?? '## Store role',
    '<!-- oabc:work -->',
    parts.work ?? '',
    '<!-- oabc:never -->',
    parts.never ?? '## Never (a/b)',
  ].join('\n');
}

function assertMarkdownError(fn: () => unknown, reason: string, line: number): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof RulesMarkdownError, true, String(error));
    assert.equal((error as RulesMarkdownError).reason, reason);
    assert.equal((error as RulesMarkdownError).line, line);
    return true;
  });
}

test('2A store: scanRulesMarkdown canonical bytes, headings, blocks and transport errors', () => {
  const base = makePrivateForStore({
    title: '# Caf\u00e9',
    work: '- first item\n\n- second item',
  });
  const messy = `\uFEFF${base.replace(/^/, '').replace(/\n/g, '\r\n')}   \r\n`;
  const fromString = scanRulesMarkdown(messy, 'private');
  const fromBytes = scanRulesMarkdown(Buffer.from(messy, 'utf8'), 'private');
  assert.equal(fromString.canonical, `${base.replace(/\n/g, '\n')}\n`.replace(/ +$/gm, ''));
  assert.equal(fromBytes.canonical, fromString.canonical);
  assert.deepEqual(fromString.headings, [
    { level: 1, text: 'Caf\u00e9', line: 2 },
    { level: 2, text: 'Store role', line: 6 },
    { level: 2, text: 'Never (a/b)', line: 12 },
  ]);
  assert.equal(fromString.firstBlock, 'heading');
  assert.equal(fromString.lastBlock, 'heading');
  const sections = fromString.sections!;
  assert.equal(sections.title.markerLine, 1);
  assert.equal(sections.title.trimmedStartLine, 2);
  assert.equal(sections.title.firstBlock, 'heading');
  assert.equal(sections.role.headings[0].text, 'Store role');
  assert.equal(sections.work.firstBlock, 'list');
  assert.equal(sections.work.lastBlock, 'list');
  assert.equal(sections.preface.firstBlock, null);
  assert.equal(sections.preface.text, '');

  const soulList = scanRulesMarkdown('- one\n\n- two\n', 'soul');
  assert.equal(soulList.firstBlock, 'list');
  assert.equal(soulList.lastBlock, 'list');
  const soulParagraph = scanRulesMarkdown('- one\n\nparagraph', 'soul');
  assert.equal(soulParagraph.firstBlock, 'list');
  assert.equal(soulParagraph.lastBlock, 'paragraph');
  assert.deepEqual(
    scanRulesMarkdown('paragraph\nmore\n', 'soul').headings,
    [],
  );
  assert.equal(scanRulesMarkdown('```\n## Not heading\n```\n', 'soul').firstBlock, 'fence');
  assert.equal(scanRulesMarkdown('* * *\n', 'soul').firstBlock, 'break');

  // BOM/CRLF line count and transport reasons.
  const bytesLine2 = Buffer.concat([
    Buffer.from('<!-- oabc:title -->\r\n# Bad '),
    Buffer.from([0xff]),
    Buffer.from('\r\n<!-- oabc:preface -->\r\n<!-- oabc:role -->\r\n## R\r\n<!-- oabc:work -->\r\n<!-- oabc:never -->\r\n## Never (a/b)'),
  ]);
  assertMarkdownError(() => scanRulesMarkdown(bytesLine2, 'private'), 'ENCODING', 2);
  assertMarkdownError(() => scanRulesMarkdown(makePrivateForStore({ title: '# Bad\uD800' }), 'private'), 'ENCODING', 2);
  assertMarkdownError(() => scanRulesMarkdown('\uFEFF\uFEFF' + base, 'private'), 'BOM', 1);
  assertMarkdownError(() => scanRulesMarkdown(base.replace('# Caf\u00e9', '# Caf\u00e9\u0000title'), 'private'), 'CONTROL', 2);
  assertMarkdownError(() => scanRulesMarkdown(base.replace('# Caf\u00e9', '# Caf\u00e9\u2028title'), 'private'), 'CONTROL', 2);
  assertMarkdownError(() => scanRulesMarkdown(base.replace('# Caf\u00e9', '# Caf\u00e9\ttitle'), 'private'), 'TAB', 2);
  assertMarkdownError(() => scanRulesMarkdown(base.replace('- first item', '- first\titem'), 'private'), 'TAB', 8);
  assertMarkdownError(() => scanRulesMarkdown(base.replace('- first item', '- first item\t'), 'private'), 'TAB', 8);
  assertMarkdownError(
    () => scanRulesMarkdown(`\uFEFF${base.replace(/\n/g, '\r\n').replace('# Caf\u00e9', '# Caf\u00e9\u0000title')}`, 'private'),
    'CONTROL',
    2,
  );
  assertMarkdownError(() => scanRulesMarkdown('x'.repeat(RULES_MAX_FILE_BYTES + 1), 'soul'), 'BYTE_LIMIT', 1);
  assertMarkdownError(() => scanRulesMarkdown(42 as unknown as string, 'soul'), 'INPUT_TYPE', 1);

  // canonicalizeMarkdown maps transport errors to RulesStoreError with diagnostic.
  assert.throws(
    () => canonicalizeMarkdown('a\tb'),
    (error: unknown) => error instanceof RulesStoreError
      && error.code === 'RULE_SCHEMA_INVALID'
      && error.diagnostic?.reason === 'TAB'
      && error.diagnostic?.line === 1,
  );
});

test('2A store: shared scanner rejects the grammar matrix with exact reasons and lines', () => {
  const cases: Array<[string, string, number]> = [
    ['Title\n===', 'SETEXT_OR_EMPTY_LIST', 2],
    ['Title\n--', 'SETEXT_OR_EMPTY_LIST', 2],
    ['---', 'THEMATIC_BREAK', 1],
    ['- - -', 'THEMATIC_BREAK', 1],
    ['-  -  -', 'THEMATIC_BREAK', 1],
    ['*  *  *', 'THEMATIC_BREAK', 1],
    ['___', 'THEMATIC_BREAK', 1],
    ['-', 'LIST_SYNTAX', 1],
    ['- ---', 'LIST_SYNTAX', 1],
    ['- - texto', 'LIST_SYNTAX', 1],
    ['- > quote', 'LIST_SYNTAX', 1],
    ['+ item', 'LIST_SYNTAX', 1],
    ['1. item', 'LIST_SYNTAX', 1],
    ['> quote', 'QUOTE', 1],
    ['  ## A', 'HEADING_IN_CONTAINER', 1],
    ['> ## A', 'HEADING_IN_CONTAINER', 1],
    ['- ## A', 'HEADING_IN_CONTAINER', 1],
    ['- > ## A', 'HEADING_IN_CONTAINER', 1],
    [`${'> '.repeat(65)}## A`, 'HEADING_IN_CONTAINER', 1],
    [`${'- '.repeat(65)}## A`, 'HEADING_IN_CONTAINER', 1],
    [`${'1. '.repeat(65)}## A`, 'HEADING_IN_CONTAINER', 1],
    ['    code', 'INDENTATION', 1],
    ['  - nested', 'INDENTATION', 1],
    ['- item\nlazy', 'LIST_CONTINUATION', 2],
    ['~~~\ncode\n~~~', 'FENCE_SYNTAX', 1],
    ['````\ncode\n````', 'FENCE_SYNTAX', 1],
    ['```1abc\ncode\n```', 'FENCE_SYNTAX', 1],
    ['```a2345678901234567890123456789012345\ncode\n```', 'FENCE_SYNTAX', 1],
    ['```text extra\ncode\n```', 'FENCE_SYNTAX', 1],
    ['```\n```text\n```', 'FENCE_SYNTAX', 2],
    ['```\n````\n```', 'FENCE_SYNTAX', 2],
    ['```\n  ```\n```', 'FENCE_SYNTAX', 2],
    ['```\ncode', 'FENCE_UNCLOSED', 1],
    ['#', 'HEADING_SYNTAX', 1],
    ['##  Name', 'HEADING_SYNTAX', 1],
    ['#Name', 'HEADING_SYNTAX', 1],
    ['####### Name', 'HEADING_SYNTAX', 1],
    ['## Name #', 'HEADING_SYNTAX', 1],
    ['## A & B', 'HEADING_SYNTAX', 1],
    ['`a\nb`', 'INLINE_CODE', 1],
    ['Use ``x``', 'INLINE_CODE', 1],
    ['[x]', 'LINK_SYNTAX', 1],
    ['<div>x</div>', 'HTML_OR_ANGLE', 1],
    ['\\`<span>\\`', 'HTML_OR_ANGLE', 1],
  ];
  for (const [input, reason, line] of cases) {
    assertMarkdownError(() => scanRulesMarkdown(input, 'soul'), reason, line);
  }

  // Accepted forms.
  assert.equal(scanRulesMarkdown('* * *\n', 'soul').firstBlock, 'break');
  assert.equal(scanRulesMarkdown('```\n    ```\n```\n', 'soul').firstBlock, 'fence');
  assert.equal(scanRulesMarkdown('```text\n<div>x</div>\n> quote\n## ignored\n```\n', 'soul').headings.length, 0);
  assert.equal(scanRulesMarkdown('- **Strong** item\n', 'soul').firstBlock, 'list');
  assert.equal(scanRulesMarkdown('Line with <ORCA_JOBS_DIR> token.\n', 'soul').firstBlock, 'paragraph');
  assert.equal(scanRulesMarkdown('Path `C:\\dir\\` here\n', 'soul').firstBlock, 'paragraph');
  assert.equal(scanRulesMarkdown('Use `<UNKNOWN_TOKEN>` here\n', 'soul').firstBlock, 'paragraph');
});

test('2A store: missing-delimiter EOF is the line after the last real line for strings and bytes', () => {
  const draft = '<!-- oabc:title -->\n# Three lines\n\n';
  assertMarkdownError(() => scanRulesMarkdown(draft, 'private'), 'DELIMITER', 4);
  assertMarkdownError(() => scanRulesMarkdown(Buffer.from(draft, 'utf8'), 'private'), 'DELIMITER', 4);

  const crlfDraft = '<!-- oabc:title -->\r\n# Three lines\r\n\r\n';
  assertMarkdownError(() => scanRulesMarkdown(crlfDraft, 'private'), 'DELIMITER', 4);
  assertMarkdownError(() => scanRulesMarkdown(Buffer.from(crlfDraft, 'utf8'), 'private'), 'DELIMITER', 4);
});

test('2A store: Markdown diagnostics include file source and BYTE_LIMIT line 1 for oversized files', async () => {
  const invalidGroup = '### Quota checks\n\n<span>bad</span>\n';
  const invalidTemplate = '# Systems\n\n<span>bad</span>\n';
  const dir = await createSuiteTempDir('rules-2a-source-');
  try {
    const defaults = await seedRulesStore({ dataDir: dir });
    const rulesDir = path.join(dir, 'rules');
    const group1Catalog = structuredClone(defaults.catalog);
    group1Catalog.groups = group1Catalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(invalidGroup, 'utf8')) } : group);
    const templateCatalog = structuredClone(defaults.catalog);
    templateCatalog.templates = templateCatalog.templates.map((entry) =>
      entry.id === 'systems' ? { ...entry, sha256: sha256HexBytes(Buffer.from(invalidTemplate, 'utf8')) } : entry);

    await assert.rejects(
      () => saveRulesStore({ dataDir: dir, catalog: group1Catalog, groups: { '1': invalidGroup } }),
      (error: unknown) => error instanceof RulesStoreError
        && error.code === 'RULE_SCHEMA_INVALID'
        && error.diagnostic?.reason === 'HTML_OR_ANGLE'
        && error.diagnostic?.line === 3
        && error.diagnostic?.source === 'group:1',
    );
    await assert.rejects(
      () => saveRulesStore({ dataDir: dir, catalog: templateCatalog, templates: { systems: invalidTemplate } }),
      (error: unknown) => error instanceof RulesStoreError
        && error.code === 'RULE_SCHEMA_INVALID'
        && error.diagnostic?.reason === 'HTML_OR_ANGLE'
        && error.diagnostic?.line === 3
        && error.diagnostic?.source === 'template:systems',
    );

    // Runtime load errors carry the same source.
    writeFileSync(path.join(rulesDir, 'groups', '1.md'), invalidGroup, 'utf8');
    writeFileSync(path.join(rulesDir, 'catalog.json'), canonicalJsonBytes(group1Catalog));
    assert.throws(
      () => loadRulesStore({ dataDir: dir }),
      (error: unknown) => error instanceof RulesStoreError
        && error.diagnostic?.reason === 'HTML_OR_ANGLE'
        && error.diagnostic?.line === 3
        && error.diagnostic?.source === 'group:1',
    );

    const loadTemplateDir = await createSuiteTempDir('rules-2a-source-template-');
    try {
      await seedRulesStore({ dataDir: loadTemplateDir });
      const loadTemplateRules = path.join(loadTemplateDir, 'rules');
      writeFileSync(path.join(loadTemplateRules, 'templates', 'systems.md'), invalidTemplate, 'utf8');
      writeFileSync(path.join(loadTemplateRules, 'catalog.json'), canonicalJsonBytes(templateCatalog));
      assert.throws(
        () => loadRulesStore({ dataDir: loadTemplateDir }),
        (error: unknown) => error instanceof RulesStoreError
          && error.diagnostic?.reason === 'HTML_OR_ANGLE'
          && error.diagnostic?.line === 3
          && error.diagnostic?.source === 'template:systems',
      );
    } finally {
      await cleanupSuiteTempDir(loadTemplateDir);
    }

    // Oversized Markdown on load: RULES_LIMIT_EXCEEDED with BYTE_LIMIT line 1 + source.
    const oversizedDir = await createSuiteTempDir('rules-2a-oversized-');
    try {
      await seedRulesStore({ dataDir: oversizedDir });
      const oversizedRules = path.join(oversizedDir, 'rules');
      writeFileSync(
        path.join(oversizedRules, 'groups', '1.md'),
        Buffer.alloc(RULES_MAX_FILE_BYTES + 1, 0x78),
      );
      assert.throws(
        () => loadRulesStore({ dataDir: oversizedDir }),
        (error: unknown) => error instanceof RulesStoreError
          && error.code === 'RULES_LIMIT_EXCEEDED'
          && error.diagnostic?.reason === 'BYTE_LIMIT'
          && error.diagnostic?.line === 1
          && error.diagnostic?.source === 'group:1',
      );
    } finally {
      await cleanupSuiteTempDir(oversizedDir);
    }

    // Oversized Markdown on save uses the same BYTE_LIMIT line 1 diagnostic with source.
    const saveOversizedDir = await createSuiteTempDir('rules-2a-oversized-save-');
    try {
      await seedRulesStore({ dataDir: saveOversizedDir });
      const hugeGroup = `### Quota checks\n\n${'x'.repeat(RULES_MAX_FILE_BYTES)}\n`;
      const hugeCatalog = structuredClone(defaults.catalog);
      hugeCatalog.groups = hugeCatalog.groups.map((group) =>
        group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(hugeGroup, 'utf8')) } : group);
      await assert.rejects(
        () => saveRulesStore({ dataDir: saveOversizedDir, catalog: hugeCatalog, groups: { '1': hugeGroup } }),
        (error: unknown) => error instanceof RulesStoreError
          && error.code === 'RULES_LIMIT_EXCEEDED'
          && error.diagnostic?.reason === 'BYTE_LIMIT'
          && error.diagnostic?.line === 1
          && error.diagnostic?.source === 'group:1',
      );
    } finally {
      await cleanupSuiteTempDir(saveOversizedDir);
    }
  } finally {
    await cleanupSuiteTempDir(dir);
  }
});

test('2A store: save/load wrappers check template/group headings and first-error ordering', async () => {
  const dataDir = await createSuiteTempDir('rules-2a-order-');
  try {
    const defaults = await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');

    // Custom template with H2/H3 and a group with a deeper subordinate heading save fine.
    const customTemplate = '# Custom template\n\n## Template section\n\n### Template subsection\n';
    const customGroup1 = `${defaults.groups['1']}\n#### Subordinate quota detail\n`;
    const catalog = structuredClone(defaults.catalog);
    catalog.templates.push({
      id: 'custom-template',
      role: 'department',
      groups: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      sha256: sha256HexBytes(Buffer.from(customTemplate, 'utf8')),
    });
    catalog.groups = catalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(customGroup1, 'utf8')) } : group);
    const saved = await saveRulesStore({
      dataDir,
      catalog,
      groups: { '1': customGroup1 },
      templates: { 'custom-template': customTemplate },
    });
    assert.equal(saved.templates['custom-template'], customTemplate);
    assert.equal(saved.groups['1'], customGroup1);

    // Default template exact heading is wrapper metadata.
    const wrongDefaultCatalog = structuredClone(catalog);
    const wrongDefault = '# Systems renamed\n';
    wrongDefaultCatalog.templates = wrongDefaultCatalog.templates.map((entry) =>
      entry.id === 'systems' ? { ...entry, sha256: sha256HexBytes(Buffer.from(wrongDefault, 'utf8')) } : entry);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: wrongDefaultCatalog,
        templates: { systems: wrongDefault },
      }),
      'RULE_SCHEMA_INVALID',
    );
    await assert.rejects(
      () => saveRulesStore({ dataDir, catalog: wrongDefaultCatalog, templates: { systems: wrongDefault } }),
      (error: unknown) => error instanceof RulesStoreError
        && error.diagnostic?.reason === 'HEADING_POSITION'
        && error.diagnostic?.line === 1
        && error.diagnostic?.source === 'template:systems',
    );

    // Group first line must match the catalog heading metadata.
    const wrongGroupCatalog = structuredClone(saved.catalog);
    const wrongGroup = '### Other heading\n\n- item\n';
    wrongGroupCatalog.groups = wrongGroupCatalog.groups.map((group) =>
      group.id === '2' ? { ...group, sha256: sha256HexBytes(Buffer.from(wrongGroup, 'utf8')) } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: wrongGroupCatalog, groups: { '2': wrongGroup } }),
      'RULE_SCHEMA_INVALID',
    );

    // Same-level subordinate heading in a group is a heading-position error.
    const groupSameLevel = '### Quota checks\n\n### Same level\n';
    const sameLevelCatalog = structuredClone(saved.catalog);
    sameLevelCatalog.groups = sameLevelCatalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(groupSameLevel, 'utf8')) } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: sameLevelCatalog, groups: { '1': groupSameLevel } }),
      'RULE_SCHEMA_INVALID',
    );

    // General file wrong grammar AND digest: grammar wins on save and load.
    const invalidGrammar = '### Quota checks\n\n<span>bad</span>\n';
    const bothBadCatalog = structuredClone(saved.catalog);
    bothBadCatalog.groups = bothBadCatalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: 'a'.repeat(64) } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({ dataDir, catalog: bothBadCatalog, groups: { '1': invalidGrammar } }),
      'RULE_SCHEMA_INVALID',
    );
    await assert.rejects(
      () => saveRulesStore({ dataDir, catalog: bothBadCatalog, groups: { '1': invalidGrammar } }),
      (error: unknown) => error instanceof RulesStoreError
        && error.diagnostic?.reason === 'HTML_OR_ANGLE'
        && error.diagnostic?.line === 3
        && error.diagnostic?.source === 'group:1',
    );

    // Load picks grammar before digest for a general file.
    const loadDir = await createSuiteTempDir('rules-2a-load-order-');
    try {
      await seedRulesStore({ dataDir: loadDir });
      const loadRulesDir = path.join(loadDir, 'rules');
      writeFileSync(path.join(loadRulesDir, 'groups', '1.md'), invalidGrammar, 'utf8');
      const loadCatalogPath = path.join(loadRulesDir, 'catalog.json');
      const loadCatalog = JSON.parse(readFileSync(loadCatalogPath, 'utf8')) as ReturnType<typeof sanitizeCatalog>;
      loadCatalog.groups = loadCatalog.groups.map((group) =>
        group.id === '1' ? { ...group, sha256: 'a'.repeat(64) } : group);
      writeFileSync(loadCatalogPath, canonicalJsonBytes(loadCatalog));
      assert.throws(
        () => loadRulesStore({ dataDir: loadDir }),
        (error: unknown) => error instanceof RulesStoreError
          && error.code === 'RULE_SCHEMA_INVALID'
          && error.diagnostic?.reason === 'HTML_OR_ANGLE'
          && error.diagnostic?.line === 3
          && error.diagnostic?.source === 'group:1',
      );
    } finally {
      await cleanupSuiteTempDir(loadDir);
    }

    // Group 8 declared digest changed: lock error before size/markdown checks.
    const declaredWrong = structuredClone(saved.catalog);
    declaredWrong.groups = declaredWrong.groups.map((group) =>
      group.id === '8' ? { ...group, sha256: 'b'.repeat(64) } : group);
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: declaredWrong,
        groups: { '8': 'x'.repeat(RULES_MAX_FILE_BYTES + 1) },
      }),
      'RULE_LOCKED_GROUP',
    );

    // Group 8 declared digest still pinned but transport invalid: transport error wins.
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: saved.catalog,
        groups: { '8': Buffer.from([0xc3, 0x28]) },
      }),
      'RULE_SCHEMA_INVALID',
    );
    await assert.rejects(
      () => saveRulesStore({
        dataDir,
        catalog: saved.catalog,
        groups: { '8': `## Cleanup after every job\n\tbad\n` },
      }),
      (error: unknown) => error instanceof RulesStoreError
        && error.diagnostic?.reason === 'TAB'
        && error.diagnostic?.line === 2
        && error.diagnostic?.source === 'group:8',
    );

    // Group 8 canonical bytes differ from pin AND grammar is bad: lock error wins grammar.
    const changedGroup8 = '## Cleanup after every job\n\n<span>raw</span>\n';
    await assertStoreErrorAsync(
      () => saveRulesStore({
        dataDir,
        catalog: saved.catalog,
        groups: { '8': changedGroup8 },
      }),
      'RULE_LOCKED_GROUP',
    );

    // Load: Group 8 invalid UTF-8 with catalog still pinned -> transport error wins.
    const loadG8Dir = await createSuiteTempDir('rules-2a-load-g8-');
    try {
      await seedRulesStore({ dataDir: loadG8Dir });
      const loadG8Rules = path.join(loadG8Dir, 'rules');
      const loadG8Path = path.join(loadG8Rules, 'groups', '8.md');
      const originalG8 = readFileSync(loadG8Path);
      writeFileSync(loadG8Path, Buffer.from([0xc3, 0x28]));
      assert.throws(
        () => loadRulesStore({ dataDir: loadG8Dir }),
        (error: unknown) => error instanceof RulesStoreError
          && error.diagnostic?.reason === 'ENCODING'
          && error.diagnostic?.line === 1,
      );

      writeFileSync(loadG8Path, originalG8);
      writeFileSync(loadG8Path, changedGroup8, 'utf8');
      assertStoreError(() => loadRulesStore({ dataDir: loadG8Dir }), 'RULE_DIGEST_MISMATCH');
    } finally {
      await cleanupSuiteTempDir(loadG8Dir);
    }
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

/** Visible-space notation of the R8 tables in docs/design/oabc-2a-private-markdown-grammar.md. */
const r8 = (text: string): string => text.replace(/␠/g, ' ');

function r8Scan(input: string | Uint8Array, kind: RulesMarkdownKind): string {
  try {
    const scan = scanRulesMarkdown(input, kind);
    return `ACCEPT ${scan.firstBlock}/${scan.lastBlock}`;
  } catch (error) {
    if (!(error instanceof RulesMarkdownError)) throw error;
    return `${error.reason} ${error.line}`;
  }
}

const R8_EOF_DIRECT: ReadonlyArray<readonly [string, string, number]> = [
  ['E01', '', 1],
  ['E02', 'a', 2],
  ['E03', 'a\n', 2],
  ['E04', 'a\n\n', 3],
  ['E05', 'a\n\n\n', 4],
  ['E06', '\n', 2],
  ['E07', '\n\n\n', 4],
  ['E08', 'a\nb', 3],
  ['E09', 'a\nb\n', 3],
  ['E10', 'a\n␠␠\n', 3],
  ['E11', 'a\n␠␠', 3],
  ['E12', '\ufeff', 1],
  ['E13', '\ufeffa', 2],
  ['E14', '\ufeffa\n', 2],
  ['E15', '\ufeff\n', 2],
  ['E16', '\ufeffa\n\n\n', 4],
];
for (const [id, lf, expected] of R8_EOF_DIRECT) {
  test(`2A R8 ${id}: markdownEofLine`, () => {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = r8(lf).replace(/\n/g, newline);
      assert.equal(markdownEofLine(text), expected);
      assert.equal(markdownEofLine(Buffer.from(text, 'utf8')), expected);
    }
  });
}

const R8_EOF_MIXED: ReadonlyArray<readonly [string, string, number]> = [
  ['E41', 'a\r\n\rb\n', 4],
  ['E42', 'a\n\r', 3],
  ['E43', 'a\r\r\n', 3],
  ['E44', 'a\r\n\n', 3],
];
for (const [id, text, expected] of R8_EOF_MIXED) {
  test(`2A R8 ${id}: markdownEofLine with mixed line endings`, () => {
    assert.equal(markdownEofLine(text), expected);
    assert.equal(markdownEofLine(Buffer.from(text, 'utf8')), expected);
  });
}

const R8_EOF_PRIVATE: ReadonlyArray<readonly [string, string, number]> = [
  ['E21', '', 1],
  ['E22', '\n', 2],
  ['E23', '\n\n\n', 4],
  ['E24', '⟦title⟧', 2],
  ['E25', '⟦title⟧\n', 2],
  ['E26', '⟦title⟧\n#␠T', 3],
  ['E27', '⟦title⟧\n#␠T\n', 3],
  ['E28', '⟦title⟧\n#␠T\n\n', 4],
  ['E29', '⟦title⟧\n#␠T\n\n\n', 5],
  ['E30', '⟦title⟧\n#␠T\n␠␠\n', 4],
  ['E31', '\ufeff⟦title⟧\n#␠T', 3],
  ['E32', '\ufeff⟦title⟧\n#␠T\n', 3],
  ['E33', '\ufeff⟦title⟧\n#␠T\n\n\n', 5],
  ['E34', '\ufeff', 1],
  ['E35', '\ufeff\n\n\n', 4],
];
for (const [id, lf, expected] of R8_EOF_PRIVATE) {
  test(`2A R8 ${id}: missing delimiter points at EOF`, () => {
    for (const newline of ['\n', '\r\n', '\r']) {
      const text = r8(lf).replace('⟦title⟧', '<!-- oabc:title -->').replace(/\n/g, newline);
      assert.equal(r8Scan(text, 'private'), `DELIMITER ${expected}`);
      assert.equal(r8Scan(Buffer.from(text, 'utf8'), 'private'), `DELIMITER ${expected}`);
    }
  });
}

const R8_MARKER_LINES: ReadonlyArray<readonly [string, string, string]> = [
  ['T01', '-␠-␠-', 'THEMATIC_BREAK'],
  ['T02', '-␠-␠␠-', 'THEMATIC_BREAK'],
  ['T03', '-␠-␠␠␠-␠-', 'THEMATIC_BREAK'],
  ['T04', '-␠-␠-␠␠-', 'THEMATIC_BREAK'],
  ['T05', '-␠␠-␠-', 'THEMATIC_BREAK'],
  ['T06', '-␠␠-␠␠-', 'THEMATIC_BREAK'],
  ['T07', '-␠␠␠␠-␠␠␠␠-', 'THEMATIC_BREAK'],
  ['T08', '-␠---', 'LIST_SYNTAX'],
  ['T09', '-␠--', 'LIST_SYNTAX'],
  ['T10', '-␠--␠-', 'LIST_SYNTAX'],
  ['T11', '-␠-␠--', 'LIST_SYNTAX'],
  ['T12', '-␠-␠␠--', 'LIST_SYNTAX'],
  ['T13', '-␠␠---', 'THEMATIC_BREAK'],
  ['T14', '-␠␠-␠--', 'THEMATIC_BREAK'],
  ['T15', '--␠-', 'THEMATIC_BREAK'],
  ['T16', '---␠-', 'THEMATIC_BREAK'],
  ['T17', '---', 'THEMATIC_BREAK'],
  ['T18', '----', 'THEMATIC_BREAK'],
  ['T19', '--', 'SETEXT_OR_EMPTY_LIST'],
  ['T20', '-', 'LIST_SYNTAX'],
  ['T21', '-␠-', 'LIST_SYNTAX'],
  ['T22', '-␠␠-', 'LIST_SYNTAX'],
  ['T23', '-␠-␠texto', 'LIST_SYNTAX'],
  ['T24', '*␠*␠*', 'ACCEPT break'],
  ['T25', '*␠*␠␠*', 'THEMATIC_BREAK'],
  ['T26', '*␠␠*␠*', 'THEMATIC_BREAK'],
  ['T27', '*␠␠*␠␠*', 'THEMATIC_BREAK'],
  ['T28', '*␠*␠*␠*', 'THEMATIC_BREAK'],
  ['T29', '***', 'THEMATIC_BREAK'],
  ['T30', '**␠*', 'THEMATIC_BREAK'],
  ['T31', '*␠***', 'THEMATIC_BREAK'],
  ['T32', '*␠**', 'THEMATIC_BREAK'],
  ['T33', '**', 'ACCEPT paragraph'],
  ['T34', '*', 'LIST_SYNTAX'],
  ['T35', '*␠*', 'LIST_SYNTAX'],
  ['T36', '*␠*␠texto', 'LIST_SYNTAX'],
  ['T37', '_␠_␠_', 'THEMATIC_BREAK'],
  ['T38', '_␠␠_␠_', 'THEMATIC_BREAK'],
  ['T39', '_␠_␠␠_', 'THEMATIC_BREAK'],
  ['T40', '___', 'THEMATIC_BREAK'],
  ['T41', '__␠_', 'THEMATIC_BREAK'],
  ['T42', '_␠___', 'THEMATIC_BREAK'],
  ['T43', '__', 'ACCEPT paragraph'],
  ['T44', '_', 'ACCEPT paragraph'],
  ['T45', '_␠_', 'ACCEPT paragraph'],
  ['T46', '-␠*␠-', 'LIST_SYNTAX'],
  ['T47', '*␠-␠*', 'LIST_SYNTAX'],
  ['T48', '_␠-␠_', 'ACCEPT paragraph'],
  ['T49', '-␠_␠-', 'ACCEPT list'],
  ['T50', '-␠_␠_␠_', 'LIST_SYNTAX'],
  ['T51', '-␠*␠*␠*', 'LIST_SYNTAX'],
  ['T52', '-␠***', 'LIST_SYNTAX'],
  ['T53', '--␠*', 'ACCEPT paragraph'],
  ['T54', '-*-', 'ACCEPT paragraph'],
  ['T55', '===', 'SETEXT_OR_EMPTY_LIST'],
  ['T56', '=', 'SETEXT_OR_EMPTY_LIST'],
  ['T57', '=␠=', 'ACCEPT paragraph'],
  ['T58', '-␠=', 'LIST_SYNTAX'],
  ['T59', '-␠=␠=', 'ACCEPT list'],
];
for (const [id, visible, expected] of R8_MARKER_LINES) {
  test(`2A R8 ${id}: marker line ${visible}`, () => {
    const line = r8(visible);
    const block = expected.startsWith('ACCEPT ') ? expected.slice('ACCEPT '.length) : null;
    const result = block === null ? `${expected} 1` : `ACCEPT ${block}/${block}`;
    for (const trailing of ['', ' ', '  ']) assert.equal(r8Scan(line + trailing, 'soul'), result);
    for (const leading of [' ', '  ', '   ', '    ']) {
      assert.equal(r8Scan(leading + line, 'soul'), 'INDENTATION 1');
    }
    assert.equal(r8Scan(['```', line, '```'].join('\n'), 'soul'), 'ACCEPT fence/fence');
  });
}

const R8_MARKER_DOCUMENTS: ReadonlyArray<readonly [string, string, string]> = [
  ['T71', 'Title\n---', 'THEMATIC_BREAK 2'],
  ['T72', 'Title\n--', 'SETEXT_OR_EMPTY_LIST 2'],
  ['T73', 'Title\n===', 'SETEXT_OR_EMPTY_LIST 2'],
  ['T74', '-␠a\n-␠-␠␠-', 'THEMATIC_BREAK 2'],
  ['T75', '-␠a\n*␠*␠*\n-␠b', 'ACCEPT list/list'],
  ['T76', '-␠-␠-␠#␠A', 'HEADING_IN_CONTAINER 1'],
  ['T77', '*␠*␠*␠##␠A', 'HEADING_IN_CONTAINER 1'],
  ['T78', '␠-␠-␠#␠A', 'HEADING_IN_CONTAINER 1'],
  ['T79', '```\n-␠-␠␠-\n␠␠␠␠-␠---\n```', 'ACCEPT fence/fence'],
  ['T80', '-␠-␠␠-\n```\nx', 'THEMATIC_BREAK 1'],
];
for (const [id, visible, expected] of R8_MARKER_DOCUMENTS) {
  test(`2A R8 ${id}: marker lines in a document`, () => {
    assert.equal(r8Scan(r8(visible), 'soul'), expected);
  });
}

// 'ACCEPT' rows only assert that the scan succeeds.
const R8_READINGS: ReadonlyArray<readonly [string, RulesMarkdownKind, string, string]> = [
  ['A01', 'soul', '\\`x', 'ACCEPT'],
  ['A01', 'soul', '\\`a`', 'INLINE_CODE 1'],
  ['A01', 'soul', '\\\\`a`', 'ACCEPT'],
  ['A01', 'soul', '\\`<b>\\`', 'HTML_OR_ANGLE 1'],
  ['A02', 'soul', '\\[x]', 'LINK_SYNTAX 1'],
  ['A02', 'soul', '\\<b>', 'HTML_OR_ANGLE 1'],
  ['A02', 'soul', '&lt;b&#91;', 'ACCEPT'],
  ['A03', 'soul', '`a``b`', 'ACCEPT'],
  ['A03', 'soul', '``', 'INLINE_CODE 1'],
  ['A03', 'soul', '`␠`', 'ACCEPT'],
  ['A03', 'soul', '-␠``x``', 'INLINE_CODE 1'],
  ['A04', 'soul', '-␠#tag', 'ACCEPT'],
  ['A04', 'soul', '-␠#', 'HEADING_IN_CONTAINER 1'],
  ['A04', 'soul', '-␠#␠A', 'HEADING_IN_CONTAINER 1'],
  ['A04', 'soul', '#tag', 'HEADING_SYNTAX 1'],
  ['A05', 'soul', '-␠item\n[x]', 'LIST_CONTINUATION 2'],
  ['A05', 'soul', '-␠item\n|␠a␠|', 'LIST_CONTINUATION 2'],
  ['A05', 'soul', '-␠item\n#␠H', 'ACCEPT'],
  ['A05', 'soul', '-␠item\n```\nx\n```', 'ACCEPT'],
  ['A05', 'soul', '-␠a\n\n\n-␠b', 'ACCEPT'],
  ['A06', 'soul', '>##␠A', 'HEADING_IN_CONTAINER 1'],
  ['A06', 'soul', '>##A', 'QUOTE 1'],
  ['A06', 'soul', '>', 'QUOTE 1'],
  ['A07', 'soul', '\u00a0-␠x', 'ACCEPT'],
  ['A07', 'soul', '-\u00a0x', 'ACCEPT'],
  ['A07', 'soul', '##␠\u00a0A', 'ACCEPT'],
  ['A07', 'soul', '\u3000x', 'ACCEPT'],
  ['A08', 'soul', '##␠A␠␠B', 'ACCEPT'],
  ['A08', 'soul', '##␠␠A', 'HEADING_SYNTAX 1'],
  ['A08', 'soul', '##␠A␠␠', 'ACCEPT'],
  ['A09', 'soul', '0)␠x', 'LIST_SYNTAX 1'],
  ['A09', 'soul', '1.', 'LIST_SYNTAX 1'],
  ['A09', 'soul', '1.x', 'ACCEPT'],
  ['A09', 'soul', '1234567890.␠x', 'ACCEPT'],
  ['A10', 'soul', '```\n~~~\n```', 'ACCEPT'],
  ['A10', 'soul', '~~', 'ACCEPT'],
  ['A10', 'soul', '~~~~', 'FENCE_SYNTAX 1'],
  ['A10', 'soul', '```\nx\n```␠␠', 'ACCEPT'],
  ['A10', 'soul', '```\n␠␠␠␠````\n```', 'ACCEPT'],
  ['A10', 'soul', '```\n```x\n```', 'FENCE_SYNTAX 2'],
  ['A11', 'private', '<!--␠oabc:title␠-->\n#␠T\n```\n<!--␠oabc:never␠-->', 'FENCE_UNCLOSED 3'],
  ['A11', 'private', '<!--␠oabc:title␠-->\n#␠T\n```\n<!--␠oabc:nevr␠-->', 'DELIMITER 4'],
  ['A11', 'soul', '```\n<!--␠oabc:title␠-->\n```', 'DELIMITER 2'],
  ['A11', 'template', '#␠D\n```\n<!--␠oabc:title␠-->\n```', 'DELIMITER 3'],
  ['A11', 'soul', 'x␠<!--␠oabc:title␠-->', 'DELIMITER 1'],
  ['A12', 'private', '␠<!--␠oabc:title␠-->', 'DELIMITER 1'],
  ['A12', 'private', '␠␠␠␠x', 'DELIMITER 1'],
  ['A12', 'private', '\n[x]\n<!--␠oabc:title␠-->', 'DELIMITER 2'],
  ['A13', 'private', '<!--␠oabc:title␠-->\ntext', 'DELIMITER 3'],
  ['A13', 'private', '<!--␠oabc:title␠-->\n<!--␠oabc:preface␠-->', 'HEADING_POSITION 1'],
  ['A13', 'private', '<!--␠oabc:title␠-->\n<!--␠oabc:never␠-->', 'DELIMITER 2'],
  ['A14', 'private', '<!--␠oabc:title␠-->\ntext\n#␠T', 'HEADING_POSITION 3'],
  ['A14', 'private', '<!--␠oabc:title␠-->\ntext\n<!--␠oabc:preface␠-->', 'HEADING_POSITION 1'],
  ['A14', 'private', '<!--␠oabc:title␠-->\n[x]\n#␠T', 'LINK_SYNTAX 2'],
  ['A15', 'private', '<!--␠oabc:title␠-->\n#␠T\n#U', 'HEADING_SYNTAX 3'],
  ['A15', 'private', '<!--␠oabc:title␠-->\n#␠T\n#␠U', 'HEADING_POSITION 3'],
  ['A16', 'template', '', 'HEADING_POSITION 1'],
  ['A16', 'template', '\n#␠D', 'HEADING_POSITION 1'],
  ['A16', 'template', '␠#␠D', 'HEADING_POSITION 1'],
  ['A16', 'template', '[x]\n#␠D', 'HEADING_POSITION 1'],
  ['A16', 'template', '#D', 'HEADING_SYNTAX 1'],
  ['A16', 'template', '##␠D', 'HEADING_POSITION 1'],
  ['A17', 'group', '###␠G\n#####␠I\n####␠J', 'ACCEPT'],
  ['A17', 'group', '###␠G\n###␠H', 'HEADING_POSITION 2'],
  ['A17', 'template', '#␠D\n######␠x\n##␠y', 'ACCEPT'],
  ['A18', 'soul', '##␠How␠I␠work\n#␠A\n#␠B', 'ACCEPT'],
  ['A18', 'soul', '', 'ACCEPT'],
  ['A18', 'soul', '\n', 'ACCEPT'],
  ['A19', 'soul', 'a\tb\u0000', 'TAB 1'],
  ['A19', 'soul', 'a\u0000\tb', 'CONTROL 1'],
  ['A19', 'soul', 'a\tb\ud800', 'ENCODING 1'],
  ['A19', 'soul', '<div>\n\t', 'TAB 2'],
  ['A19', 'soul', 'a\u0085b', 'CONTROL 1'],
  ['A20', 'soul', 'x'.repeat(1048575), 'ACCEPT'],
  ['A20', 'soul', 'x'.repeat(1048576), 'BYTE_LIMIT 1'],
  ['A20', 'soul', 'x'.repeat(1048575) + '\n', 'ACCEPT'],
  ['A20', 'soul', 'x'.repeat(1048575) + '\r\n', 'BYTE_LIMIT 1'],
  ['A21', 'soul', '<ORCA_JOBS_DIR>', 'ACCEPT'],
  ['A21', 'soul', '<ORCA_LAUNCHER_PATH>', 'HTML_OR_ANGLE 1'],
  ['A21', 'soul', '<round>', 'HTML_OR_ANGLE 1'],
  ['A21', 'soul', '`<ORCA_LAUNCHER_PATH>`', 'ACCEPT'],
  ['A22', 'soul', 'para\n-␠item', 'ACCEPT'],
  ['A22', 'soul', 'para\n#␠H', 'ACCEPT'],
  ['A22', 'soul', 'para\n␠␠␠␠x', 'INDENTATION 2'],
];
for (const [index, [id, kind, visible, expected]] of R8_READINGS.entries()) {
  test(`2A R8 ${id} (${index + 1}): fixed reading`, () => {
    const actual = r8Scan(r8(visible), kind);
    assert.equal(expected === 'ACCEPT' ? actual.split(' ')[0] : actual, expected);
  });
}

// ---------------------------------------------------------------------------
// Installed rules status and safe upgrade (item 190, e8207)
// ---------------------------------------------------------------------------

function checkCatalogSha256(output: string): string | null {
  return (JSON.parse(output) as { installedCatalogSha256: string | null }).installedCatalogSha256;
}

function makeOutdatedInstalledRules(
  dataDir: string,
  modes: { locked?: boolean; template?: boolean } = {},
): { oldGroup8: string; oldDepartment: string } {
  const { locked = true, template = true } = modes;
  const rulesDir = path.join(dataDir, 'rules');
  const oldGroup8 = canonicalizeMarkdown(
    '## Cleanup after every job\n\n- Old cleanup rule from an earlier packaged catalog.\n',
  );
  const oldDepartment = canonicalizeMarkdown(
    '# Systems\n\n- Old department bullet from an earlier packaged catalog.\n',
  );
  const catalogPath = path.join(rulesDir, 'catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as ReturnType<typeof sanitizeCatalog>;
  if (locked) {
    catalog.groups = catalog.groups.map((group) =>
      group.id === '8' ? { ...group, sha256: sha256HexBytes(Buffer.from(oldGroup8, 'utf8')) } : group);
    writeFileSync(path.join(rulesDir, 'groups', '8.md'), oldGroup8, 'utf8');
  }
  if (template) {
    catalog.templates = catalog.templates.map((entry) =>
      entry.id === 'systems' ? { ...entry, sha256: sha256HexBytes(Buffer.from(oldDepartment, 'utf8')) } : entry);
    writeFileSync(path.join(rulesDir, 'templates', 'systems.md'), oldDepartment, 'utf8');
  }
  writeFileSync(catalogPath, canonicalJsonBytes(catalog));
  return { oldGroup8, oldDepartment };
}

// Exact canonical LF heading bytes from base commit 5bce5ba.
const BASE_LEGACY_GROUP2 = '### Launcher (POL-1)\n\n- Legacy launcher rule from the base store.\n';
const BASE_LEGACY_GROUP8 = [
  '## Cleanup after every job (owner rule, 2026-11-30, permanent)',
  '',
  '- Legacy cleanup rule from the base store.',
  '',
  '### Safe deletion (owner rule, 2026-12-17, permanent)',
  '',
  '- Legacy safe deletion rule from the base store.',
  '',
].join('\n');
const BASE_LEGACY_DEPARTMENT = '# Department\n\n- Legacy department rule from the base store.\n';
const BASE_LEGACY_MAIN_COORDINATOR = '# Main coordinator\n\n- Legacy coordinator rule from the base store.\n';

function makeBaseLegacyInstalledRules(dataDir: string): {
  group2: string; group8: string; department: string; mainCoordinator: string;
} {
  const rulesDir = path.join(dataDir, 'rules');
  const catalogPath = path.join(rulesDir, 'catalog.json');
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as ReturnType<typeof sanitizeCatalog>;
  const digest = (text: string) => sha256HexBytes(Buffer.from(text, 'utf8'));
  const groups = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];
  catalog.groups = catalog.groups.map((group) => {
    if (group.id === '2') {
      return { ...group, heading: '### Launcher (POL-1)', sha256: digest(BASE_LEGACY_GROUP2) };
    }
    if (group.id === '8') {
      return {
        ...group,
        heading: '## Cleanup after every job (owner rule, 2026-11-30, permanent)',
        sha256: digest(BASE_LEGACY_GROUP8),
      };
    }
    return group;
  });
  catalog.templates = [
    { id: 'department', role: 'department', groups: [...groups], sha256: digest(BASE_LEGACY_DEPARTMENT) },
    { id: 'main-coordinator', role: 'main-coordinator', groups: [...groups], sha256: digest(BASE_LEGACY_MAIN_COORDINATOR) },
  ];
  for (const entry of readdirSync(path.join(rulesDir, 'templates'))) {
    rmSync(path.join(rulesDir, 'templates', entry));
  }
  writeFileSync(path.join(rulesDir, 'groups', '2.md'), BASE_LEGACY_GROUP2, 'utf8');
  writeFileSync(path.join(rulesDir, 'groups', '8.md'), BASE_LEGACY_GROUP8, 'utf8');
  writeFileSync(path.join(rulesDir, 'templates', 'department.md'), BASE_LEGACY_DEPARTMENT, 'utf8');
  writeFileSync(path.join(rulesDir, 'templates', 'main-coordinator.md'), BASE_LEGACY_MAIN_COORDINATOR, 'utf8');
  writeFileSync(catalogPath, canonicalJsonBytes(catalog), 'utf8');
  return {
    group2: BASE_LEGACY_GROUP2,
    group8: BASE_LEGACY_GROUP8,
    department: BASE_LEGACY_DEPARTMENT,
    mainCoordinator: BASE_LEGACY_MAIN_COORDINATOR,
  };
}

test('base-commit legacy store is upgrade-needed (not invalid) and apply preserves department as custom', async () => {
  const dataDir = await createSuiteTempDir('rules-base-legacy-');
  try {
    await seedRulesStore({ dataDir });
    const legacy = makeBaseLegacyInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const defaults = loadPackagedDefaults();
    const before = snapshotDirectory(rulesDir);

    // Strict loaders and new writes keep rejecting the legacy headings.
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULE_SCHEMA_INVALID');
    const storedCatalog = JSON.parse(readFileSync(path.join(rulesDir, 'catalog.json'), 'utf8')) as unknown;
    assertStoreError(() => sanitizeCatalog(storedCatalog), 'RULE_SCHEMA_INVALID');

    const inspected = inspectInstalledRules({ dataDir });
    assert.equal(inspected.status, 'upgrade-needed');
    assert.equal(inspected.needsUpgrade, true);
    assert.equal(inspected.error, null);
    assert.deepEqual([...inspected.customTemplateIds], ['department']);
    assert.deepEqual([...inspected.reasons].sort(), [
      'group-digest-mismatch', 'locked-group-digest-mismatch', 'template-digest-mismatch', 'template-missing',
    ]);
    assert.deepEqual(snapshotDirectory(rulesDir), before, 'inspection must not modify the legacy store');

    const check = await runRulesMigrationCli({ dataDir, argv: ['--check'] });
    assert.equal(check.exitCode, 0, check.output);
    const checkPayload = JSON.parse(check.output) as {
      ok: boolean; status: string; needsUpgrade: boolean; error: unknown; reasons: string[];
    };
    assert.equal(checkPayload.ok, true);
    assert.equal(checkPayload.status, 'upgrade-needed');
    assert.equal(checkPayload.needsUpgrade, true);
    assert.equal(checkPayload.error, null);
    assert.deepEqual(snapshotDirectory(rulesDir), before, '--check must not modify the legacy store');

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const applyPayload = JSON.parse(apply.output) as {
      ok: boolean; status: string; changed: boolean; updatedFiles: string[]; preservedFiles: string[];
      catalogSha256: string;
    };
    assert.equal(applyPayload.ok, true);
    assert.equal(applyPayload.status, 'upgraded');
    assert.equal(applyPayload.changed, true);
    assert.equal(applyPayload.updatedFiles.includes('groups/2.md'), true);
    assert.equal(applyPayload.updatedFiles.includes('groups/8.md'), true);
    assert.equal(applyPayload.preservedFiles.includes('templates/department.md'), true);

    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.catalogSha256, applyPayload.catalogSha256);
    assert.equal(loaded.groups['2'], defaults.groups['2']);
    assert.equal(loaded.groups['8'], defaults.groups['8']);
    assert.equal(loaded.templates['main-coordinator'], defaults.templates['main-coordinator']);
    assert.equal(loaded.templates.systems, defaults.templates.systems);
    assert.equal(loaded.templates.department, legacy.department);
    assert.equal(
      readFileSync(path.join(rulesDir, 'templates', 'department.md'), 'utf8'),
      legacy.department,
    );
    const departmentEntry = loaded.catalog.templates.find((entry) => entry.id === 'department');
    assert.deepEqual(departmentEntry, {
      id: 'department',
      role: 'department',
      groups: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      sha256: sha256HexBytes(Buffer.from(legacy.department, 'utf8')),
    });
    const after = inspectInstalledRules({ dataDir });
    assert.equal(after.status, 'current');
    assert.equal(after.needsUpgrade, false);
    assert.deepEqual([...after.customTemplateIds], ['department']);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});



test('inspectInstalledRules reports current, absent, upgrade-needed and invalid states without throwing', async () => {
  const dataDir = await createSuiteTempDir('rules-inspect-status-');
  const absentDir = await createSuiteTempDir('rules-inspect-absent-');
  try {
    const bundled = loadPackagedDefaults();
    const absent = inspectInstalledRules({ dataDir: absentDir });
    assert.equal(absent.status, 'absent');
    assert.equal(absent.needsUpgrade, false);
    assert.equal(absent.bundledCatalogSha256, bundled.catalogSha256);
    assert.equal(absent.error, null);

    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const current = inspectInstalledRules({ dataDir });
    assert.equal(current.status, 'current');
    assert.equal(current.needsUpgrade, false);
    assert.equal(current.store?.catalogSha256, bundled.catalogSha256);
    assert.equal(current.installedCatalogSha256, bundled.catalogSha256);
    assert.equal(current.bundledCatalogSha256, bundled.catalogSha256);
    assert.deepEqual(current.reasons, []);

    await makeOutdatedInstalledRules(dataDir);
    const before = snapshotDirectory(rulesDir);
    // Existing strict loaders still refuse the old locked digest; inspection
    // degrades to a structured status instead of throwing.
    assertStoreError(() => loadRulesStore({ dataDir }), 'RULE_DIGEST_MISMATCH');
    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'upgrade-needed');
    assert.equal(status.needsUpgrade, true);
    assert.deepEqual([...status.reasons].sort(), ['locked-group-digest-mismatch', 'template-digest-mismatch']);
    assert.equal(status.bundledCatalogSha256, bundled.catalogSha256);
    assert.notEqual(status.installedCatalogSha256, bundled.catalogSha256);
    assert.equal(status.error, null);
    assert.deepEqual(snapshotDirectory(rulesDir), before, 'inspection must not modify installed data');

    writeFileSync(path.join(rulesDir, 'groups', '1.md'), `${readFileSync(path.join(rulesDir, 'groups', '1.md'), 'utf8')}\n- tampered\n`, 'utf8');
    const invalid = inspectInstalledRules({ dataDir });
    assert.equal(invalid.status, 'invalid');
    assert.equal(invalid.needsUpgrade, false);
    assert.equal(invalid.error?.code, 'RULE_DIGEST_MISMATCH');
  } finally {
    await cleanupSuiteTempDir(dataDir);
    await cleanupSuiteTempDir(absentDir);
  }
});

test('inspectInstalledRules detects an outdated bundled template even when the runtime store is self-consistent', async () => {
  const dataDir = await createSuiteTempDir('rules-inspect-template-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir, { locked: false, template: true });
    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.templates.systems.includes('Old department bullet'), true);
    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'upgrade-needed');
    assert.deepEqual(status.reasons, ['template-digest-mismatch']);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules backs up old state, refreshes bundled files and preserves custom/private data and settings', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-success-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const defaults = loadPackagedDefaults();

    const customTemplate = canonicalizeMarkdown('# Custom template\n\n- Custom bullet.\n');
    const seeded = loadRulesStore({ dataDir });
    const catalogWithCustom = structuredClone(seeded.catalog);
    catalogWithCustom.templates.push({
      id: 'custom-template',
      role: 'department',
      groups: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      sha256: sha256HexBytes(Buffer.from(customTemplate, 'utf8')),
    });
    await saveRulesStore({
      dataDir,
      catalog: catalogWithCustom,
      templates: { 'custom-template': customTemplate },
    });
    const customOnly = inspectInstalledRules({ dataDir });
    assert.equal(customOnly.status, 'current');
    assert.deepEqual(customOnly.customTemplateIds, ['custom-template']);

    const { oldGroup8, oldDepartment } = makeOutdatedInstalledRules(dataDir);
    const oldStatus = inspectInstalledRules({ dataDir });
    assert.equal(oldStatus.status, 'upgrade-needed');

    mkdirSync(path.join(rulesDir, 'private'), { recursive: true });
    const privateText = '- owner private section\n';
    writeFileSync(path.join(rulesDir, 'private', 'sections.md'), privateText, 'utf8');
    const settingsText = '{"ownerSetting":"keep"}\n';
    writeFileSync(path.join(rulesDir, 'settings.json'), settingsText, 'utf8');
    const dataSettingsPath = path.join(dataDir, 'settings.json');
    const dataSettingsText = '{"outsideRules":true}\n';
    writeFileSync(dataSettingsPath, dataSettingsText, 'utf8');

    const botDir = path.join(dataDir, 'bots', 'fixture');
    mkdirSync(botDir, { recursive: true });
    const soul = [
      '<!-- oabc:title -->', '# FixtureBot', '',
      '<!-- oabc:preface -->', 'Preface text.', '',
      '<!-- oabc:role -->', '## Fixture role (b)', '',
      '- Role line.', '',
      '<!-- oabc:work -->', '- Work line.', '',
      '<!-- oabc:never -->', '## Never (a/b)', '',
      '- Never line.', '',
    ].join('\n');
    writeFileSync(path.join(botDir, 'SOUL.md'), soul, 'utf8');

    const backupRoot = resolveRulesBackupRoot(dataDir);
    mkdirSync(backupRoot, { recursive: true });
    writeFileSync(path.join(backupRoot, 'existing-sentinel.txt'), 'keep', 'utf8');
    const beforeRules = snapshotDirectory(rulesDir);

    const result = await upgradeInstalledRules({ dataDir });
    assert.equal(result.status, 'upgraded');
    assert.equal(result.changed, true);
    assert.ok(result.backup);
    assert.equal(result.previousCatalogSha256, oldStatus.installedCatalogSha256);
    assert.notEqual(result.catalogSha256, oldStatus.installedCatalogSha256);
    assert.equal(result.store?.catalogSha256, result.catalogSha256);
    assert.equal(path.dirname(result.backup.path), backupRoot);
    assert.equal(existsSync(result.backup.path), true);
    assert.equal(readFileSync(path.join(backupRoot, 'existing-sentinel.txt'), 'utf8'), 'keep');

    // Verified backup contains the exact old store, custom template, and extras.
    const backupPayload = path.join(result.backup.path, RULES_UPGRADE_BACKUP_PAYLOAD_DIR);
    assert.deepEqual(snapshotDirectory(backupPayload), beforeRules);
    assert.equal(existsSync(path.join(result.backup.path, 'backup-manifest.json')), true);
    assert.equal(readFileSync(path.join(backupPayload, 'groups', '8.md'), 'utf8'), oldGroup8);
    assert.equal(readFileSync(path.join(backupPayload, 'templates', 'systems.md'), 'utf8'), oldDepartment);
    assert.equal(readFileSync(path.join(backupPayload, 'templates', 'custom-template.md'), 'utf8'), customTemplate);
    assert.equal(readFileSync(path.join(backupPayload, 'private', 'sections.md'), 'utf8'), privateText);
    const manifestBytes = readFileSync(result.backup.manifestPath);
    assert.equal(sha256HexBytes(manifestBytes), result.backup.manifestSha256);
    const manifest = parseStrictJsonBytes(manifestBytes) as {
      schemaVersion: number;
      sourceCatalogSha256: string;
      directories: string[];
      files: Array<{ path: string; sha256: string; bytes: number }>;
    };
    assert.equal(manifest.schemaVersion, RULES_UPGRADE_BACKUP_SCHEMA_VERSION);
    assert.equal(manifest.sourceCatalogSha256, oldStatus.installedCatalogSha256);
    assert.deepEqual([...result.backup.directories].sort(), [...manifest.directories].sort());
    for (const relative of [
      'catalog.json',
      'conflicts.json',
      'groups/8.md',
      'templates/systems.md',
      'templates/custom-template.md',
      'private/sections.md',
      'settings.json',
    ]) {
      assert.equal(manifest.files.some((entry) => entry.path === relative), true, `backup manifest lists ${relative}`);
    }

    // Installed store is refreshed to the current bundled catalog.
    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.catalogSha256, result.catalogSha256);
    assert.equal(loaded.groups['8'], defaults.groups['8']);
    assert.equal(loaded.templates.systems, defaults.templates.systems);
    assert.equal(loaded.templates['main-coordinator'], defaults.templates['main-coordinator']);
    assert.equal(loaded.templates['custom-template'], customTemplate);
    assert.deepEqual(loaded.catalog.templates.map((entry) => entry.id), [
      'main-coordinator', 'systems', 'development', 'design', 'security', 'research', 'resources', 'custom-template',
    ]);
    for (const entry of defaults.catalog.groups) {
      const upgraded = loaded.catalog.groups.find((group) => group.id === entry.id);
      assert.deepEqual(upgraded, entry, `group ${entry.id} matches current catalog`);
    }
    for (const entry of defaults.catalog.templates) {
      const upgraded = loaded.catalog.templates.find((template) => template.id === entry.id);
      assert.deepEqual(upgraded, entry, `template ${entry.id} matches current catalog`);
    }
    assert.deepEqual(loaded.catalog.conflicts, defaults.catalog.conflicts);
    assert.equal(readFileSync(path.join(rulesDir, 'templates', 'custom-template.md'), 'utf8'), customTemplate);
    assert.equal(readFileSync(path.join(rulesDir, 'private', 'sections.md'), 'utf8'), privateText);
    assert.equal(readFileSync(path.join(rulesDir, 'settings.json'), 'utf8'), settingsText);
    assert.equal(readFileSync(dataSettingsPath, 'utf8'), dataSettingsText);
    assert.equal(readFileSync(path.join(botDir, 'SOUL.md'), 'utf8'), soul);
    for (const relative of ['catalog.json', 'conflicts.json', 'groups/8.md', 'templates/systems.md', 'templates/main-coordinator.md']) {
      assert.equal(result.updatedFiles.includes(relative), true, `updated ${relative}`);
    }
    for (const relative of ['templates/custom-template.md', 'private/sections.md', 'settings.json']) {
      assert.equal(result.preservedFiles.includes(relative), true, `preserved ${relative}`);
    }

    // A second call is a clean no-op and never creates another backup.
    const backupsBefore = readdirSync(backupRoot).sort();
    const rulesBefore = snapshotDirectory(rulesDir);
    const again = await upgradeInstalledRules({ dataDir });
    assert.equal(again.status, 'current');
    assert.equal(again.changed, false);
    assert.equal(again.backup, null);
    assert.equal(again.store?.catalogSha256, result.catalogSha256);
    assert.deepEqual(snapshotDirectory(rulesDir), rulesBefore);
    assert.deepEqual(readdirSync(backupRoot).sort(), backupsBefore);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules is a clean no-op for an already-current seeded store', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-noop-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);
    const result = await upgradeInstalledRules({ dataDir });
    assert.equal(result.status, 'current');
    assert.equal(result.changed, false);
    assert.equal(result.backup, null);
    assert.equal(result.previousCatalogSha256, loadPackagedDefaults().catalogSha256);
    assert.equal(result.store?.catalogSha256, loadPackagedDefaults().catalogSha256);
    assert.deepEqual(result.updatedFiles, []);
    assert.deepEqual(snapshotDirectory(rulesDir), before);
    assert.equal(existsSync(resolveRulesBackupRoot(dataDir)), false);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules leaves original store intact when the backup write fails', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-backup-fail-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);
    const backupRoot = resolveRulesBackupRoot(dataDir);
    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalOpen = fsModule.openSync;
    let injected = false;
    fsModule.openSync = ((file: unknown, flags: unknown, mode?: unknown) => {
      const normalized = String(file).replace(/\\/g, '/');
      if (!injected && normalized.includes('/rules-backups/') && normalized.endsWith('.tmp')) {
        injected = true;
        throw new Error('simulated backup write failure');
      }
      return (originalOpen as (a: unknown, b: unknown, c?: unknown) => number)(file, flags, mode);
    }) as typeof fsModule.openSync;
    try {
      await assert.rejects(() => upgradeInstalledRules({ dataDir }), /simulated backup write failure/);
    } finally {
      fsModule.openSync = originalOpen;
    }
    assert.equal(injected, true);
    assert.deepEqual(snapshotDirectory(rulesDir), before);
    assert.equal(existsSync(backupRoot), true);
    assert.deepEqual(readdirSync(backupRoot), [], 'partial backup directory must be removed');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules rolls back original store when publishing a refreshed file fails', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-publish-fail-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);
    const backupRoot = resolveRulesBackupRoot(dataDir);
    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    let injected = false;
    fsModule.renameSync = ((
      from: Parameters<typeof originalRename>[0],
      to: Parameters<typeof originalRename>[1],
    ) => {
      const normalizedTo = String(to).replace(/\\/g, '/');
      if (
        !injected
        && String(from).endsWith('.tmp')
        && !normalizedTo.includes('/rules-backups/')
        && normalizedTo.endsWith('/rules/groups/8.md')
      ) {
        injected = true;
        throw new Error('simulated publish rename failure');
      }
      return originalRename(from, to);
    }) as typeof fsModule.renameSync;
    try {
      await assert.rejects(() => upgradeInstalledRules({ dataDir }), /simulated publish rename failure/);
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.equal(injected, true);
    assert.deepEqual(snapshotDirectory(rulesDir), before);
    const backups = readdirSync(backupRoot).filter((name) => name.startsWith('rules-'));
    assert.equal(backups.length, 1);
    assert.deepEqual(
      snapshotDirectory(path.join(backupRoot, backups[0], RULES_UPGRADE_BACKUP_PAYLOAD_DIR)),
      before,
    );
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules cleans staged files when a refresh staging write fails', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-stage-fail-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const before = snapshotDirectory(rulesDir);
    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalOpen = fsModule.openSync;
    let injected = false;
    fsModule.openSync = ((file: unknown, flags: unknown, mode?: unknown) => {
      const normalized = String(file).replace(/\\/g, '/');
      if (!injected && normalized.includes('/rules/groups/5.md.') && normalized.endsWith('.tmp')) {
        injected = true;
        throw new Error('simulated staging write failure');
      }
      return (originalOpen as (a: unknown, b: unknown, c?: unknown) => number)(file, flags, mode);
    }) as typeof fsModule.openSync;
    try {
      await assert.rejects(() => upgradeInstalledRules({ dataDir }), /simulated staging write failure/);
    } finally {
      fsModule.openSync = originalOpen;
    }
    assert.equal(injected, true);
    assert.deepEqual(snapshotDirectory(rulesDir), before);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

function crashUpgradeDuringPublication(dataDir: string, afterPublishes: number): { status: number | null; stderr: string; stdout: string } {
  const modulePath = path.resolve(__dirname, 'oabc-rules-store.js');
  const script = `
const fs = require('node:fs');
const { upgradeInstalledRules } = require(${JSON.stringify(modulePath)});
const dataDir = process.env.OABC_G1_CRASH_DATA_DIR;
const slash = String.fromCharCode(92);
const normalize = (value) => String(value).split(slash).join('/');
const originalRename = fs.renameSync;
let publishes = 0;
fs.renameSync = function(from, to) {
  const fromNorm = normalize(from);
  const toNorm = normalize(to);
  if (
    fromNorm.endsWith('.tmp')
    && toNorm.includes('/rules/')
    && !toNorm.includes('/rules-backups/')
    && !toNorm.includes('/rules-upgrade-transaction')
    && !toNorm.endsWith('.bak')
  ) {
    publishes += 1;
    if (publishes > ${afterPublishes}) process.exit(99);
  }
  return originalRename.apply(fs, arguments);
};
upgradeInstalledRules({ dataDir }).then(
  () => process.exit(0),
  (error) => {
    console.error(error && error.message ? error.message : String(error));
    process.exit(1);
  },
);
`;
  const result = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, OABC_G1_CRASH_DATA_DIR: dataDir },
  });
  return {
    status: result.status,
    stderr: result.stderr ?? '',
    stdout: result.stdout ?? '',
  };
}

test('upgradeInstalledRules backup layout preserves a top-level backup-manifest.json and empty directories', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-layout-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const ownerManifest = '{"owner":"keep-me"}\n';
    writeFileSync(path.join(rulesDir, 'backup-manifest.json'), ownerManifest, 'utf8');
    mkdirSync(path.join(rulesDir, 'empty-dir', 'nested-empty'), { recursive: true });
    mkdirSync(path.join(rulesDir, 'empty-dir-2'), { recursive: true });

    const result = await upgradeInstalledRules({ dataDir });
    assert.equal(result.status, 'upgraded');
    assert.ok(result.backup);
    const payload = path.join(result.backup.path, RULES_UPGRADE_BACKUP_PAYLOAD_DIR);
    assert.equal(readFileSync(path.join(payload, 'backup-manifest.json'), 'utf8'), ownerManifest);
    assert.equal(lstatSync(path.join(payload, 'empty-dir')).isDirectory(), true);
    assert.equal(lstatSync(path.join(payload, 'empty-dir', 'nested-empty')).isDirectory(), true);
    assert.equal(lstatSync(path.join(payload, 'empty-dir-2')).isDirectory(), true);
    const manifest = parseStrictJsonBytes(readFileSync(result.backup.manifestPath), {
      requireCanonical: true,
      rejectCrlf: true,
    }) as { directories: string[]; files: Array<{ path: string; sha256: string; bytes: number }> };
    for (const directory of ['empty-dir', 'empty-dir/nested-empty', 'empty-dir-2']) {
      assert.equal(manifest.directories.includes(directory), true, `manifest lists directory ${directory}`);
      assert.equal(result.backup.directories.includes(directory), true, `backup result lists directory ${directory}`);
    }
    assert.equal(manifest.files.some((entry) => entry.path === 'backup-manifest.json'), true);
    assert.equal(readFileSync(path.join(rulesDir, 'backup-manifest.json'), 'utf8'), ownerManifest);
    assert.equal(lstatSync(path.join(rulesDir, 'empty-dir', 'nested-empty')).isDirectory(), true);
    assert.equal(lstatSync(path.join(rulesDir, 'empty-dir-2')).isDirectory(), true);
    assert.equal(result.preservedFiles.includes('backup-manifest.json'), true);
    assert.equal(loadRulesStore({ dataDir }).catalogSha256, loadPackagedDefaults().catalogSha256);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('inspectInstalledRules detects and upgradeInstalledRules recovers an interrupted publication', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-interrupt-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    mkdirSync(path.join(rulesDir, 'private', 'empty-notes'), { recursive: true });
    const ownerManifest = '{"owner":"interrupted-store"}\n';
    writeFileSync(path.join(rulesDir, 'backup-manifest.json'), ownerManifest, 'utf8');
    writeFileSync(path.join(rulesDir, 'private', 'sections.md'), 'private keep\n', 'utf8');
    const oldSnapshot = snapshotDirectory(rulesDir);

    const crash = crashUpgradeDuringPublication(dataDir, 3);
    assert.equal(crash.status, 99, `child crash expected 99: ${crash.stderr} ${crash.stdout}`);
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);
    assert.equal(existsSync(journalPath), true);
    assert.notDeepEqual(snapshotDirectory(rulesDir), oldSnapshot);
    assert.equal(loadRuntimeStoreAtForTestFailure(dataDir), true);
    // Damage the partial store after the crash: recovery must restore the
    // owner's top-level backup-manifest.json and the empty directory from the
    // verified payload before the normal upgrade runs again.
    writeFileSync(path.join(rulesDir, 'backup-manifest.json'), '{"owner":"clobbered-after-crash"}\n', 'utf8');
    rmSync(path.join(rulesDir, 'private', 'empty-notes'), { recursive: true, force: false });
    assert.equal(existsSync(path.join(rulesDir, 'private', 'empty-notes')), false);

    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'recovery-needed');
    assert.equal(status.needsUpgrade, true);
    assert.deepEqual(status.reasons, ['interrupted-publication']);
    assert.ok(status.recovery);
    assert.equal(status.recovery.backupVerified, true);
    assert.match(status.recovery.backupId, /^rules-[0-9]+-[0-9a-f]{16}$/);
    assert.equal(status.error, null);
    const backupRoot = resolveRulesBackupRoot(dataDir);
    assert.equal(existsSync(path.join(backupRoot, status.recovery.backupId)), true);

    const result = await upgradeInstalledRules({ dataDir });
    assert.equal(result.status, 'upgraded');
    assert.equal(result.changed, true);
    assert.equal(result.recoveredFromBackupId, status.recovery.backupId);
    assert.equal(existsSync(journalPath), false);
    const defaults = loadPackagedDefaults();
    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.catalogSha256, defaults.catalogSha256);
    assert.equal(readFileSync(path.join(rulesDir, 'backup-manifest.json'), 'utf8'), ownerManifest);
    assert.equal(readFileSync(path.join(rulesDir, 'private', 'sections.md'), 'utf8'), 'private keep\n');
    assert.equal(existsSync(path.join(rulesDir, 'private', 'empty-notes')), true);
    const finalFiles = Object.keys(snapshotDirectory(rulesDir));
    assert.equal(finalFiles.some((relative) => relative.endsWith('.tmp') || relative.endsWith('.bak')), false);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

function loadRuntimeStoreAtForTestFailure(dataDir: string): boolean {
  try {
    loadRulesStore({ dataDir });
    return false;
  } catch (error) {
    return error instanceof RulesStoreError;
  }
}

test('upgradeInstalledRules reports incomplete rollback with backupId and recovers later', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-rollback-fail-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const backupRoot = resolveRulesBackupRoot(dataDir);
    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    let injectedRename = false;
    let injectedRestore = false;
    fsModule.renameSync = ((...args: Parameters<typeof originalRename>) => {
      const fromNorm = String(args[0]).split('\\').join('/');
      const toNorm = String(args[1]).split('\\').join('/');
      if (
        !injectedRename
        && fromNorm.endsWith('.tmp')
        && !toNorm.includes('/rules-backups/')
        && toNorm.endsWith('/rules/groups/8.md')
      ) {
        injectedRename = true;
        throw new Error('simulated publish failure before rollback failure');
      }
      if (
        injectedRename
        && !injectedRestore
        && fromNorm.endsWith('.tmp')
        && toNorm.endsWith('/rules/groups/7.md')
      ) {
        injectedRestore = true;
        throw new Error('simulated rollback restore failure');
      }
      return originalRename(...args);
    }) as typeof fsModule.renameSync;
    let caught: unknown;
    try {
      await assert.rejects(
        () => upgradeInstalledRules({ dataDir }),
        (error: unknown) => {
          caught = error;
          return true;
        },
      );
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.equal(injectedRename, true);
    assert.equal(injectedRestore, true);
    assert.equal(caught instanceof RulesStoreError, true, String(caught));
    const storeError = caught as RulesStoreError;
    assert.equal(storeError.code, 'RULES_ROLLBACK_FAILED');
    assert.equal(storeError.rollbackFailed, true);
    assert.match(storeError.backupId ?? '', /^rules-[0-9]+-[0-9a-f]{16}$/);
    assert.equal((storeError.rollbackFailures ?? []).includes('groups/7.md'), true);
    assert.equal(storeError.message.includes(backupRoot), false);
    assert.equal(storeError.message.includes(rulesDir), false);
    assert.equal(storeError.message.includes(dataDir), false);
    assert.equal(storeError.message.includes(storeError.backupId ?? 'missing'), true);
    assert.equal(existsSync(path.join(backupRoot, storeError.backupId ?? '')), true);
    assert.equal(existsSync(path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE)), true);

    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'recovery-needed');
    assert.equal(status.recovery?.backupId, storeError.backupId);
    assert.equal(status.recovery?.backupVerified, true);

    const result = await upgradeInstalledRules({ dataDir });
    assert.equal(result.status, 'upgraded');
    assert.equal(result.recoveredFromBackupId, storeError.backupId);
    const defaults = loadPackagedDefaults();
    assert.equal(loadRulesStore({ dataDir }).catalogSha256, defaults.catalogSha256);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('inspectInstalledRules and upgradeInstalledRules reject linked data, rules and backup ancestors', async () => {
  const outsideData = await createSuiteTempDir('rules-link-outside-data-');
  const linkParent = await createSuiteTempDir('rules-link-parent-');
  const directData = await createSuiteTempDir('rules-link-backup-data-');
  const outsideBackup = await createSuiteTempDir('rules-link-backup-target-');
  const directRulesData = await createSuiteTempDir('rules-link-rules-data-');
  const outsideRulesData = await createSuiteTempDir('rules-link-rules-target-');
  try {
    await seedRulesStore({ dataDir: outsideData });
    makeOutdatedInstalledRules(outsideData);
    const outsideDataRules = path.join(outsideData, 'rules');
    const outsideDataSnapshot = snapshotDirectory(outsideDataRules);
    const linkedData = path.join(linkParent, 'linked-data');
    symlinkSync(outsideData, linkedData, process.platform === 'win32' ? 'junction' : 'dir');
    const inspectedDataLink = inspectInstalledRules({ dataDir: linkedData });
    assert.equal(inspectedDataLink.status, 'invalid');
    assert.equal(inspectedDataLink.error?.message.includes(linkedData), false);
    assert.equal(inspectedDataLink.error?.message.includes(outsideData), false);
    await assert.rejects(
      () => upgradeInstalledRules({ dataDir: linkedData }),
      (error: unknown) => error instanceof RulesStoreError && error.message.includes('trusted data directory'),
    );
    assert.deepEqual(snapshotDirectory(outsideDataRules), outsideDataSnapshot);
    assert.equal(existsSync(path.join(outsideData, 'rules-backups')), false);

    await seedRulesStore({ dataDir: directData });
    makeOutdatedInstalledRules(directData);
    const directDataRules = path.join(directData, 'rules');
    const directDataSnapshot = snapshotDirectory(directDataRules);
    const linkedBackupRoot = resolveRulesBackupRoot(directData);
    symlinkSync(outsideBackup, linkedBackupRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const inspectedBackupLink = inspectInstalledRules({ dataDir: directData });
    assert.equal(inspectedBackupLink.status, 'invalid');
    assert.equal(inspectedBackupLink.error?.message.includes(directData), false);
    await assert.rejects(
      () => upgradeInstalledRules({ dataDir: directData }),
      (error: unknown) => error instanceof RulesStoreError && error.message.includes('backup'),
    );
    assert.deepEqual(snapshotDirectory(directDataRules), directDataSnapshot);
    assert.deepEqual(readdirSync(outsideBackup), []);

    await seedRulesStore({ dataDir: outsideRulesData });
    makeOutdatedInstalledRules(outsideRulesData);
    const outsideRulesTarget = path.join(outsideRulesData, 'rules');
    const outsideRulesSnapshot = snapshotDirectory(outsideRulesTarget);
    const linkedRules = path.join(directRulesData, 'rules');
    symlinkSync(outsideRulesTarget, linkedRules, process.platform === 'win32' ? 'junction' : 'dir');
    const inspectedRulesLink = inspectInstalledRules({ dataDir: directRulesData });
    assert.equal(inspectedRulesLink.status, 'invalid');
    assert.equal(inspectedRulesLink.error?.message.includes(directRulesData), false);
    await assert.rejects(
      () => upgradeInstalledRules({ dataDir: directRulesData }),
      (error: unknown) => error instanceof RulesStoreError && error.message.includes('rules'),
    );
    assert.deepEqual(snapshotDirectory(outsideRulesTarget), outsideRulesSnapshot);
    assert.equal(existsSync(path.join(outsideRulesData, 'rules-backups')), false);
  } finally {
    await cleanupSuiteTempDir(outsideData);
    await cleanupSuiteTempDir(linkParent);
    await cleanupSuiteTempDir(directData);
    await cleanupSuiteTempDir(outsideBackup);
    await cleanupSuiteTempDir(directRulesData);
    await cleanupSuiteTempDir(outsideRulesData);
  }
});

test('inspectInstalledRules returns a sanitized message without raw filesystem paths', async () => {
  const dataDir = await createSuiteTempDir('rules-sanitize-status-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const rulesCatalog = path.join(rulesDir, 'catalog.json').split('\\').join('/');
    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRead = fsModule.readFileSync;
    let injected = false;
    fsModule.readFileSync = ((file: Parameters<typeof originalRead>[0], ...rest: unknown[]) => {
      const normalized = String(file).split('\\').join('/');
      if (!injected && normalized === rulesCatalog) {
        injected = true;
        throw new Error(`EIO: i/o error, open '${String(file)}'`);
      }
      return (originalRead as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fsModule.readFileSync;
    try {
      const status = inspectInstalledRules({ dataDir });
      assert.equal(injected, true);
      assert.equal(status.status, 'invalid');
      assert.equal(status.error?.message, 'rules store inspection failed');
      assert.equal(status.error?.message.includes(dataDir), false);
      assert.equal(status.error?.message.includes(rulesDir), false);
      assert.equal(/[A-Za-z]:[\\/]/.test(status.error?.message ?? ''), false);
    } finally {
      fsModule.readFileSync = originalRead;
    }
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules refuses an overlong relative backup path before journal or publish', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-longpath-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const longDirectory = [
      'a'.repeat(64),
      'b'.repeat(64),
      'c'.repeat(64),
      'd'.repeat(62),
    ].join('/');
    assert.equal(longDirectory.length, 257);
    mkdirSync(path.join(rulesDir, ...longDirectory.split('/')), { recursive: true });
    const before = snapshotDirectory(rulesDir);
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);
    await assert.rejects(
      () => upgradeInstalledRules({ dataDir }),
      (error: unknown) => error instanceof RulesStoreError && error.code === 'RULE_SCHEMA_INVALID',
    );
    assert.deepEqual(snapshotDirectory(rulesDir), before);
    assert.equal(existsSync(journalPath), false);
    const backupRoot = resolveRulesBackupRoot(dataDir);
    if (existsSync(backupRoot)) {
      assert.deepEqual(readdirSync(backupRoot), [], 'unverified backup must be removed');
    }
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('upgradeInstalledRules reports rollback failure when removal verification throws EIO', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-rollback-eio-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const catalogPath = path.join(rulesDir, 'catalog.json');
    const oldCatalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as ReturnType<typeof sanitizeCatalog>;
    oldCatalog.templates = oldCatalog.templates.filter((entry) => entry.id !== 'main-coordinator');
    writeFileSync(catalogPath, canonicalJsonBytes(oldCatalog));
    rmSync(path.join(rulesDir, 'templates', 'main-coordinator.md'));
    const before = snapshotDirectory(rulesDir);
    const backupRoot = resolveRulesBackupRoot(dataDir);
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);

    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    const originalLstat = fsModule.lstatSync;
    let injectedRename = false;
    let injectedLstat = false;
    fsModule.renameSync = ((...args: Parameters<typeof originalRename>) => {
      const fromNorm = String(args[0]).split('\\').join('/');
      const toNorm = String(args[1]).split('\\').join('/');
      if (
        !injectedRename
        && fromNorm.endsWith('.tmp')
        && !toNorm.includes('/rules-backups/')
        && toNorm.endsWith('/rules/templates/systems.md')
      ) {
        injectedRename = true;
        throw new Error('simulated publish failure before removal check');
      }
      return originalRename(...args);
    }) as typeof fsModule.renameSync;
    const lstatMutable = fsModule as unknown as { lstatSync: typeof originalLstat };
    lstatMutable.lstatSync = ((...args: Parameters<typeof originalLstat>) => {
      const targetNorm = String(args[0]).split('\\').join('/');
      if (
        injectedRename
        && !injectedLstat
        && targetNorm.endsWith('/rules/templates/main-coordinator.md')
      ) {
        injectedLstat = true;
        const error = new Error(`EIO: i/o error, lstat '${String(args[0])}'`) as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return originalLstat(...args);
    }) as typeof originalLstat;
    let caught: unknown;
    try {
      await assert.rejects(
        () => upgradeInstalledRules({ dataDir }),
        (error: unknown) => {
          caught = error;
          return true;
        },
      );
    } finally {
      fsModule.renameSync = originalRename;
      lstatMutable.lstatSync = originalLstat;
    }
    assert.equal(injectedRename, true);
    assert.equal(injectedLstat, true);
    assert.equal(caught instanceof RulesStoreError, true, String(caught));
    const storeError = caught as RulesStoreError;
    assert.equal(storeError.code, 'RULES_ROLLBACK_FAILED');
    assert.equal(storeError.rollbackFailed, true);
    assert.match(storeError.backupId ?? '', /^rules-[0-9]+-[0-9a-f]{16}$/);
    assert.equal((storeError.rollbackFailures ?? []).includes('templates/main-coordinator.md'), true);
    assert.equal(storeError.message.includes(dataDir), false);
    assert.equal(storeError.message.includes(rulesDir), false);
    assert.equal(storeError.message.includes(storeError.backupId ?? 'missing'), true);
    assert.equal(storeError.cause instanceof Error, true);
    assert.equal((storeError.cause as Error).message.includes(dataDir), false);
    assert.equal((storeError.cause as Error).message.includes(rulesDir), false);
    assert.equal(/[A-Za-z]:[\\/]/.test((storeError.cause as Error).message), false);
    assert.equal(JSON.stringify(storeError).includes(dataDir), false);
    assert.equal(existsSync(journalPath), true);
    assert.equal(existsSync(path.join(backupRoot, storeError.backupId ?? '')), true);
    // Remaining published entries were still rolled back despite the EIO.
    assert.deepEqual(snapshotDirectory(rulesDir), before);

    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'recovery-needed');
    assert.equal(status.recovery?.backupId, storeError.backupId);

    const result = await upgradeInstalledRules({ dataDir });
    assert.equal(result.status, 'upgraded');
    assert.equal(result.recoveredFromBackupId, storeError.backupId);
    const defaults = loadPackagedDefaults();
    assert.equal(loadRulesStore({ dataDir }).catalogSha256, defaults.catalogSha256);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('committed marker with an incomplete installed store is recovered from its verified backup', async () => {
  const dataDir = await createSuiteTempDir('rules-upgrade-committed-incomplete-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);
    const first = await upgradeInstalledRules({ dataDir });
    assert.equal(first.status, 'upgraded');
    assert.ok(first.backup);
    const committed = {
      schemaVersion: RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION,
      state: 'committed' as const,
      backupId: first.backup.backupId,
      backupManifestSha256: first.backup.manifestSha256,
      previousCatalogSha256: first.previousCatalogSha256!,
      targetCatalogSha256: first.catalogSha256,
      updatedFiles: first.updatedFiles,
    };
    writeFileSync(journalPath, canonicalJsonBytes(committed));
    assert.equal(inspectInstalledRules({ dataDir }).status, 'current');

    const group1Path = path.join(rulesDir, 'groups', '1.md');
    writeFileSync(group1Path, `${readFileSync(group1Path, 'utf8')}\n- tampered after committed marker\n`, 'utf8');
    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'recovery-needed');
    assert.deepEqual(status.reasons, ['incomplete-committed-publication']);
    assert.equal(status.recovery?.state, 'committed');
    assert.equal(status.recovery?.backupId, first.backup.backupId);
    assert.equal(status.recovery?.backupVerified, true);
    assert.equal(existsSync(journalPath), true);

    const second = await upgradeInstalledRules({ dataDir });
    assert.equal(second.status, 'upgraded');
    assert.equal(second.recoveredFromBackupId, first.backup.backupId);
    assert.equal(existsSync(journalPath), false);
    const defaults = loadPackagedDefaults();
    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.catalogSha256, defaults.catalogSha256);
    assert.equal(readFileSync(group1Path, 'utf8'), defaults.groups['1']);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('inspectInstalledRules and upgradeInstalledRules return read-only absent for a safely missing dataDir', async () => {
  const parent = await createSuiteTempDir('rules-missing-parent-');
  const linkParent = await createSuiteTempDir('rules-missing-link-parent-');
  const outside = await createSuiteTempDir('rules-missing-link-outside-');
  try {
    const missing = path.join(parent, 'not-created-yet');
    const bundled = loadPackagedDefaults();
    assert.equal(existsSync(missing), false);
    const status = inspectInstalledRules({ dataDir: missing });
    assert.equal(status.status, 'absent');
    assert.equal(status.needsUpgrade, false);
    assert.equal(status.bundledCatalogSha256, bundled.catalogSha256);
    assert.equal(status.error, null);
    assert.equal(status.recovery, null);
    assert.equal(existsSync(missing), false);

    const result = await upgradeInstalledRules({ dataDir: missing });
    assert.equal(result.status, 'absent');
    assert.equal(result.changed, false);
    assert.equal(result.backup, null);
    assert.equal(result.store, null);
    assert.equal(result.catalogSha256, bundled.catalogSha256);
    assert.equal(result.recoveredFromBackupId, null);
    assert.equal(existsSync(missing), false);
    assert.equal(existsSync(path.join(parent, 'locks')), false);

    const linkedParent = path.join(linkParent, 'linked-parent');
    symlinkSync(outside, linkedParent, process.platform === 'win32' ? 'junction' : 'dir');
    const missingUnderLink = path.join(linkedParent, 'not-created-yet');
    const linkedStatus = inspectInstalledRules({ dataDir: missingUnderLink });
    assert.equal(linkedStatus.status, 'invalid');
    assert.equal(linkedStatus.error?.message.includes(linkParent), false);
    assert.equal(linkedStatus.error?.message.includes(outside), false);
    await assert.rejects(
      () => upgradeInstalledRules({ dataDir: missingUnderLink }),
      (error: unknown) => error instanceof RulesStoreError && error.message.includes('trusted data directory'),
    );
    assert.equal(existsSync(path.join(outside, 'not-created-yet')), false);
  } finally {
    await cleanupSuiteTempDir(parent);
    await cleanupSuiteTempDir(linkParent);
    await cleanupSuiteTempDir(outside);
  }
});

test('runRulesMigrationCli defaults to report-only and never mutates the installed store', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-check-');
  const absentDir = await createSuiteTempDir('rules-cli-absent-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const backupRoot = resolveRulesBackupRoot(dataDir);
    const rulesBefore = snapshotDirectory(rulesDir);
    const dataEntriesBefore = readdirSync(dataDir).sort();

    for (const argv of [[], ['--check'], ['--dry-run']]) {
      const result = await runRulesMigrationCli({ dataDir, argv });
      assert.equal(result.exitCode, 0);
      const payload = JSON.parse(result.output) as {
        ok: boolean;
        mode: string;
        status: string;
        needsUpgrade: boolean;
        installedCatalogSha256: string | null;
        bundledCatalogSha256: string | null;
        reasons: string[];
        error: unknown;
        recovery: unknown;
      };
      assert.equal(payload.ok, true);
      assert.equal(payload.mode, 'check');
      assert.equal(payload.status, 'upgrade-needed');
      assert.equal(payload.needsUpgrade, true);
      assert.deepEqual([...payload.reasons].sort(), ['locked-group-digest-mismatch', 'template-digest-mismatch']);
      assert.equal(payload.error, null);
      assert.equal(payload.recovery, null);
      assert.equal(result.output.includes(dataDir), false);
      assert.equal(result.output.includes(rulesDir), false);
      assert.equal(result.output.includes(backupRoot), false);
      assert.equal(/[A-Za-z]:[\\/]/.test(result.output), false);
    }
    assert.deepEqual(snapshotDirectory(rulesDir), rulesBefore, 'report-only must not modify rules');
    assert.deepEqual(readdirSync(dataDir).sort(), dataEntriesBefore, 'report-only must not create files or directories');
    assert.equal(existsSync(backupRoot), false);

    const absent = await runRulesMigrationCli({ dataDir: absentDir });
    assert.equal(absent.exitCode, 0);
    const absentPayload = JSON.parse(absent.output) as { status: string; ok: boolean };
    assert.equal(absentPayload.ok, true);
    assert.equal(absentPayload.status, 'absent');
    assert.deepEqual(readdirSync(absentDir), [], 'report-only absent check must not create the rules store');
  } finally {
    await cleanupSuiteTempDir(dataDir);
    await cleanupSuiteTempDir(absentDir);
  }
});

test('runRulesMigrationCli --apply upgrades a legacy store with verified backup and preserved private data', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-apply-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    const defaults = loadPackagedDefaults();
    const customTemplate = canonicalizeMarkdown('# Custom template\n\n- Custom bullet.\n');
    const seeded = loadRulesStore({ dataDir });
    const catalogWithCustom = structuredClone(seeded.catalog);
    catalogWithCustom.templates.push({
      id: 'custom-template',
      role: 'department',
      groups: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
      sha256: sha256HexBytes(Buffer.from(customTemplate, 'utf8')),
    });
    await saveRulesStore({
      dataDir,
      catalog: catalogWithCustom,
      templates: { 'custom-template': customTemplate },
    });
    makeOutdatedInstalledRules(dataDir);
    mkdirSync(path.join(rulesDir, 'private'), { recursive: true });
    const privateText = '- owner private section\n- SECRET-PRIVATE-TOKEN\n';
    writeFileSync(path.join(rulesDir, 'private', 'sections.md'), privateText, 'utf8');
    const settingsText = '{"ownerSetting":"keep","secret":"SECRET-SETTINGS-TOKEN"}\n';
    writeFileSync(path.join(rulesDir, 'settings.json'), settingsText, 'utf8');
    const beforeRules = snapshotDirectory(rulesDir);

    const check = await runRulesMigrationCli({ dataDir, argv: ['--check'] });
    assert.equal(check.exitCode, 0);
    assert.equal(check.output.includes('SECRET-PRIVATE-TOKEN'), false);
    assert.equal(check.output.includes('SECRET-SETTINGS-TOKEN'), false);

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const payload = JSON.parse(apply.output) as {
      ok: boolean;
      mode: string;
      status: string;
      changed: boolean;
      updatedFiles: string[];
      preservedFiles: string[];
      backup: { backupId: string; manifestSha256: string; fileCount: number; directoryCount: number };
      catalogSha256: string;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.mode, 'apply');
    assert.equal(payload.status, 'upgraded');
    assert.equal(payload.changed, true);
    assert.match(payload.backup.backupId, /^rules-[0-9]+-[0-9a-f]{16}$/);
    assert.match(payload.backup.manifestSha256, /^[0-9a-f]{64}$/);
    assert.equal(apply.output.includes(dataDir), false);
    assert.equal(apply.output.includes(rulesDir), false);
    assert.equal(apply.output.includes(resolveRulesBackupRoot(dataDir)), false);
    assert.equal(apply.output.includes('SECRET-PRIVATE-TOKEN'), false);
    assert.equal(apply.output.includes('SECRET-SETTINGS-TOKEN'), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(apply.output), false);
    assert.equal(payload.updatedFiles.includes('groups/8.md'), true);
    assert.equal(payload.preservedFiles.includes('templates/custom-template.md'), true);
    assert.equal(payload.preservedFiles.includes('private/sections.md'), true);

    const backupDir = path.join(resolveRulesBackupRoot(dataDir), payload.backup.backupId);
    const backupPayload = path.join(backupDir, RULES_UPGRADE_BACKUP_PAYLOAD_DIR);
    assert.equal(existsSync(path.join(backupDir, 'backup-manifest.json')), true);
    assert.deepEqual(snapshotDirectory(backupPayload), beforeRules);

    const loaded = loadRulesStore({ dataDir });
    assert.equal(loaded.catalogSha256, payload.catalogSha256);
    assert.notEqual(loaded.catalogSha256, checkCatalogSha256(check.output));
    assert.equal(loaded.groups['8'], defaults.groups['8']);
    assert.equal(loaded.templates.systems, defaults.templates.systems);
    assert.equal(loaded.templates['custom-template'], customTemplate);
    assert.equal(readFileSync(path.join(rulesDir, 'private', 'sections.md'), 'utf8'), privateText);
    assert.equal(readFileSync(path.join(rulesDir, 'settings.json'), 'utf8'), settingsText);

    const after = await runRulesMigrationCli({ dataDir, argv: ['--check'] });
    assert.equal(after.exitCode, 0);
    assert.equal((JSON.parse(after.output) as { status: string }).status, 'current');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runRulesMigrationCli --restore returns a verified backup and refuses invalid requests safely', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-restore-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    makeOutdatedInstalledRules(dataDir);
    mkdirSync(path.join(rulesDir, 'private'), { recursive: true });
    const privateText = '- owner private section\n- SECRET-RESTORE-TOKEN\n';
    writeFileSync(path.join(rulesDir, 'private', 'sections.md'), privateText, 'utf8');
    const legacySnapshot = snapshotDirectory(rulesDir);

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const backupId = (JSON.parse(apply.output) as { backup: { backupId: string } }).backup.backupId;

    // Change the installed store after the upgrade before restoring.
    writeFileSync(path.join(rulesDir, 'private', 'sections.md'), '- changed\n', 'utf8');
    writeFileSync(path.join(rulesDir, 'extra-after-upgrade.txt'), 'extra\n', 'utf8');

    const restore = await runRulesMigrationCli({ dataDir, argv: ['--restore', backupId] });
    assert.equal(restore.exitCode, 0, restore.output);
    const payload = JSON.parse(restore.output) as {
      ok: boolean;
      mode: string;
      status: string;
      backupId: string;
      restoredCatalogSha256: string;
      restoredFiles: string[];
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.mode, 'restore');
    assert.equal(payload.status, 'restored');
    assert.equal(payload.backupId, backupId);
    assert.equal(payload.restoredFiles.includes('private/sections.md'), true);
    assert.equal(restore.output.includes(dataDir), false);
    assert.equal(restore.output.includes('SECRET-RESTORE-TOKEN'), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(restore.output), false);
    assert.deepEqual(snapshotDirectory(rulesDir), legacySnapshot);
    assert.equal(existsSync(path.join(rulesDir, 'extra-after-upgrade.txt')), false);
    assert.equal(inspectInstalledRules({ dataDir }).status, 'upgrade-needed');

    const invalidId = await runRulesMigrationCli({ dataDir, argv: ['--restore', '../../escape'] });
    assert.equal(invalidId.exitCode, 1);
    const invalidPayload = JSON.parse(invalidId.output) as { ok: boolean; error: { code: string; message: string } };
    assert.equal(invalidPayload.ok, false);
    assert.equal(invalidPayload.error.code, 'RULE_SCHEMA_INVALID');
    assert.equal(invalidId.output.includes('../../escape'), false);
    assert.equal(invalidId.output.includes(dataDir), false);

    const missingId = await runRulesMigrationCli({ dataDir, argv: ['--restore'] });
    assert.equal(missingId.exitCode, 2);
    assert.equal((JSON.parse(missingId.output) as { ok: boolean }).ok, false);
    assert.deepEqual(snapshotDirectory(rulesDir), legacySnapshot);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runRulesMigrationCli --restore removes extra ordinary nested directories and clears the journal', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-restore-dir-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    makeOutdatedInstalledRules(dataDir);
    mkdirSync(path.join(rulesDir, 'private'), { recursive: true });
    writeFileSync(path.join(rulesDir, 'private', 'sections.md'), '- owner private section\n', 'utf8');
    const legacySnapshot = snapshotDirectory(rulesDir);
    const legacyEntries = readdirSync(rulesDir).sort();
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const backupId = (JSON.parse(apply.output) as { backup: { backupId: string } }).backup.backupId;

    // Exact Windows failure shape: an ordinary nested directory containing a
    // fixture file must be removed after its file is excluded by replay.
    const extraDir = path.join(rulesDir, 'extra-ordinary-dir');
    const nestedDir = path.join(extraDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const fixtureFile = path.join(nestedDir, 'fixture.txt');
    writeFileSync(fixtureFile, 'fixture\n', 'utf8');

    const restore = await runRulesMigrationCli({ dataDir, argv: ['--restore', backupId] });
    assert.equal(restore.exitCode, 0, restore.output);
    assert.equal(existsSync(fixtureFile), false, 'fixture file must be removed');
    assert.equal(existsSync(nestedDir), false, 'nested extra directory must be removed');
    assert.equal(existsSync(extraDir), false, 'extra directory must be removed');
    assert.deepEqual(snapshotDirectory(rulesDir), legacySnapshot);
    assert.deepEqual(readdirSync(rulesDir).sort(), legacyEntries);
    assert.equal(existsSync(journalPath), false, 'journal must be cleared after durable replay');
    assert.equal(restore.output.includes(dataDir), false);
    assert.equal(restore.output.includes(rulesDir), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(restore.output), false);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runRulesMigrationCli --restore keeps a durable recovery journal when replay fails mid-way', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-restore-journal-');
  try {
    await seedRulesStore({ dataDir });
    makeOutdatedInstalledRules(dataDir);
    const rulesDir = path.join(dataDir, 'rules');
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const backupId = (JSON.parse(apply.output) as { backup: { backupId: string } }).backup.backupId;

    const extraDir = path.join(rulesDir, 'extra-fail-dir');
    mkdirSync(extraDir, { recursive: true });
    writeFileSync(path.join(extraDir, 'fixture.txt'), 'fixture\n', 'utf8');

    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    let injected = false;
    fsModule.renameSync = ((...args: Parameters<typeof originalRename>) => {
      const toNorm = String(args[1]).split('\\').join('/');
      if (!injected && toNorm.endsWith('/rules/groups/8.md')) {
        injected = true;
        throw new Error(`simulated restore failure at ${String(args[1])}`);
      }
      return originalRename(...args);
    }) as typeof fsModule.renameSync;
    let restore;
    try {
      restore = await runRulesMigrationCli({ dataDir, argv: ['--restore', backupId] });
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.equal(injected, true, 'restore replay must reach the injected failure point');
    assert.notEqual(restore.exitCode, 0);
    const failedPayload = JSON.parse(restore.output) as {
      ok: boolean;
      mode: string;
      status: string;
      error: { code: string; message: string };
    };
    assert.equal(failedPayload.ok, false);
    assert.equal(failedPayload.mode, 'restore');
    assert.equal(failedPayload.status, 'failed');
    assert.equal(restore.output.includes(dataDir), false);
    assert.equal(restore.output.includes(rulesDir), false);
    assert.equal(restore.output.includes('simulated restore failure'), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(restore.output), false);

    assert.equal(existsSync(journalPath), true, 'recovery journal must remain after failed replay');
    const journal = parseStrictJsonBytes(readFileSync(journalPath), { requireCanonical: true }) as {
      schemaVersion: number;
      state: string;
      backupId: string;
      backupManifestSha256: string;
      previousCatalogSha256: string;
      targetCatalogSha256: string;
      updatedFiles: string[];
    };
    assert.equal(journal.schemaVersion, RULES_UPGRADE_TRANSACTION_SCHEMA_VERSION);
    assert.equal(journal.state, 'publishing');
    assert.equal(journal.backupId, backupId);
    assert.match(journal.backupManifestSha256, /^[0-9a-f]{64}$/);

    const status = inspectInstalledRules({ dataDir });
    assert.equal(status.status, 'recovery-needed');
    assert.equal(status.recovery?.backupId, backupId);
    assert.equal(status.recovery?.backupVerified, true);

    const recovery = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(recovery.exitCode, 0, recovery.output);
    const recovered = JSON.parse(recovery.output) as {
      status: string;
      recoveredFromBackupId: string | null;
    };
    assert.equal(recovered.status, 'upgraded');
    assert.equal(recovered.recoveredFromBackupId, backupId);
    assert.equal(existsSync(journalPath), false);
    assert.equal(existsSync(extraDir), false);
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runRulesMigrationCli --restore replaces a live directory with the backed-up file and clears the journal', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-restore-file-over-dir-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    makeOutdatedInstalledRules(dataDir);
    const ownerNotesPath = path.join(rulesDir, 'owner-notes.txt');
    const ownerNotesBytes = Buffer.from('owner notes from the pre-upgrade backup\n', 'utf8');
    writeFileSync(ownerNotesPath, ownerNotesBytes);
    const legacySnapshot = snapshotDirectory(rulesDir);
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const backupId = (JSON.parse(apply.output) as { backup: { backupId: string } }).backup.backupId;
    assert.equal(readFileSync(ownerNotesPath).equals(ownerNotesBytes), true);

    // Replace the backed-up ordinary file with an ordinary directory of the
    // same name containing a new fixture file.
    rmSync(ownerNotesPath);
    mkdirSync(ownerNotesPath);
    const newFixture = path.join(ownerNotesPath, 'new-fixture.txt');
    writeFileSync(newFixture, 'new fixture inside the replacement directory\n', 'utf8');

    const restore = await runRulesMigrationCli({ dataDir, argv: ['--restore', backupId] });
    assert.equal(restore.exitCode, 0, restore.output);
    assert.equal(lstatSync(ownerNotesPath).isFile(), true);
    assert.equal(readFileSync(ownerNotesPath).equals(ownerNotesBytes), true);
    assert.equal(existsSync(newFixture), false);
    assert.deepEqual(snapshotDirectory(rulesDir), legacySnapshot);
    assert.equal(existsSync(journalPath), false, 'journal must be cleared after file-over-directory replay');
    assert.equal(restore.output.includes(dataDir), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(restore.output), false);

    const check = await runRulesMigrationCli({ dataDir, argv: ['--check'] });
    assert.equal(check.exitCode, 0);
    assert.equal((JSON.parse(check.output) as { status: string }).status, 'upgrade-needed');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runRulesMigrationCli --restore replaces a live file with the backed-up directory and clears the journal', async () => {
  const dataDir = await createSuiteTempDir('rules-cli-restore-dir-over-file-');
  try {
    await seedRulesStore({ dataDir });
    const rulesDir = path.join(dataDir, 'rules');
    makeOutdatedInstalledRules(dataDir);
    const privateDir = path.join(rulesDir, 'private');
    const privateText = '- owner private section\n';
    mkdirSync(privateDir, { recursive: true });
    writeFileSync(path.join(privateDir, 'sections.md'), privateText, 'utf8');
    const legacySnapshot = snapshotDirectory(rulesDir);
    const journalPath = path.join(dataDir, RULES_UPGRADE_TRANSACTION_FILE);

    const apply = await runRulesMigrationCli({ dataDir, argv: ['--apply'] });
    assert.equal(apply.exitCode, 0, apply.output);
    const backupId = (JSON.parse(apply.output) as { backup: { backupId: string } }).backup.backupId;
    assert.equal(readFileSync(path.join(privateDir, 'sections.md'), 'utf8'), privateText);

    // Replace the backed-up ordinary directory with an ordinary file of the
    // same name.
    rmSync(privateDir, { recursive: true });
    writeFileSync(privateDir, 'now an ordinary file\n', 'utf8');
    assert.equal(lstatSync(privateDir).isFile(), true);

    const restore = await runRulesMigrationCli({ dataDir, argv: ['--restore', backupId] });
    assert.equal(restore.exitCode, 0, restore.output);
    assert.equal(lstatSync(privateDir).isDirectory(), true);
    assert.equal(readFileSync(path.join(privateDir, 'sections.md'), 'utf8'), privateText);
    assert.deepEqual(snapshotDirectory(rulesDir), legacySnapshot);
    assert.equal(existsSync(journalPath), false, 'journal must be cleared after directory-over-file replay');
    assert.equal(restore.output.includes(dataDir), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(restore.output), false);

    const check = await runRulesMigrationCli({ dataDir, argv: ['--check'] });
    assert.equal(check.exitCode, 0);
    assert.equal((JSON.parse(check.output) as { status: string }).status, 'upgrade-needed');
  } finally {
    await cleanupSuiteTempDir(dataDir);
  }
});

test('runRulesMigrationCli refuses linked roots and failed applies with sanitized non-zero output', async () => {
  const outsideData = await createSuiteTempDir('rules-cli-link-outside-');
  const linkParent = await createSuiteTempDir('rules-cli-link-parent-');
  const failedData = await createSuiteTempDir('rules-cli-failed-apply-');
  try {
    await seedRulesStore({ dataDir: outsideData });
    makeOutdatedInstalledRules(outsideData);
    const outsideRulesDir = path.join(outsideData, 'rules');
    const outsideBackupRoot = resolveRulesBackupRoot(outsideData);
    const outsideSnapshot = snapshotDirectory(outsideRulesDir);
    const linkedData = path.join(linkParent, 'linked-data');
    symlinkSync(outsideData, linkedData, process.platform === 'win32' ? 'junction' : 'dir');

    const linkedCheck = await runRulesMigrationCli({ dataDir: linkedData, argv: ['--check'] });
    assert.notEqual(linkedCheck.exitCode, 0);
    const linkedCheckPayload = JSON.parse(linkedCheck.output) as {
      ok: boolean;
      status: string;
      error: { code: string; message: string };
    };
    assert.equal(linkedCheckPayload.ok, false);
    assert.equal(linkedCheckPayload.status, 'invalid');
    assert.equal(linkedCheckPayload.error.code, 'RULE_SCHEMA_INVALID');
    assert.equal(linkedCheck.output.includes(linkedData), false);
    assert.equal(linkedCheck.output.includes(outsideData), false);
    assert.equal(linkedCheck.output.includes(outsideRulesDir), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(linkedCheck.output), false);

    const linkedApply = await runRulesMigrationCli({ dataDir: linkedData, argv: ['--apply'] });
    assert.notEqual(linkedApply.exitCode, 0);
    const linkedApplyPayload = JSON.parse(linkedApply.output) as {
      ok: boolean;
      mode: string;
      error: { code: string; message: string };
    };
    assert.equal(linkedApplyPayload.ok, false);
    assert.equal(linkedApplyPayload.mode, 'apply');
    assert.equal(linkedApplyPayload.error.code, 'RULE_SCHEMA_INVALID');
    assert.equal(linkedApply.output.includes(linkedData), false);
    assert.equal(linkedApply.output.includes(outsideData), false);
    assert.equal(linkedApply.output.includes(outsideRulesDir), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(linkedApply.output), false);
    assert.deepEqual(snapshotDirectory(outsideRulesDir), outsideSnapshot);
    assert.equal(existsSync(outsideBackupRoot), false);

    await seedRulesStore({ dataDir: failedData });
    makeOutdatedInstalledRules(failedData);
    const failedRulesDir = path.join(failedData, 'rules');
    const failedSnapshot = snapshotDirectory(failedRulesDir);
    const fsModule = require('node:fs') as typeof import('node:fs');
    const originalRename = fsModule.renameSync;
    let injected = false;
    fsModule.renameSync = ((...args: Parameters<typeof originalRename>) => {
      const toNorm = String(args[1]).split('\\').join('/');
      if (!injected && toNorm.endsWith('/rules/templates/main-coordinator.md')) {
        injected = true;
        throw new Error(`simulated publish failure at ${String(args[1])}`);
      }
      return originalRename(...args);
    }) as typeof fsModule.renameSync;
    let failedApply;
    try {
      failedApply = await runRulesMigrationCli({ dataDir: failedData, argv: ['--apply'] });
    } finally {
      fsModule.renameSync = originalRename;
    }
    assert.equal(injected, true);
    assert.notEqual(failedApply.exitCode, 0);
    const failedPayload = JSON.parse(failedApply.output) as {
      ok: boolean;
      mode: string;
      status: string;
      error: { code: string; message: string };
    };
    assert.equal(failedPayload.ok, false);
    assert.equal(failedPayload.mode, 'apply');
    assert.equal(failedPayload.status, 'failed');
    assert.equal(failedApply.output.includes(failedData), false);
    assert.equal(failedApply.output.includes(failedRulesDir), false);
    assert.equal(failedApply.output.includes('simulated publish failure'), false);
    assert.equal(/[A-Za-z]:[\\/]/.test(failedApply.output), false);
    assert.deepEqual(snapshotDirectory(failedRulesDir), failedSnapshot);
  } finally {
    await cleanupSuiteTempDir(outsideData);
    await cleanupSuiteTempDir(linkParent);
    await cleanupSuiteTempDir(failedData);
  }
});

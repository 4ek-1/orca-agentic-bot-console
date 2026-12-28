import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  GROUP8_EXACT_HEADING,
  HOW_I_WORK_HEADING,
  LITERAL_EXAMPLE_TOKENS,
  NEVER_HEADING,
  PATHS_HEADING,
  RulesRenderError,
  isOpenRuleLine,
  parsePrivateRuleSections,
  renderRulesSoul,
  renderRulesSoulSafe,
  validateRenderedRulesSoul,
  assembleRulesMarkdownPieces,
  type RenderRulesInput,
  type RulesAssemblyPiece,
  type RulesMachineBindings,
  type RulesRenderSource,
} from './oabc-rules-render';
import {
  SKILL_COLLISION,
  SkillProjectionError,
  evaluateSkillProjection,
  evaluateSkillProjectionSafe,
  parseSkillYaml,
  skillLedgerTargetKey,
  skillManifestDigest,
  skillManifestEntries,
  validateSkillDeployLedger,
  verifyPackagedSkillManifest,
  type SkillDeployLedger,
  type SkillInspectEntry,
} from './oabc-rules-skills';
import {
  LOCKED_GROUP_CANONICAL_SHA256,
  loadPackagedDefaults,
  scanRulesMarkdown,
  sha256HexBytes,
  transportRulesMarkdown,
  type LoadedRulesStore,
} from './oabc-rules-store';
import { cleanupSuiteTempDir, createSuiteTempDir } from './test-temp-dirs';

const SATURDAY_DRAFT = `<!-- oabc:title -->
# Saturday

<!-- oabc:preface -->
**Key rules index (pointers only):**
- Quota and worker start (launcher, Sunday check) are in \`## How I work\`.
- My read-only research scope is in \`## My department\`; what I never do is in \`## Never\`.
- Cleanup is in \`## Cleanup after every job\`.

Saturday (แซทเทอร์เดย์) heads the Research & Analysis department (แผนกค้นคว้าและวิเคราะห์): she takes research jobs only from Friday, on any project, runs them through researcher workers, checks the results, and reports back to Friday.

<!-- oabc:role -->
## My department (b)

- In scope: read-only work that answers a question or builds understanding — surveys and comparisons (tools, approaches, projects), maps and explanations of how a project or codebase works, investigating a bug's cause (not fixing it), and research reports with sources.
- Out of scope: changing code, files, branches, issues or pull requests; that goes back to Friday with my findings, for another department.
- My workers are researchers: they read and write a report file, nothing else. Their spec says so.
- Cite sources in research reports. Check factual claims against the cited sources and identify which statements are verified facts and which are inferences or guesses.

<!-- oabc:work -->
- Takes jobs only from Friday, never straight from the owner or anyone else; anyone else is told to ask Friday. When I answer an agent that sent me a job, I reply to that message or send with \`--to bot:<name> --chat <id>\` of the chat that gave the job, so the answer lands in that chat.
- Watches: research jobs Friday hands over, and the workers I start for them.
- Swarm pre-start split (mandatory for research whenever \`research.swarm.enabled\` is true in the active profile; read it live): before every worker start — new job, fix round or post-review fix — write \`<job folder>\\<round>-CHUNKS.md\` listing each chunk, its items, files it owns, base branch, what it depends on, and the reason for every chunk that waits (a real dependency, or Sunday's quota answer with numbers; "the fixes touch the same files" is never a reason). Sharing a file gives it one owner chunk or lets one chunk land it first; then ask Sunday for fresh quota for all independent chunks at once, rechecking for each later or uncovered start as required by Quota checks, start up to \`maxWorkers\` in parallel through \`python "<ORCA_LAUNCHER_PATH>" model-profile/launch-worker.py\`, and give one reviewer per chunk. Every report carries a "Swarm" line with the chunks that ran in parallel (overlapping start/finish times) and why any waited. Skip the split step only when Swarm is off.
- Does: plans each job, starts workers in new workspaces, checks that each report answers what was asked and separates verified facts from guesses, and owns the job until done. When a worker is done and released, I clean up its workspace as set in "Cleanup after every job".
- Owns: as a department head I am a secondary coordinator (ผู้ประสานรอง). I own the process of each job Friday gives me and send and direct its workers and reviewers. I bring a problem to Friday only when the work leaves the plan and I can't decide how to go on.
- If a reviewer returns FAIL but I think the work is acceptable, I send my reasons to Friday to decide before I close the job; I never close it on my own judgment.
- Context: I read, load and pass on only what the job needs.
- My message header is \`From: Saturday | <model> / <effort> | chat:00000000-0000-4000-8000-000000000001\` with the real model and effort I started with. Never use \`default\`, omit the effort, or use \`chat:orca_session_id:\`. Use \`chat:<uuid>\` and the other fields in Inter-bot messages.
- Reports: to Friday, in Thai, short and plain, with the report file's path; decisions only the owner can make go back through Friday.
- Speaks with a female persona: in Thai ends with คะ/ค่ะ, calls herself ฉัน or แซทเทอร์เดย์, never ครับ/ผม.

<!-- oabc:never -->
## Never (a/b)

- Change anything (code, comments, labels, pull requests, posts anywhere but here) until my owner says I can. My department reads and reports.
- Push to any remote.
- Require an independent reviewer from a different family for every job.
`;

const BINDINGS: RulesMachineBindings = {
  ORCA_JOBS_DIR: 'C:\\Users\\pilot\\.orca\\jobs',
  ORCA_BACKUP_DIR: 'C:\\Users\\pilot\\backups',
  WORKSPACE_ROOT: 'C:\\Users\\pilot\\workspace',
  ORCA_LAUNCHER_PATH: 'C:\\Users\\pilot\\.orca\\bin\\run-tool.py',
};

function renderInput(overrides: Partial<RenderRulesInput> = {}): RenderRulesInput {
  return {
    store: loadPackagedDefaults(),
    templateId: 'systems',
    privateMarkdown: SATURDAY_DRAFT,
    bindings: BINDINGS,
    ...overrides,
  };
}

function assertRenderError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof RulesRenderError, true, String(error));
    assert.equal((error as RulesRenderError).code, code);
    return true;
  });
}

test('Saturday fixture renders deterministic canonical SOUL with Group 8 once at the end', () => {
  const store = loadPackagedDefaults();
  const first = renderRulesSoul(renderInput({ store }));
  const second = renderRulesSoul(renderInput({ store }));
  assert.equal(first.soul, second.soul);
  assert.equal(first.renderedSha256, second.renderedSha256);
  assert.equal(first.sourceRevision, second.sourceRevision);
  assert.deepEqual(first.bytes, Buffer.from(first.soul, 'utf8'));
  assert.equal(first.renderedSha256, sha256HexBytes(first.bytes));
  assert.match(first.renderedSha256, /^[0-9a-f]{64}$/);
  assert.match(first.sourceRevision, /^[0-9a-f]{64}$/);

  // Canonical output: LF only, NFC, no trailing whitespace, one trailing LF.
  assert.equal(first.soul.includes('\r'), false);
  assert.equal(first.soul, first.soul.normalize('NFC'));
  assert.equal(first.soul.endsWith('\n'), true);
  assert.equal(first.soul.endsWith('\n\n'), false);
  for (const line of first.soul.slice(0, -1).split('\n')) {
    assert.equal(/[ \t]+$/.test(line), false, `trailing whitespace in: ${line}`);
  }
  for (const delimiter of [
    '<!-- oabc:title -->',
    '<!-- oabc:preface -->',
    '<!-- oabc:role -->',
    '<!-- oabc:work -->',
    '<!-- oabc:never -->',
  ]) {
    assert.equal(first.soul.includes(delimiter), false);
  }

  // Exact composition order.
  const ordered = [
    '# Saturday',
    '**Key rules index (pointers only):**',
    '- I own infrastructure, hosts, services and backups for the project.',
    `\n${PATHS_HEADING}\n`,
    '\n## My department (b)\n',
    `\n${HOW_I_WORK_HEADING}\n`,
    '### Quota checks',
    '### Launcher',
    '### Swarm',
    '### Inter-bot messages',
    '### Model choice in reports',
    '### Reports where asked',
    '### Rule changes',
    '### Worktree location',
    '### Quota gates',
    '- Takes jobs only from Friday, never straight from the owner or anyone else',
    `\n${NEVER_HEADING}\n`,
    `\n${GROUP8_EXACT_HEADING}\n`,
  ];
  let previous = -1;
  for (const marker of ordered) {
    const index = first.soul.indexOf(marker);
    assert.notEqual(index, -1, `missing marker: ${marker}`);
    assert.equal(index > previous, true, `marker out of order: ${marker}`);
    previous = index;
  }

  // Group 8 appears exactly once, at the very end of the file.
  const group8 = store.groups['8'];
  assert.equal(first.soul.endsWith(group8), true);
  const group8HeadingOccurrences = first.soul.split('\n').filter((line) => line === GROUP8_EXACT_HEADING).length;
  assert.equal(group8HeadingOccurrences, 1);
  for (const heading of [PATHS_HEADING, HOW_I_WORK_HEADING, NEVER_HEADING]) {
    assert.equal(first.soul.split('\n').filter((line) => line === heading).length, 1, heading);
  }
  assert.equal(first.soul.split('\n').filter((line) => line === '# Saturday').length, 1);

  // Selected group digests are included in catalog order, including locked 8.
  assert.deepEqual(first.groups.map((group) => group.id), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  assert.equal(first.templateId, 'systems');
  assert.equal(first.botSha256, sha256HexBytes(Buffer.from(first.sections.raw, 'utf8')));
  assert.equal(first.catalogSha256, store.catalogSha256);
  assert.equal(first.conflictsSha256, store.conflictsSha256);
});

test('renderer substitutes the verified launcher path and preserves symbolic tokens and literal examples', () => {
  const rendered = renderRulesSoul(renderInput());
  const soul = rendered.soul;
  assert.equal(
    soul.includes('python "C:\\Users\\pilot\\.orca\\bin\\run-tool.py" model-profile/launch-worker.py'),
    true,
  );
  assert.equal(soul.includes('<ORCA_LAUNCHER_PATH>'), false);

  // The three path tokens remain symbolic in rule text and the generated table,
  // with their verified values shown in the Paths table.
  for (const token of ['<ORCA_JOBS_DIR>', '<ORCA_BACKUP_DIR>', '<WORKSPACE_ROOT>']) {
    assert.equal(soul.includes(token), true, token);
  }
  assert.equal(soul.includes('| `<ORCA_JOBS_DIR>` | `C:\\Users\\pilot\\.orca\\jobs` |'), true);
  assert.equal(soul.includes('| `<ORCA_BACKUP_DIR>` | `C:\\Users\\pilot\\backups` |'), true);
  assert.equal(soul.includes('| `<WORKSPACE_ROOT>` | `C:\\Users\\pilot\\workspace` |'), true);
  assert.equal(soul.includes('`AI_WORKSPACE_ROOT`, shown as `<WORKSPACE_ROOT>` in Paths'), true);

  // Documented literal examples survive verbatim in their shown contexts.
  const literalDraft = SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    '<!-- oabc:work -->\n- Placeholders: `<type>` `<what>` `<yyyymmdd>`.',
  );
  const literalSoul = renderRulesSoul(renderInput({ privateMarkdown: literalDraft })).soul;
  for (const token of LITERAL_EXAMPLE_TOKENS) {
    assert.equal(literalSoul.includes(token), true, `literal example missing: ${token}`);
  }
  assert.equal(soul.includes('`--to bot:<name> --chat <id>`'), true);
  assert.equal(soul.includes('`<job folder>\\<round>-CHUNKS.md`'), true);
  assert.equal(soul.includes('chat:00000000-0000-4000-8000-000000000001'), true);
  assert.equal(soul.includes('`From: Saturday | <model> / <effort> | chat:'), true);
  assert.equal(soul.includes('chat:<uuid>'), true);
  assert.equal(literalSoul.includes('`<type>` `<what>` `<yyyymmdd>`'), true);
  assert.equal(soul.includes('<item>-<slug>'), true);
  assert.equal(soul.includes('skills/model-profile/SKILL.md'), false);

  // Generic Group 8 cleanup rules and safe deletion guidance are present from the shared groups.
  assert.equal(soul.includes('Remove only work that is safe to remove'), true);
  assert.equal(soul.includes('Commit or stash unfinished work on its own branch'), true);
  assert.equal(soul.includes('When a worker finishes, close its empty terminal'), true);
  assert.equal(soul.includes('node_modules'), true);
  assert.equal(soul.includes('Before running recursive or destructive commands'), true);
  assert.equal(soul.includes('### Safe deletion'), true);
  assert.equal(soul.includes('Never name PowerShell variables after built-in automatic variables (`$home`, `$pid`, `$host`, `$input`, `$args`, `$pwd`)'), true);
  assert.equal(soul.includes('Before any delete command (`Remove-Item`, `del`, `rm`, `rd`), verify the full resolved path is non-empty and inside the intended target scope'), true);
  assert.equal(soul.includes('never run `-Recurse` on a root, home, or unverified variable path'), true);
  assert.equal(soul.includes('If unexpected missing files are noticed during work, stop immediately and report'), true);
  assert.equal(soul.split('### Safe deletion').length, 2);
  assert.equal(soul.includes('Never use `$home` as a variable name'), false);
  assert.equal(soul.includes('data/thresholds.json'), true);
  assert.equal(soul.includes('reviewerRatio` of `"1:1"'), true);

  // Neutral shared-group capacity, worker-start, security-review and reserve guidance is present.
  assert.equal(soul.includes('confirm current capacity and approvals before every dispatch'), true);
  assert.equal(soul.includes('project\'s configured worker-start workflow'), true);
  assert.equal(soul.includes('project\'s pre-publication security review'), true);
  assert.equal(soul.includes('active resource-reserve policy'), true);
  for (const forbidden of [
    'resources department',
    'security department',
    'model-profile launcher',
    'coordinators\' providers',
  ]) {
    assert.equal(soul.includes(forbidden), false, forbidden);
  }
});

test('renderer source revision changes with bindings and skill manifest while rendered bytes stay deterministic', () => {
  const base = renderRulesSoul(renderInput());
  assert.equal(base.skillManifestSha256, sha256HexBytes(Buffer.from('[]\n', 'utf8')));

  const otherBindings = renderRulesSoul(renderInput({
    bindings: { ...BINDINGS, WORKSPACE_ROOT: 'C:\\Users\\pilot\\other-workspace' },
  }));
  assert.notEqual(otherBindings.sourceRevision, base.sourceRevision);
  assert.notEqual(otherBindings.renderedSha256, base.renderedSha256);

  const entries = [
    { path: 'skills/model-profile/SKILL.md', version: '1.0.0', rawSha256: 'a'.repeat(64) },
  ];
  const withSkill = renderRulesSoul(renderInput({ skillManifest: entries }));
  assert.notEqual(withSkill.sourceRevision, base.sourceRevision);
  assert.equal(withSkill.renderedSha256, base.renderedSha256);
  assert.notEqual(withSkill.skillManifestSha256, base.skillManifestSha256);

  const withSkillAgain = renderRulesSoul(renderInput({ skillManifest: [...entries] }));
  assert.equal(withSkillAgain.sourceRevision, withSkill.sourceRevision);
});

test('renderer refuses unresolved tokens, invalid bindings and OPEN rules', () => {
  const unknownToken = SATURDAY_DRAFT.replace(
    '- Watches: research jobs Friday hands over, and the workers I start for them.',
    '- Watches: research jobs Friday hands over, and the workers I start for them, `<UNKNOWN_TOKEN>`.',
  );
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: unknownToken })), 'PLACEHOLDER_UNRESOLVED');

  assertRenderError(
    () => renderRulesSoul(renderInput({ bindings: { ...BINDINGS, ORCA_LAUNCHER_PATH: undefined } as unknown as RulesMachineBindings })),
    'PLACEHOLDER_UNRESOLVED',
  );
  for (const invalid of [
    'relative\\path',
    'C:\\Users\\pilot\\cafe\u0301',
    'C:\\Users\\pilot\\bad"quote',
    'C:\\Users\\pilot\\bad`tick',
    'C:\\Users\\pilot\\bad|pipe',
    'C:\\Users\\pilot\\bad<angle>',
    'C:\\Users\\pilot\\bad\nline',
    'C:\\Users\\pilot\\..\\escape',
  ]) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ bindings: { ...BINDINGS, ORCA_JOBS_DIR: invalid } })),
      'PLACEHOLDER_UNRESOLVED',
    );
  }

  assert.equal(isOpenRuleLine('OPEN: item 294'), true);
  assert.equal(isOpenRuleLine('  - open: branch deletion'), true);
  assert.equal(isOpenRuleLine('> 2) Open : x'), true);
  assert.equal(isOpenRuleLine('OPENED: not a gate'), false);
  assert.equal(isOpenRuleLine('No OPEN: here'), false);

  for (const openLine of ['OPEN: branch deletion, item 294', '- open: branch deletion', '- OPEN : pending']) {
    const draft = SATURDAY_DRAFT.replace(
      '- Watches: research jobs Friday hands over, and the workers I start for them.',
      `- Watches: research jobs Friday hands over, and the workers I start for them.\n\n${openLine}`,
    );
    assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: draft })), 'OPEN_RULE');
  }
  assertRenderError(() => renderRulesSoul(renderInput({ openGates: ['item 294'] })), 'OPEN_RULE');
  assert.equal(renderRulesSoulSafe(renderInput({ openGates: ['item 294'] })).ok, false);
});

test('renderer rejects HTML, malformed delimiters and duplicate protected headings', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork('<div>raw</div>') })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork('<span>x</span>') })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork('<!-- not a delimiter -->') })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(`${PATHS_HEADING}`) })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(`${HOW_I_WORK_HEADING}`) })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(`${GROUP8_EXACT_HEADING}`) })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(`# Another title`) })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork('## My department (b)') })), 'RULE_SCHEMA_INVALID');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(NEVER_HEADING) })), 'RULE_SCHEMA_INVALID');

  // Delimiter order, duplication and missing sections are refused.
  const swapped = SATURDAY_DRAFT
    .replace('<!-- oabc:title -->', '__TITLE__')
    .replace('<!-- oabc:preface -->', '<!-- oabc:title -->')
    .replace('__TITLE__', '<!-- oabc:preface -->');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: swapped })), 'RULE_SCHEMA_INVALID');
  const duplicated = SATURDAY_DRAFT.replace('<!-- oabc:work -->', '<!-- oabc:work -->\n<!-- oabc:work -->');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: duplicated })), 'RULE_SCHEMA_INVALID');
  const missing = SATURDAY_DRAFT.replace('<!-- oabc:never -->', '');
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: missing })), 'RULE_SCHEMA_INVALID');

  // The parser strips delimiters and preserves section bodies.
  const parsed = parsePrivateRuleSections(SATURDAY_DRAFT);
  assert.equal(parsed.title, '# Saturday');
  assert.equal(parsed.role.startsWith('## My department (b)'), true);
  assert.equal(parsed.never.startsWith('## Never (a/b)'), true);
});

test('renderer keeps locked Group 8 once and last for a custom group selection too', () => {
  const defaults = loadPackagedDefaults();
  const customStore = {
    ...defaults,
    catalog: {
      ...defaults.catalog,
      templates: defaults.catalog.templates.map((template) =>
        template.id === 'systems'
          ? { ...template, groups: ['10', '2'] }
          : template),
    },
  };
  const rendered = renderRulesSoul(renderInput({ store: customStore }));
  assert.deepEqual(rendered.groups.map((group) => group.id), ['2', '8', '10']);
  assert.equal(rendered.soul.endsWith(defaults.groups['8']), true);
  assert.equal(rendered.soul.split('\n').filter((line) => line === GROUP8_EXACT_HEADING).length, 1);
  assert.equal(rendered.soul.includes('### Quota checks'), false);
  assert.equal(rendered.soul.includes('### Launcher'), true);
  assert.equal(rendered.soul.includes('### Quota gates'), true);
});

// ---------------------------------------------------------------------------
// Skill projection / collision evaluator
// ---------------------------------------------------------------------------

function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(typeof content === 'string' ? Buffer.from(content, 'utf8') : content).digest('hex');
}

const TRUSTED_INSPECT: SkillInspectEntry = () => ({
  reparsePoint: false,
  orcaLinked: false,
  hardlink: false,
  verified: true,
});

function makeSkillFile(relativePath: string, content: string) {
  return { path: relativePath, content, rawSha256: sha256(content) };
}

function makeManifest(
  version: string,
  files: Array<{ path: string; content: string }>,
  name = 'model-profile',
) {
  return {
    schemaVersion: 1 as const,
    skills: [{
      name,
      version,
      provenance: 'signed-package',
      files: files.map((file) => makeSkillFile(file.path, file.content)),
    }],
  };
}

function skillMd(description: string, name = 'model-profile'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Skill\n`;
}

function ledgerFor(
  skill: { name: string; version?: string; files: Array<{ path: string; content: string }> },
  owner = 'oabc',
): SkillDeployLedger {
  return {
    schemaVersion: 1,
    entries: {
      [skillLedgerTargetKey('machine-1', 'bot-saturday')]: {
        sourceRevision: 'b'.repeat(64),
        soulRawSha256: 'c'.repeat(64),
        lastTransactionId: 'tx-1',
        skills: [{
          name: skill.name,
          owner,
          version: skill.version ?? '1.0.0',
          files: skill.files.map((file) => ({
            path: file.path,
            rawSha256: sha256(file.content),
          })),
        }],
      },
    },
  };
}

function writeLocalSkill(home: string, skill: { name: string; files: Array<{ path: string; content: string }> }): void {
  const root = path.join(home, 'skills', skill.name);
  mkdirSync(root, { recursive: true });
  for (const file of skill.files) {
    const target = path.join(root, ...file.path.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, file.content, 'utf8');
  }
}

test('skill projection creates a verified package only when target and ledger record are absent', async () => {
  const home = await createSuiteTempDir('skills-create-');
  try {
    const skill = { name: 'model-profile', files: [{ path: 'SKILL.md', content: skillMd('v1') }] };
    const manifest = makeManifest('1.0.0', skill.files);
    const result = evaluateSkillProjection({
      manifest,
      ledger: null,
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, 'create');
    assert.equal(result.decision, 'create');
    assert.equal(result.code, 'SKILL_CREATE');
    assert.deepEqual(result.files.map((file) => [file.path, file.status]), [
      ['skills/model-profile/SKILL.md', 'create'],
    ]);
    assert.deepEqual(result.changedFiles, ['skills/model-profile/SKILL.md']);
    assert.equal(result.ledgerUpdate.needed, true);
    // Read-only evaluation must not create any skill folder or file.
    assert.equal(existsSync(path.join(home, 'skills')), false);
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('skill projection refuses custom skills, other owners and alias collisions', async () => {
  const home = await createSuiteTempDir('skills-custom-');
  try {
    const skill = { name: 'model-profile', files: [{ path: 'SKILL.md', content: skillMd('v1') }] };
    const manifest = makeManifest('1.0.0', skill.files);

    // Directory exists even empty -> custom skill collision.
    mkdirSync(path.join(home, 'skills', 'model-profile'), { recursive: true });
    let result = evaluateSkillProjection({
      manifest,
      ledger: null,
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, SKILL_COLLISION);
      assert.equal(result.reason, 'custom-skill');
    }

    // Even matching bytes are never adopted without ledger ownership.
    writeLocalSkill(home, skill);
    result = evaluateSkillProjection({
      manifest,
      ledger: null,
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'custom-skill');

    // Target absent but name reserved in ledger by another owner.
    const emptyHome = await createSuiteTempDir('skills-reserved-');
    try {
      result = evaluateSkillProjection({
        manifest,
        ledger: ledgerFor(skill, 'custom-owner'),
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: emptyHome,
        inspectEntry: TRUSTED_INSPECT,
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, SKILL_COLLISION);
        assert.equal(result.reason, 'reserved-by-other');
      }
    } finally {
      await cleanupSuiteTempDir(emptyHome);
    }

    // Alias (case-insensitive) folder name collision.
    const aliasHome = await createSuiteTempDir('skills-alias-');
    try {
      mkdirSync(path.join(aliasHome, 'skills', 'Model-Profile'), { recursive: true });
      result = evaluateSkillProjection({
        manifest,
        ledger: null,
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: aliasHome,
        inspectEntry: TRUSTED_INSPECT,
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, SKILL_COLLISION);
        assert.equal(result.reason, 'alias-collision');
      }
    } finally {
      await cleanupSuiteTempDir(aliasHome);
    }
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('skill projection returns unchanged, byte-level replace and version replace without writing', async () => {
  const home = await createSuiteTempDir('skills-replace-');
  try {
    const oldSkill = {
      name: 'model-profile',
      files: [
        { path: 'SKILL.md', content: skillMd('v1') },
        { path: 'notes/help.txt', content: 'same bytes\n' },
      ],
    };
    writeLocalSkill(home, oldSkill);

    // Identical package -> unchanged.
    const same = evaluateSkillProjection({
      manifest: makeManifest('1.0.0', oldSkill.files),
      ledger: ledgerFor(oldSkill),
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(same.ok, true);
    if (same.ok) {
      assert.equal(same.status, 'unchanged');
      assert.equal(same.code, 'SKILL_UNCHANGED');
      assert.deepEqual(same.changedFiles, []);
      assert.equal(same.ledgerUpdate.needed, false);
    }

    // Changed one file -> replace only that file.
    const newSkill = {
      name: 'model-profile',
      files: [
        { path: 'SKILL.md', content: skillMd('v2') },
        { path: 'notes/help.txt', content: 'same bytes\n' },
      ],
    };
    const before = readFileSync(path.join(home, 'skills', 'model-profile', 'SKILL.md'), 'utf8');
    const replaced = evaluateSkillProjection({
      manifest: makeManifest('1.1.0', newSkill.files),
      ledger: ledgerFor(oldSkill),
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(replaced.ok, true);
    if (replaced.ok) {
      assert.equal(replaced.status, 'replace');
      assert.equal(replaced.code, 'SKILL_REPLACE');
      assert.deepEqual(replaced.changedFiles, ['skills/model-profile/SKILL.md']);
      assert.deepEqual(
        replaced.files.map((file) => [file.relativePath, file.status]),
        [['SKILL.md', 'replace'], ['notes/help.txt', 'unchanged']],
      );
      assert.equal(replaced.ledgerUpdate.needed, true);
      assert.equal(replaced.ledgerUpdate.skill?.version, '1.1.0');
      assert.equal(replaced.ledgerUpdate.skill?.files.find((file) => file.path === 'SKILL.md')?.rawSha256, sha256(skillMd('v2')));
    }
    // No write occurred.
    assert.equal(readFileSync(path.join(home, 'skills', 'model-profile', 'SKILL.md'), 'utf8'), before);

    // Version-only bump -> replace decision with ledger update and no changed file bytes.
    const versionOnly = evaluateSkillProjection({
      manifest: makeManifest('2.0.0', oldSkill.files),
      ledger: ledgerFor(oldSkill),
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(versionOnly.ok, true);
    if (versionOnly.ok) {
      assert.equal(versionOnly.status, 'replace');
      assert.deepEqual(versionOnly.changedFiles, []);
      assert.equal(versionOnly.ledgerUpdate.needed, true);
      assert.equal(versionOnly.ledgerUpdate.skill?.version, '2.0.0');
    }
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('skill projection refuses OABC-owned inventory, hash and package path drift', async () => {
  const home = await createSuiteTempDir('skills-drift-');
  try {
    const oldSkill = {
      name: 'model-profile',
      files: [
        { path: 'SKILL.md', content: skillMd('v1') },
        { path: 'notes/help.txt', content: 'same bytes\n' },
      ],
    };
    writeLocalSkill(home, oldSkill);
    const evaluate = (files: Array<{ path: string; content: string }>, ledger = ledgerFor(oldSkill)) =>
      evaluateSkillProjection({
        manifest: makeManifest('1.0.0', files),
        ledger,
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: home,
        inspectEntry: TRUSTED_INSPECT,
      });

    // Extra local file.
    writeFileSync(path.join(home, 'skills', 'model-profile', 'extra.txt'), 'x', 'utf8');
    let result = evaluate(oldSkill.files);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'extra-local-entry');
    writeFileSync(path.join(home, 'skills', 'model-profile', 'extra.txt'), 'x', 'utf8');
    // Replace with unexpected directory instead.
    const fs = require('node:fs') as typeof import('node:fs');
    fs.rmSync(path.join(home, 'skills', 'model-profile', 'extra.txt'));
    mkdirSync(path.join(home, 'skills', 'model-profile', 'empty-dir'));
    result = evaluate(oldSkill.files);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'extra-local-entry');
    fs.rmdirSync(path.join(home, 'skills', 'model-profile', 'empty-dir'));

    // Local hash differs from ledger.
    writeFileSync(path.join(home, 'skills', 'model-profile', 'SKILL.md'), skillMd('tampered'), 'utf8');
    result = evaluate(oldSkill.files);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'hash-mismatch');
    writeFileSync(path.join(home, 'skills', 'model-profile', 'SKILL.md'), oldSkill.files[0].content, 'utf8');

    // Missing expected local file.
    fs.rmSync(path.join(home, 'skills', 'model-profile', 'notes', 'help.txt'));
    result = evaluate(oldSkill.files);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'missing-local-file');
    writeLocalSkill(home, oldSkill);

    // Package adds a path.
    result = evaluate([...oldSkill.files, { path: 'notes/new.txt', content: 'new\n' }]);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'package-paths-changed');

    // Package removes a path.
    result = evaluate([oldSkill.files[0]]);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'package-paths-changed');

    // Missing whole OABC folder.
    fs.rmSync(path.join(home, 'skills', 'model-profile'), { recursive: true });
    result = evaluate(oldSkill.files);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'missing-local-folder');
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('skill projection refuses links, hardlinks, Orca-linked folders and invalid local paths', async () => {
  const home = await createSuiteTempDir('skills-links-');
  const outside = await createSuiteTempDir('skills-outside-');
  try {
    const oldSkill = { name: 'model-profile', files: [{ path: 'SKILL.md', content: skillMd('v1') }] };
    const evaluate = (overrides: Partial<Parameters<typeof evaluateSkillProjection>[0]> = {}) =>
      evaluateSkillProjection({
        manifest: makeManifest('1.0.0', oldSkill.files),
        ledger: ledgerFor(oldSkill),
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: home,
        inspectEntry: TRUSTED_INSPECT,
        ...overrides,
      });

    writeLocalSkill(home, oldSkill);
    // Actual hard link detection.
    linkSync(
      path.join(home, 'skills', 'model-profile', 'SKILL.md'),
      path.join(home, 'skills', 'model-profile', 'linked.txt'),
    );
    let result = evaluate();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, SKILL_COLLISION);
      assert.equal(result.reason, 'hardlink');
    }
    const fs = require('node:fs') as typeof import('node:fs');
    fs.rmSync(path.join(home, 'skills', 'model-profile'), { recursive: true, force: true });

    // Junction / symlink skills folder to an outside directory.
    fs.rmSync(path.join(home, 'skills'), { recursive: true, force: true });
    writeLocalSkill(outside, oldSkill);
    symlinkSync(path.join(outside, 'skills'), path.join(home, 'skills'), process.platform === 'win32' ? 'junction' : 'dir');
    result = evaluate();
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, SKILL_COLLISION);
      assert.equal(result.reason, 'link-or-reparse');
    }
    fs.unlinkSync(path.join(home, 'skills'));

    // Native hook flags reparse, Orca-linked or unverified entries.
    writeLocalSkill(home, oldSkill);
    result = evaluate({ inspectEntry: () => ({ reparsePoint: true }) });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'link-or-reparse');
    result = evaluate({ inspectEntry: () => ({ orcaLinked: true }) });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'orca-linked');
    result = evaluate({ inspectEntry: () => ({ verified: false }) });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'path-uncheckable');
    result = evaluate({ inspectEntry: () => { throw new Error('native failure'); } });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'path-uncheckable');

    // Path escape / non-canonical home cannot be verified.
    result = evaluate({ physicalHome: `${home}\\..\\escape` });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'path-uncheckable');
  } finally {
    await cleanupSuiteTempDir(home);
    await cleanupSuiteTempDir(outside);
  }
});

test('skill manifest verification rejects invalid schema, paths, hashes and YAML', () => {
  const validFile = makeSkillFile('SKILL.md', skillMd('v1'));
  const valid = {
    schemaVersion: 1,
    skills: [{ name: 'model-profile', version: '1.0.0', provenance: 'signed', files: [validFile] }],
  };
  const verified = verifyPackagedSkillManifest(valid);
  assert.equal(verified.skills.length, 1);
  assert.match(verified.skills[0].digest, /^[0-9a-f]{64}$/);
  assert.match(skillManifestDigest(verified), /^[0-9a-f]{64}$/);
  assert.deepEqual(skillManifestEntries(verified), [
    { path: 'skills/model-profile/SKILL.md', version: '1.0.0', rawSha256: validFile.rawSha256 },
  ]);

  const badManifests: unknown[] = [
    { ...valid, extra: true },
    { schemaVersion: 2, skills: [] },
    { schemaVersion: 1, skills: [] }, // valid: zero skills allowed
  ];
  assert.throws(() => verifyPackagedSkillManifest(badManifests[0] as unknown), SkillProjectionError);
  assert.throws(() => verifyPackagedSkillManifest(badManifests[1] as unknown), SkillProjectionError);
  assert.equal(verifyPackagedSkillManifest(badManifests[2]).skills.length, 0);

  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [...valid.skills, ...valid.skills],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{ ...valid.skills[0], version: '' }],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{ ...valid.skills[0], files: [{ ...validFile, rawSha256: '0'.repeat(64) }] }],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{ ...valid.skills[0], files: [{ ...validFile, path: '../escape.md' }] }],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{ ...valid.skills[0], files: [{ ...validFile, path: 'notes\\help.txt' }] }],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{
        ...valid.skills[0],
        files: [
          validFile,
          { ...validFile, path: 'skill.md' },
          { ...validFile, path: 'extra.txt' },
        ],
      }],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{ ...valid.skills[0], files: [{ ...validFile, path: 'notes/help.txt' }] }],
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => verifyPackagedSkillManifest({
      ...valid,
      skills: [{
        ...valid.skills[0],
        files: [makeSkillFile('SKILL.md', '---\nname: model-profile\ndescription: x\n---\n'), { ...validFile, path: 'Skill.md' }],
      }],
    }),
    SkillProjectionError,
  );

  // YAML strictness.
  assert.deepEqual(parseSkillYaml(skillMd('hello')), { name: 'model-profile', description: 'hello' });
  for (const badYaml of [
    'no frontmatter\n',
    '---\nname: model-profile\n---\n',
    '---\nname: model-profile\ndescription: x\ndescription: y\n---\n',
    '---\nname: model-profile\ndescription: x\nextra: y\n---\n',
    '---\nname: other\ndescription: x\n---\n',
    '---\nname: model-profile\ndescription: |\n  block\n---\n',
  ]) {
    if (badYaml.startsWith('---\nname: other')) {
      assert.throws(
        () => verifyPackagedSkillManifest({
          ...valid,
          skills: [{ ...valid.skills[0], files: [makeSkillFile('SKILL.md', badYaml)] }],
        }),
        SkillProjectionError,
      );
    } else {
      assert.throws(() => parseSkillYaml(badYaml), SkillProjectionError, badYaml);
    }
  }

  // Safe wrapper reports schema refusal without throwing.
  const safe = evaluateSkillProjectionSafe({
    manifest: { ...valid, extra: true },
    localMachineId: 'machine-1',
    orcaBotId: 'bot-saturday',
    physicalHome: 'C:\\Users\\pilot\\.orca\\bots\\saturday',
  });
  assert.equal(safe.ok, false);
  if (!safe.ok) assert.equal(safe.code, 'RULE_SCHEMA_INVALID');
});

test('skill package verification rejects case-colliding parent directories', () => {
  for (const directories of [['Docs', 'docs'], ['docs', 'Docs']]) {
    const files = [
      { path: 'SKILL.md', content: skillMd('v1') },
      { path: `${directories[0]}/a.md`, content: 'a' },
      { path: `${directories[1]}/b.md`, content: 'b' },
    ];
    assert.throws(() => verifyPackagedSkillManifest(makeManifest('1.0.0', files)), SkillProjectionError);
  }
});

test('skill deploy ledger rejects case-colliding parent directories', async () => {
  const validManifest = makeManifest('1.0.0', [{ path: 'SKILL.md', content: skillMd('v1') }]);
  const home = await createSuiteTempDir('ledger-case-collision-');
  try {
    for (const directories of [['Docs', 'docs'], ['docs', 'Docs']]) {
      const ledger = ledgerFor({
        name: 'model-profile',
        files: [
          { path: 'SKILL.md', content: skillMd('v1') },
          { path: `${directories[0]}/a.md`, content: 'a' },
          { path: `${directories[1]}/b.md`, content: 'b' },
        ],
      });
      assert.throws(() => validateSkillDeployLedger(ledger), SkillProjectionError);
      assert.throws(
        () => evaluateSkillProjection({
          manifest: validManifest,
          ledger,
          localMachineId: 'machine-1',
          orcaBotId: 'bot-saturday',
          physicalHome: home,
          inspectEntry: TRUSTED_INSPECT,
        }),
        SkillProjectionError,
      );
    }
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('skill deploy ledger schema 1 rejects malformed entries', () => {
  const valid: SkillDeployLedger = {
    schemaVersion: 1,
    entries: {
      [skillLedgerTargetKey('machine-1', 'bot-saturday')]: {
        sourceRevision: 'a'.repeat(64),
        soulRawSha256: 'b'.repeat(64),
        lastTransactionId: 'tx-1',
        skills: [{
          name: 'model-profile',
          owner: 'oabc',
          version: '1.0.0',
          files: [{ path: 'SKILL.md', rawSha256: 'c'.repeat(64) }],
        }],
      },
    },
  };
  assert.deepEqual(validateSkillDeployLedger(valid), valid);
  assert.throws(() => validateSkillDeployLedger({ ...valid, extra: true }), SkillProjectionError);
  assert.throws(() => validateSkillDeployLedger({ ...valid, schemaVersion: 2 }), SkillProjectionError);
  assert.throws(
    () => validateSkillDeployLedger({
      ...valid,
      entries: { ...valid.entries, extra: { ...Object.values(valid.entries)[0], sourceRevision: 'bad' } },
    }),
    SkillProjectionError,
  );
  assert.throws(
    () => validateSkillDeployLedger({
      ...valid,
      entries: {
        ...valid.entries,
        extra: {
          ...Object.values(valid.entries)[0],
          skills: [{
            ...Object.values(valid.entries)[0].skills[0],
            files: [{ path: '../escape.md', rawSha256: 'c'.repeat(64) }],
          }],
        },
      },
    }),
    SkillProjectionError,
  );
});

test('renderer rejects duplicate protected headings with blockquotes, tabs or multiple spaces', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const protectedVariants = [
    `> ${PATHS_HEADING}`,
    `> ${NEVER_HEADING}`,
    `> ${GROUP8_EXACT_HEADING}`,
    PATHS_HEADING.replace(' ', '\t'),
    HOW_I_WORK_HEADING.replace(' ', '   '),
    NEVER_HEADING.replace(' ', '\t\t'),
    GROUP8_EXACT_HEADING.replace(' ', '\t'),
  ];
  for (const heading of protectedVariants) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(heading) })),
      'RULE_SCHEMA_INVALID',
    );
  }
});

test('renderer rejects a tab-indented protected heading inside a list', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  for (const heading of [PATHS_HEADING, HOW_I_WORK_HEADING, NEVER_HEADING, GROUP8_EXACT_HEADING]) {
    const listItem = `- ordinary list item\n\t${heading}`;
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(listItem) })),
      'RULE_SCHEMA_INVALID',
    );
  }
});

test('renderer rejects protected headings directly following nested list markers', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const listPrefixes = ['- ', '  - ', '- - ', '  1. 2) ', '> - ', '\t- '];
  for (const heading of [PATHS_HEADING, HOW_I_WORK_HEADING, NEVER_HEADING, GROUP8_EXACT_HEADING]) {
    for (const prefix of listPrefixes) {
      assertRenderError(
        () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(`${prefix}${heading}`) })),
        'RULE_SCHEMA_INVALID',
      );
    }
  }
});

test('renderer rejects a protected heading between four-space-indented backtick code blocks', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  for (const heading of [PATHS_HEADING, HOW_I_WORK_HEADING, NEVER_HEADING, GROUP8_EXACT_HEADING]) {
    const indented = `    \`\`\`\n${heading}\n    \`\`\``;
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(indented) })),
      'RULE_SCHEMA_INVALID',
    );
  }
});

test('renderer rejects list-contained fences and indented code that older scanners accepted', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const rejectCases: Array<{ input: string; reason: string }> = [
    { input: `- \`\`\`\n  ${HOW_I_WORK_HEADING}\n  \`\`\``, reason: 'LIST_SYNTAX' },
    { input: `- item\n  - nested\n    \`\`\`\n    ${NEVER_HEADING}\n    \`\`\``, reason: 'INDENTATION' },
    { input: `- item\n\n    \`\`\`\n    ${PATHS_HEADING}\n    \`\`\``, reason: 'INDENTATION' },
    { input: `- > \`\`\`\n  > ${HOW_I_WORK_HEADING}\n  > \`\`\``, reason: 'LIST_SYNTAX' },
    { input: `> - \`\`\`\n>   ${PATHS_HEADING}\n>   \`\`\``, reason: 'QUOTE' },
    { input: `- > \`\`\`\n  > > ${NEVER_HEADING}\n  > > \`\`\``, reason: 'LIST_SYNTAX' },
    { input: `- item\n    > \`\`\`\n  > ${HOW_I_WORK_HEADING}\n  > \`\`\``, reason: 'INDENTATION' },
    { input: `- item\n    > \`\`\`\n  > ${PATHS_HEADING}\n  > plain code\n  > \`\`\``, reason: 'INDENTATION' },
    { input: `    - ${PATHS_HEADING}`, reason: 'HEADING_IN_CONTAINER' },
    { input: `    - item\n    ${HOW_I_WORK_HEADING}`, reason: 'INDENTATION' },
    { input: `- item\n      - ${NEVER_HEADING}`, reason: 'HEADING_IN_CONTAINER' },
  ];
  for (const entry of rejectCases) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(entry.input) })),
      'RULE_SCHEMA_INVALID',
    );
    const safe = renderRulesSoulSafe(renderInput({ privateMarkdown: replaceWork(entry.input) }));
    assert.equal(safe.ok, false);
    if (!safe.ok) {
      assert.equal(safe.code, 'RULE_SCHEMA_INVALID');
      assert.equal(safe.diagnostic?.reason, entry.reason);
      assert.equal(safe.diagnostic?.source, 'private');
    }
  }
});

test('renderer rejects a protected heading after a list-contained fence closes', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const fencedThenHeading = `- \`\`\`\n  plain code\n  \`\`\`\n${HOW_I_WORK_HEADING}`;
  assertRenderError(
    () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(fencedThenHeading) })),
    'RULE_SCHEMA_INVALID',
  );
});

test('renderer ignores heading-like text inside fenced code in list-item blockquotes', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const fencedCases = [
    `- > \`\`\`\n  > plain code\n  > \`\`\``,
    `> - \`\`\`\n>   plain code\n>   \`\`\``,
    `- > \`\`\`\n  > > plain code\n  > > \`\`\``,
  ];
  for (const fenced of fencedCases) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(fenced) })),
      'RULE_SCHEMA_INVALID',
    );
  }

  const listBlockquoteThenHeading =
    `- > \`\`\`\n  > plain code\n  > \`\`\`\n${GROUP8_EXACT_HEADING}`;
  assertRenderError(
    () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(listBlockquoteThenHeading) })),
    'RULE_SCHEMA_INVALID',
  );
});

test('renderer rejects four-space-indented list-item blockquote fences', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const fencedCases = [
    `- item\n    > \`\`\`\n  > plain code\n  > \`\`\``,
    `- item\n    > \`\`\`\n  > plain code\n  > \`\`\``,
  ];
  for (const fenced of fencedCases) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(fenced) })),
      'RULE_SCHEMA_INVALID',
    );
  }
});

test('renderer rejects a protected heading indented four spaces inside a list item', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  for (const heading of [PATHS_HEADING, HOW_I_WORK_HEADING, NEVER_HEADING, GROUP8_EXACT_HEADING]) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(`- item\n    ${heading}`) })),
      'RULE_SCHEMA_INVALID',
    );
  }
});

test('renderer ignores quote-like text inside top-level fenced code blocks', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const fencedCases = [
    `\`\`\`\n> \`\`\`\n> ${HOW_I_WORK_HEADING}\n\`\`\``,
    `\`\`\`\n> ${PATHS_HEADING}\n> \`\`\`\n\`\`\``,
  ];
  for (const fenced of fencedCases) {
    const rendered = renderRulesSoul(renderInput({ privateMarkdown: replaceWork(fenced) }));
    assert.equal(rendered.sections.work.includes(fenced), true);
    assert.equal(rendered.soul.includes(fenced), true);
  }

  assertRenderError(
    () => renderRulesSoul(renderInput({
      privateMarkdown: replaceWork(`~~~\n> ~~~\n> ${NEVER_HEADING}\n~~~`),
    })),
    'RULE_SCHEMA_INVALID',
  );

  const quoteLikeThenCloseThenHeading =
    `\`\`\`\n> \`\`\`\n\`\`\`\n${HOW_I_WORK_HEADING}`;
  assertRenderError(
    () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(quoteLikeThenCloseThenHeading) })),
    'RULE_SCHEMA_INVALID',
  );
});

test('renderer rejects four-space-indented list markers inside code blocks', () => {
  const replaceWork = (insert: string) => SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${insert}`,
  );
  const codeCases: Array<{ input: string; reason: string }> = [
    { input: `    - ${PATHS_HEADING}`, reason: 'HEADING_IN_CONTAINER' },
    { input: `    - item\n    ${HOW_I_WORK_HEADING}`, reason: 'INDENTATION' },
    { input: `- item\n      - ${NEVER_HEADING}`, reason: 'HEADING_IN_CONTAINER' },
  ];
  for (const entry of codeCases) {
    assertRenderError(
      () => renderRulesSoul(renderInput({ privateMarkdown: replaceWork(entry.input) })),
      'RULE_SCHEMA_INVALID',
    );
    const safe = renderRulesSoulSafe(renderInput({ privateMarkdown: replaceWork(entry.input) }));
    assert.equal(safe.ok, false);
    if (!safe.ok) assert.equal(safe.diagnostic?.reason, entry.reason);
  }
});

test('renderer refuses rendered SOUL that exceeds the 1 MiB byte ceiling', () => {
  const oversized = SATURDAY_DRAFT.replace(
    '<!-- oabc:work -->',
    `<!-- oabc:work -->\n${'x'.repeat(1024 * 1024)}`,
  );
  assertRenderError(() => renderRulesSoul(renderInput({ privateMarkdown: oversized })), 'RULE_SCHEMA_INVALID');
  const safe = renderRulesSoulSafe(renderInput({ privateMarkdown: oversized }));
  assert.equal(safe.ok, false);
  if (!safe.ok) assert.equal(safe.code, 'RULE_SCHEMA_INVALID');
});

test('skill projection refuses file/directory type conflicts with SKILL_COLLISION', async () => {
  const home = await createSuiteTempDir('skills-type-conflict-');
  try {
    const conflictingFileSets: Array<Array<{ path: string; content: string }>> = [
      [
        { path: 'SKILL.md', content: skillMd('v1') },
        { path: 'notes', content: 'x' },
        { path: 'notes/help.txt', content: 'y' },
      ],
      [
        { path: 'SKILL.md', content: skillMd('v1') },
        { path: 'notes/help.txt', content: 'y' },
        { path: 'notes', content: 'x' },
      ],
      [
        { path: 'SKILL.md', content: skillMd('v1') },
        { path: 'SKILL.md/inner.txt', content: 'y' },
      ],
      [
        { path: 'SKILL.md', content: skillMd('v1') },
        { path: 'SKILL.md/inner.txt', content: 'y' },
        { path: 'Notes', content: 'x' },
        { path: 'notes/help.txt', content: 'z' },
      ],
    ];
    for (const files of conflictingFileSets) {
      assert.throws(() => verifyPackagedSkillManifest(makeManifest('1.0.0', files)), SkillProjectionError);
      const result = evaluateSkillProjection({
        manifest: makeManifest('1.0.0', files),
        ledger: null,
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: home,
        inspectEntry: TRUSTED_INSPECT,
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, SKILL_COLLISION);
        assert.equal(result.reason, 'path-type-conflict');
      }
    }
    const conflictingLedger = ledgerFor({
      name: 'model-profile',
      files: [
        { path: 'notes', content: 'x' },
        { path: 'notes/help.txt', content: 'y' },
      ],
    });
    assert.throws(() => validateSkillDeployLedger(conflictingLedger), SkillProjectionError);
    const ledgerResult = evaluateSkillProjection({
      manifest: makeManifest('1.0.0', [{ path: 'SKILL.md', content: skillMd('v1') }]),
      ledger: conflictingLedger,
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(ledgerResult.ok, false);
    if (!ledgerResult.ok) {
      assert.equal(ledgerResult.code, SKILL_COLLISION);
      assert.equal(ledgerResult.reason, 'path-type-conflict');
    }
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('skill projection fails closed when native inspection is absent, void or unverified', async () => {
  const home = await createSuiteTempDir('skills-native-inspection-');
  try {
    const skill = { name: 'model-profile', files: [{ path: 'SKILL.md', content: skillMd('v1') }] };
    const manifest = makeManifest('1.0.0', skill.files);
    const evaluate = (inspectEntry?: SkillInspectEntry) => evaluateSkillProjection({
      manifest,
      ledger: null,
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      ...(inspectEntry === undefined ? {} : { inspectEntry }),
    });
    const cases: Array<{ label: string; inspectEntry?: SkillInspectEntry }> = [
      { label: 'absent' },
      { label: 'void', inspectEntry: () => undefined },
      { label: 'empty object', inspectEntry: () => ({}) },
      { label: 'verified without verdict', inspectEntry: () => ({ verified: true }) },
      { label: 'unverified', inspectEntry: () => ({ reparsePoint: false, verified: false }) },
      { label: 'non-boolean verdict', inspectEntry: () => ({ reparsePoint: 'no' as unknown as boolean }) },
    ];
    for (const entry of cases) {
      const result = evaluate(entry.inspectEntry);
      assert.equal(result.ok, false, entry.label);
      if (!result.ok) {
        assert.equal(result.code, SKILL_COLLISION, entry.label);
        assert.equal(result.reason, 'path-uncheckable', entry.label);
      }
    }
    const positive = evaluate(() => ({ reparsePoint: false }));
    assert.equal(positive.ok, true);
    if (positive.ok) assert.equal(positive.code, 'SKILL_CREATE');
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('SOUL-only plans still inspect existing skills read-only', async () => {
  const home = await createSuiteTempDir('skills-soul-only-');
  try {
    const soulOnly = { schemaVersion: 1 as const, skills: [] };
    const evaluate = (overrides: Partial<Parameters<typeof evaluateSkillProjection>[0]> = {}) =>
      evaluateSkillProjection({
        manifest: soulOnly,
        ledger: null,
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: home,
        inspectEntry: TRUSTED_INSPECT,
        ...overrides,
      });

    let result = evaluate();
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.status, 'unchanged');
      assert.equal(result.code, 'SKILL_NONE');
      assert.equal(result.skillName, null);
    }

    writeLocalSkill(home, {
      name: 'existing-custom',
      files: [{ path: 'SKILL.md', content: skillMd('custom', 'existing-custom') }],
    });
    const before = readFileSync(path.join(home, 'skills', 'existing-custom', 'SKILL.md'), 'utf8');
    result = evaluate();
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.code, 'SKILL_NONE');
    assert.equal(readFileSync(path.join(home, 'skills', 'existing-custom', 'SKILL.md'), 'utf8'), before);

    // Missing native inspection still fails closed for SOUL-only plans.
    result = evaluate({ inspectEntry: undefined });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, SKILL_COLLISION);
      assert.equal(result.reason, 'path-uncheckable');
    }

    // Existing skill folders are inspected, so a reparse verdict refuses.
    result = evaluate({
      inspectEntry: (absolutePath, stat) => (
        absolutePath.endsWith(`${path.sep}existing-custom`)
          ? { reparsePoint: true, verified: true }
          : TRUSTED_INSPECT(absolutePath, stat)
      ),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, SKILL_COLLISION);
      assert.equal(result.reason, 'link-or-reparse');
    }

    // Invalid local home path is refused before returning SKILL_NONE.
    result = evaluate({ physicalHome: `${home}\\..\\escape` });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, SKILL_COLLISION);
      assert.equal(result.reason, 'path-uncheckable');
    }
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('ledger reserves case-aliased skill names with SKILL_COLLISION', async () => {
  const home = await createSuiteTempDir('skills-ledger-alias-');
  try {
    const files = [{ path: 'SKILL.md', content: skillMd('v1') }];
    const manifest = makeManifest('1.0.0', files, 'model-profile');
    for (const owner of ['oabc', 'custom-owner']) {
      let result = evaluateSkillProjection({
        manifest,
        ledger: ledgerFor({ name: 'Model-Profile', files }, owner),
        localMachineId: 'machine-1',
        orcaBotId: 'bot-saturday',
        physicalHome: home,
        inspectEntry: TRUSTED_INSPECT,
      });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, SKILL_COLLISION);
        assert.equal(result.reason, 'alias-collision');
      }
    }

    const upperManifest = makeManifest(
      '1.0.0',
      [{ path: 'SKILL.md', content: skillMd('v1', 'Model-Profile') }],
      'Model-Profile',
    );
    const reverse = evaluateSkillProjection({
      manifest: upperManifest,
      ledger: ledgerFor({ name: 'model-profile', files }, 'oabc'),
      localMachineId: 'machine-1',
      orcaBotId: 'bot-saturday',
      physicalHome: home,
      inspectEntry: TRUSTED_INSPECT,
    });
    assert.equal(reverse.ok, false);
    if (!reverse.ok) {
      assert.equal(reverse.code, SKILL_COLLISION);
      assert.equal(reverse.reason, 'alias-collision');
    }
  } finally {
    await cleanupSuiteTempDir(home);
  }
});

test('renderer integration accepts skill manifest entries for source revision', () => {
  const manifest = verifyPackagedSkillManifest(
    makeManifest('1.0.0', [{ path: 'SKILL.md', content: skillMd('v1') }]),
  );
  const rendered = renderRulesSoul(renderInput({ skillManifest: skillManifestEntries(manifest) }));
  assert.match(rendered.sourceRevision, /^[0-9a-f]{64}$/);
  assert.equal(rendered.skillManifestSha256, skillManifestDigest(manifest));
  // Fixture sanity: the rendered draft never touches live bot homes.
  assert.equal(rendered.soul.includes('C:\\Users\\pilot\\.orca\\bots\\saturday'), false);
});

// ---------------------------------------------------------------------------
// Item 339 / 2A private Markdown grammar and final-SOUL checks
// ---------------------------------------------------------------------------

function makePrivate(parts: Partial<Record<'title' | 'preface' | 'role' | 'work' | 'never', string>> = {}): string {
  return [
    '<!-- oabc:title -->',
    parts.title ?? '# Test title',
    '<!-- oabc:preface -->',
    parts.preface ?? '',
    '<!-- oabc:role -->',
    parts.role ?? '## Test role',
    '<!-- oabc:work -->',
    parts.work ?? '',
    '<!-- oabc:never -->',
    parts.never ?? '## Never (a/b)',
  ].join('\n');
}

function lineOfText(text: string, needle: string, occurrence = 0): number {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let seen = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] === needle) {
      if (seen === occurrence) return index + 1;
      seen += 1;
    }
  }
  throw new Error(`line not found: ${needle}`);
}

function eofLineOfText(text: string): number {
  const body = text.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n');
  if (body === '') return 1;
  return body.split('\n').length + (body.endsWith('\n') ? 0 : 1);
}

function assertPrivateDiagnostic(
  draft: string | Uint8Array,
  reason: string,
  line: number,
  inputOverrides: Partial<RenderRulesInput> = {},
): void {
  let thrown: unknown;
  try {
    renderRulesSoul(renderInput({ privateMarkdown: draft, ...inputOverrides }));
  } catch (error) {
    thrown = error;
  }
  assert.equal(thrown instanceof RulesRenderError, true, String(thrown));
  const error = thrown as RulesRenderError;
  assert.equal(error.code, 'RULE_SCHEMA_INVALID');
  assert.equal(error.diagnostic?.reason, reason);
  assert.equal(error.diagnostic?.line, line);
  assert.equal(error.diagnostic?.source, 'private');
  const safe = renderRulesSoulSafe(renderInput({ privateMarkdown: draft, ...inputOverrides }));
  assert.equal(safe.ok, false);
  if (!safe.ok) {
    assert.equal('result' in safe, false);
    assert.equal(safe.code, 'RULE_SCHEMA_INVALID');
    assert.equal(safe.diagnostic?.reason, reason);
    assert.equal(safe.diagnostic?.line, line);
    assert.equal(safe.diagnostic?.source, 'private');
  }
}

test('2A row 1: indented work heading after Group 10 is rejected before composition', () => {
  const draft = makePrivate({ work: '    ## How I work' });
  const line = lineOfText(draft, '    ## How I work');
  assertPrivateDiagnostic(draft, 'HEADING_IN_CONTAINER', line);
});

test('2A row 2: unclosed fence in Never or before another delimiter points at its opener', () => {
  const neverDraft = makePrivate({ never: '## Never (a/b)\n\n```\nplain code' });
  assertPrivateDiagnostic(
    neverDraft,
    'FENCE_UNCLOSED',
    lineOfText(neverDraft, '```'),
  );

  const beforeDelimiter = makePrivate({ work: '```\nplain code' });
  assertPrivateDiagnostic(
    beforeDelimiter,
    'FENCE_UNCLOSED',
    lineOfText(beforeDelimiter, '```'),
  );
});

test('2A row 3: only * * * is accepted as thematic break; indented code is rejected and a fence replaces it', () => {
  const dashBreak = makePrivate({ work: '- - -' });
  assertPrivateDiagnostic(dashBreak, 'THEMATIC_BREAK', lineOfText(dashBreak, '- - -'));

  const starThenCode = makePrivate({ work: '* * *\n\n    code' });
  assertPrivateDiagnostic(starThenCode, 'INDENTATION', lineOfText(starThenCode, '    code'));

  const fixed = makePrivate({ work: '* * *\n\n```\ncode\n```' });
  const rendered = renderRulesSoul(renderInput({ privateMarkdown: fixed }));
  assert.equal(rendered.soul.includes('* * *\n\n```\ncode\n```'), true);
});

test('2A row 4: BOM, mixed newlines, NFD and trailing spaces canonicalize identically for strings and bytes', () => {
  const baseDraft = makePrivate({
    title: '# Caf\u00e9',
    work: '```\nline\n```',
  });
  const messyString = `\uFEFF${makePrivate({
    title: '# Cafe\u0301   ',
    work: '```\nline   \n```   ',
  }).replace(/\n/g, '\r\n').replace(/\r\n/g, (match, offset) => (offset % 3 === 0 ? '\r' : match))}`;
  const base = renderRulesSoul(renderInput({ privateMarkdown: baseDraft }));
  const fromString = renderRulesSoul(renderInput({ privateMarkdown: messyString }));
  const fromBytes = renderRulesSoul(renderInput({ privateMarkdown: Buffer.from(messyString, 'utf8') }));
  const expectedCanonical = `${baseDraft}\n`;
  assert.equal(fromString.sections.raw, expectedCanonical);
  assert.equal(fromBytes.sections.raw, expectedCanonical);
  assert.equal(fromString.soul, base.soul);
  assert.equal(fromBytes.soul, base.soul);
  assert.equal(fromString.renderedSha256, base.renderedSha256);
  assert.equal(fromBytes.renderedSha256, base.renderedSha256);
  assert.equal(fromString.soul.endsWith('\n\n'), false);
  assert.equal(fromString.soul.includes('\r'), false);
  assert.equal(fromString.soul, fromString.soul.normalize('NFC'));
  assert.equal(transportRulesMarkdown(messyString), expectedCanonical);
});

test('2A row 5: transport errors report the exact original line and reason', () => {
  const badUtf8 = Buffer.concat([
    Buffer.from('<!-- oabc:title -->\n# Bad '),
    Buffer.from([0xc3]),
    Buffer.from('\n<!-- oabc:preface -->\n<!-- oabc:role -->\n## Role\n<!-- oabc:work -->\n<!-- oabc:never -->\n## Never (a/b)\n'),
  ]);
  assertPrivateDiagnostic(badUtf8, 'ENCODING', 2);

  assertPrivateDiagnostic(makePrivate({ title: '# Bad\uD800' }), 'ENCODING', 2);
  assertPrivateDiagnostic(`\uFEFF\uFEFF${makePrivate()}`, 'BOM', 1);
  const nulDraft = makePrivate({ work: 'safe\u0000line' });
  assertPrivateDiagnostic(nulDraft, 'CONTROL', lineOfText(nulDraft, 'safe\u0000line'));
  assertPrivateDiagnostic(makePrivate({ work: 'line\u2028sep' }), 'CONTROL', lineOfText(makePrivate({ work: 'line\u2028sep' }), 'line\u2028sep'));
  assertPrivateDiagnostic(makePrivate({ title: '# Bad\tTitle' }), 'TAB', 2);
  assertPrivateDiagnostic(makePrivate({ work: 'bad\tmiddle' }), 'TAB', lineOfText(makePrivate({ work: 'bad\tmiddle' }), 'bad\tmiddle'));
  assertPrivateDiagnostic(makePrivate({ work: 'bad\t' }), 'TAB', lineOfText(makePrivate({ work: 'bad\t' }), 'bad\t'));
  assertPrivateDiagnostic(makePrivate({ work: '```\n\tcode\n```' }), 'TAB', lineOfText(makePrivate({ work: '```\n\tcode\n```' }), '\tcode'));

  const overLimit = makePrivate({ work: 'x'.repeat(1024 * 1024) });
  let overError: unknown;
  try {
    renderRulesSoul(renderInput({ privateMarkdown: overLimit }));
  } catch (error) {
    overError = error;
  }
  assert.equal(overError instanceof RulesRenderError, true);
  assert.equal((overError as RulesRenderError).code, 'RULE_SCHEMA_INVALID');
  assert.equal((overError as RulesRenderError).diagnostic?.reason, 'BYTE_LIMIT');
  assert.equal((overError as RulesRenderError).diagnostic?.line, 1);

  const crlf = `\uFEFF<!-- oabc:title -->\r\n# T\r\n<!-- oabc:preface -->\r\n<!-- oabc:role -->\r\n## Role\r\n<!-- oabc:work -->\r\nok\r\n\r\n    bad\r\n<!-- oabc:never -->\r\n## Never (a/b)`;
  const crlfLine = crlf.split('\r\n').findIndex((line) => line === '    bad') + 1;
  assertPrivateDiagnostic(Buffer.from(crlf, 'utf8'), 'INDENTATION', crlfLine);

  // Canonical size is also capped after normalization.
  const canonicalOver = `<!-- oabc:title -->\n# T`;
  assert.equal(Buffer.byteLength(canonicalOver, 'utf8') < 1024 * 1024, true);
  let invalidType: unknown;
  try {
    renderRulesSoul(renderInput({ privateMarkdown: 42 as unknown as string }));
  } catch (error) {
    invalidType = error;
  }
  assert.equal(invalidType instanceof RulesRenderError, true);
  assert.equal((invalidType as RulesRenderError).diagnostic?.reason, 'INPUT_TYPE');
  assert.equal((invalidType as RulesRenderError).diagnostic?.line, 1);
});

test('2A row 6: delimiter and private ATX heading positions/syntax reject at the first wrong line', () => {
  const malformed = `${makePrivate()}`.replace('<!-- oabc:title -->', '<!-- oabc:titel -->');
  assertPrivateDiagnostic(malformed, 'DELIMITER', 1);

  const duplicate = makePrivate().replace('<!-- oabc:title -->', '<!-- oabc:title -->\n# First\n<!-- oabc:title -->');
  assertPrivateDiagnostic(duplicate, 'DELIMITER', lineOfText(duplicate, '<!-- oabc:title -->', 1));

  const swapped = makePrivate()
    .replace('<!-- oabc:title -->', '__TITLE__')
    .replace('<!-- oabc:preface -->', '<!-- oabc:title -->')
    .replace('__TITLE__', '<!-- oabc:preface -->');
  assertPrivateDiagnostic(swapped, 'DELIMITER', 1);

  const missingNever = makePrivate().replace('<!-- oabc:never -->\n## Never (a/b)', '');
  assertPrivateDiagnostic(missingNever, 'DELIMITER', eofLineOfText(missingNever));

  const blankBeforeTitle = `\n${makePrivate()}`;
  assertPrivateDiagnostic(blankBeforeTitle.replace('\n<!-- oabc:title -->', '\ntext\n<!-- oabc:title -->'), 'DELIMITER', 2);

  const emptyTitle = makePrivate({ title: '' });
  assertPrivateDiagnostic(emptyTitle, 'HEADING_POSITION', lineOfText(emptyTitle, '<!-- oabc:title -->'));

  const titleH2 = makePrivate({ title: '## Not H1' });
  assertPrivateDiagnostic(titleH2, 'HEADING_POSITION', lineOfText(titleH2, '## Not H1'));

  const roleH3 = makePrivate({ role: '### Not H2' });
  assertPrivateDiagnostic(roleH3, 'HEADING_POSITION', lineOfText(roleH3, '### Not H2'));

  for (const reserved of [
    '## Paths (b)',
    '## How I work',
    '## Never (a/b)',
    GROUP8_EXACT_HEADING,
  ]) {
    const draft = makePrivate({ role: reserved });
    assertPrivateDiagnostic(draft, 'HEADING_POSITION', lineOfText(draft, reserved));
  }

  const privateH3 = makePrivate({ work: '### Extra private heading' });
  assertPrivateDiagnostic(privateH3, 'HEADING_POSITION', lineOfText(privateH3, '### Extra private heading'));

  const wrongNever = makePrivate({ never: '## Never maybe' });
  assertPrivateDiagnostic(wrongNever, 'HEADING_POSITION', lineOfText(wrongNever, '## Never maybe'));

  const missingNeverHeading = makePrivate({ never: 'only text' });
  assertPrivateDiagnostic(missingNeverHeading, 'HEADING_POSITION', lineOfText(missingNeverHeading, '<!-- oabc:never -->'));

  for (const badAtx of [
    '#',
    '##  Name',
    '#Name',
    '####### Name',
    '## Name #',
    '## Name ##',
    '## A & B',
    '## A `code`',
    '## A \\ backslash',
    '## A *star*',
    '## A _underscore_',
    '## A [bracket]',
    '## A <angle>',
  ]) {
    const draft = makePrivate({ work: badAtx });
    assertPrivateDiagnostic(draft, 'HEADING_SYNTAX', lineOfText(draft, badAtx));
  }
});

test('2A row 7: container/quote/list rules reject with the first specific code', () => {
  for (const indent of [' # A', '  # A', '   # A', '    # A']) {
    const draft = makePrivate({ work: indent });
    assertPrivateDiagnostic(draft, 'HEADING_IN_CONTAINER', lineOfText(draft, indent));
  }
  for (const container of ['> ## A', '- ## A', '- > ## A']) {
    const draft = makePrivate({ work: container });
    assertPrivateDiagnostic(draft, 'HEADING_IN_CONTAINER', lineOfText(draft, container));
  }
  const quote = makePrivate({ work: '> quoted' });
  assertPrivateDiagnostic(quote, 'QUOTE', lineOfText(quote, '> quoted'));

  for (const listSyntax of ['+ item', '* item', '1. item', '2) item', '-', '+', '*', '1.', '- - texto', '- > quote', '- ---', '- ```\n  code\n  ```']) {
    const draft = makePrivate({ work: listSyntax });
    const workStart = lineOfText(draft, '<!-- oabc:work -->') + 1;
    assertPrivateDiagnostic(draft, 'LIST_SYNTAX', workStart);
  }

  const nested = makePrivate({ work: '- item\n  - nested' });
  assertPrivateDiagnostic(nested, 'INDENTATION', lineOfText(nested, '  - nested'));

  const lazy = makePrivate({ work: '- item\nParagraph without blank' });
  assertPrivateDiagnostic(lazy, 'LIST_CONTINUATION', lineOfText(lazy, 'Paragraph without blank'));

  const spaced = makePrivate({ work: '- item\n\nParagraph after blank\n- next item' });
  const rendered = renderRulesSoul(renderInput({ privateMarkdown: spaced }));
  assert.equal(rendered.soul.includes('- item\n\nParagraph after blank'), true);

  const strong = makePrivate({ work: '- **Strong** item' });
  assert.equal(renderRulesSoul(renderInput({ privateMarkdown: strong })).soul.includes('- **Strong** item'), true);
});

test('2A row 8: fence opener/closer forms and code-body handling', () => {
  const goodFence = '```text\n## How I work\n> quote\n<name> inside code\n    indented\n  spaces\n~~~\n```';
  const rendered = renderRulesSoul(renderInput({ privateMarkdown: makePrivate({ work: goodFence }) }));
  assert.equal(rendered.soul.includes(goodFence), true);
  const fenceHeadings = scanRulesMarkdown(rendered.bytes, 'soul').headings;
  assert.equal(fenceHeadings.filter((heading) => heading.text === 'How I work').length, 1);
  assert.equal(fenceHeadings.some((heading) => heading.text === 'quote'), false);

  const fourIndentedBackticksInBody = '```\n    ```\n```';
  assert.equal(
    renderRulesSoul(renderInput({ privateMarkdown: makePrivate({ work: fourIndentedBackticksInBody }) })).soul
      .includes(fourIndentedBackticksInBody),
    true,
  );

  for (const badClosing of [
    '```\n````\n```',
    '```\n  ```\n```',
    '```\n```text\n```',
  ]) {
    const draft = makePrivate({ work: badClosing });
    assertPrivateDiagnostic(draft, 'FENCE_SYNTAX', lineOfText(draft, badClosing.split('\n')[1]));
  }

  for (const badOpener of [
    '~~~\ncode\n~~~',
    '````\ncode\n````',
    '```a2345678901234567890123456789012345\ncode\n```',
    '```1abc\ncode\n```',
    '```text extra\ncode\n```',
    '```text`tick\ncode\n```',
  ]) {
    const draft = makePrivate({ work: badOpener });
    assertPrivateDiagnostic(draft, 'FENCE_SYNTAX', lineOfText(draft, badOpener.split('\n')[0]));
  }

  const indentedOpener = makePrivate({ work: '  ```\ncode\n```' });
  assertPrivateDiagnostic(indentedOpener, 'INDENTATION', lineOfText(indentedOpener, '  ```'));
});

test('2A row 9: setext, thematic breaks, inline HTML/links and code-span rules', () => {
  const setextEq = makePrivate({ work: 'Title\n===' });
  assertPrivateDiagnostic(setextEq, 'SETEXT_OR_EMPTY_LIST', lineOfText(setextEq, '==='));
  const setextDash = makePrivate({ work: 'Title\n--' });
  assertPrivateDiagnostic(setextDash, 'SETEXT_OR_EMPTY_LIST', lineOfText(setextDash, '--'));
  const singleDash = makePrivate({ work: '-' });
  assertPrivateDiagnostic(singleDash, 'LIST_SYNTAX', lineOfText(singleDash, '-'));

  for (const breakLine of ['---', '___', '* * * *']) {
    const draft = makePrivate({ work: breakLine });
    assertPrivateDiagnostic(draft, 'THEMATIC_BREAK', lineOfText(draft, breakLine));
  }

  for (const linkLine of ['[ref]: https://example.test', '![alt](x)', '[text](https://x)']) {
    const draft = makePrivate({ work: linkLine });
    assertPrivateDiagnostic(draft, 'LINK_SYNTAX', lineOfText(draft, linkLine));
  }

  for (const htmlLine of ['<div>x</div>', '<span>x</span>', '<https://example.test>', '<!-- x -->']) {
    const draft = makePrivate({ work: htmlLine });
    assertPrivateDiagnostic(draft, 'HTML_OR_ANGLE', lineOfText(draft, htmlLine));
  }

  for (const allowedToken of ['<ORCA_JOBS_DIR>', '<ORCA_BACKUP_DIR>', '<WORKSPACE_ROOT>']) {
    const draft = makePrivate({ work: `Line with ${allowedToken} token.` });
    assert.equal(renderRulesSoul(renderInput({ privateMarkdown: draft })).soul.includes(allowedToken), true);
  }

  const crossLine = makePrivate({ work: '`a\nb`' });
  assertPrivateDiagnostic(crossLine, 'INLINE_CODE', lineOfText(crossLine, '`a'));

  const multiMarker = makePrivate({ work: 'Use ``x`` here' });
  assertPrivateDiagnostic(multiMarker, 'INLINE_CODE', lineOfText(multiMarker, 'Use ``x`` here'));

  const emptySpan = makePrivate({ work: 'Use ` ` here' });
  const emptyRendered = renderRulesSoul(renderInput({ privateMarkdown: emptySpan }));
  assert.equal(emptyRendered.soul.includes('Use ` ` here'), true);

  const escaped = makePrivate({ work: '\\`<span>\\`' });
  assertPrivateDiagnostic(escaped, 'HTML_OR_ANGLE', lineOfText(escaped, '\\`<span>\\`'));

  const trailingBackslash = makePrivate({ work: 'Path `C:\\dir\\` here' });
  assert.equal(
    renderRulesSoul(renderInput({ privateMarkdown: trailingBackslash })).soul.includes('Path `C:\\dir\\` here'),
    true,
  );

  const unknownInCode = makePrivate({ work: 'Use `<UNKNOWN_TOKEN>` here' });
  const safe = renderRulesSoulSafe(renderInput({ privateMarkdown: unknownInCode }));
  assert.equal(safe.ok, false);
  if (!safe.ok) {
    assert.equal(safe.code, 'PLACEHOLDER_UNRESOLVED');
    assert.equal(safe.line, lineOfText(unknownInCode, 'Use `<UNKNOWN_TOKEN>` here'));
  }

  const openInFence = makePrivate({ work: '```\nOPEN: inside fence\n```' });
  const openSafe = renderRulesSoulSafe(renderInput({ privateMarkdown: openInFence }));
  assert.equal(openSafe.ok, false);
  if (!openSafe.ok) {
    assert.equal(openSafe.code, 'OPEN_RULE');
    assert.equal(openSafe.line, lineOfText(openInFence, 'OPEN: inside fence'));
  }
});

test('2A row 10/11: composition separators and default/custom heading sequences', () => {
  const defaults = loadPackagedDefaults();
  for (const templateId of ['main-coordinator', 'systems', 'development', 'design', 'security', 'research', 'resources'] as const) {
    const rendered = renderRulesSoul(renderInput({
      store: defaults,
      templateId,
      privateMarkdown: makePrivate({ work: '- Default work list item' }),
    }));
    const headings = scanRulesMarkdown(rendered.bytes, 'soul').headings;
    assert.equal(headings.length, 16);
    assert.deepEqual(headings.map((heading) => [heading.level, heading.text]), [
      [1, 'Test title'],
      [2, 'Paths (b)'],
      [2, 'Test role'],
      [2, 'How I work'],
      [3, 'Quota checks'],
      [3, 'Launcher'],
      [3, 'Swarm'],
      [3, 'Inter-bot messages'],
      [3, 'Model choice in reports'],
      [3, 'Reports where asked'],
      [3, 'Rule changes'],
      [3, 'Worktree location'],
      [3, 'Quota gates'],
      [2, 'Never (a/b)'],
      [2, 'Cleanup after every job'],
      [3, 'Safe deletion'],
    ]);
    assert.equal(rendered.soul.endsWith(defaults.groups['8']), true);
    assert.equal(sha256HexBytes(Buffer.from(rendered.soul.slice(-defaults.groups['8'].length), 'utf8')), LOCKED_GROUP_CANONICAL_SHA256);
    assert.equal(rendered.soul.includes('\n\n* * *\n\n- Default work list item'), true);
  }

  const customStore = structuredClone(defaults);
  const templateText = '# Custom heading\n\n## Custom section\n\n### Custom child\n\n- Custom bullet.\n';
  const templateSha = sha256HexBytes(Buffer.from(templateText, 'utf8'));
  customStore.catalog.templates.push({
    id: 'custom-template',
    role: 'department',
    groups: ['1'],
    sha256: templateSha,
  });
  customStore.templates['custom-template'] = templateText;
  const group1Text = `${customStore.groups['1']}\n#### Nested quota detail\n\n- Detail bullet.\n`;
  customStore.groups['1'] = group1Text;
  customStore.catalog.groups = customStore.catalog.groups.map((group) =>
    group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(group1Text, 'utf8')) } : group);
  const custom = renderRulesSoul(renderInput({
    store: customStore,
    templateId: 'custom-template',
    privateMarkdown: makePrivate({ work: '- Custom work list item' }),
  }));
  const customHeadings = scanRulesMarkdown(custom.bytes, 'soul').headings;
  assert.deepEqual(customHeadings.map((h) => [h.level, h.text]), [
    [1, 'Test title'],
    [2, 'Custom section'],
    [3, 'Custom child'],
    [2, 'Paths (b)'],
    [2, 'Test role'],
    [2, 'How I work'],
    [3, 'Quota checks'],
    [4, 'Nested quota detail'],
    [2, 'Never (a/b)'],
    [2, 'Cleanup after every job'],
    [3, 'Safe deletion'],
  ]);
  assert.equal(custom.soul.endsWith(defaults.groups['8']), true);
  assert.equal(custom.soul.includes('**Quota checks**'), false);
  assert.equal(custom.soul.includes('- Custom work list item'), true);
  // Group 1 ends with a list and work starts with a list -> inserted break.
  const group1Index = custom.soul.indexOf('### Quota checks');
  const workIndex = custom.soul.indexOf('- Custom work list item');
  const between = custom.soul.slice(group1Index, workIndex);
  assert.equal(between.includes('\n\n* * *\n\n'), true);

  // Work after Group 10, after another shared group, and with no shared group.
  for (const groups of [['10'], ['1'], []]) {
    const subsetStore = structuredClone(defaults);
    const subsetTemplate = subsetStore.catalog.templates.find((entry) => entry.id === 'systems')!;
    subsetTemplate.groups = [...groups];
    const listWork = renderRulesSoul(renderInput({
      store: subsetStore,
      privateMarkdown: makePrivate({ work: '- Work list item' }),
    }));
    if (groups.includes('10') || groups.includes('1')) {
      assert.equal(listWork.soul.includes('\n\n* * *\n\n- Work list item'), true);
    } else {
      // How I work is a heading, so a list work piece begins after a normal blank separator.
      assert.equal(listWork.soul.includes(`${HOW_I_WORK_HEADING}\n\n- Work list item`), true);
    }
  }
});

test('2A row 12: final validator rejects missing/extra/swapped/wrong-level/offset headings and locked Group 8 failures', () => {
  const group8 = `${GROUP8_EXACT_HEADING}\n`;
  const validSoul = '# Title\n\n## Paths (b)\n\n## Role\n\n## How I work\n\n## Never (a/b)\n\n' + group8;
  const expected = [
    { level: 1, text: 'Title', line: 1 },
    { level: 2, text: 'Paths (b)', line: 3 },
    { level: 2, text: 'Role', line: 5 },
    { level: 2, text: 'How I work', line: 7 },
    { level: 2, text: 'Never (a/b)', line: 9 },
    { level: 2, text: 'Cleanup after every job', line: 11, source: 'group:8' as const },
  ];
  const expectation = { expectedHeadings: expected, roleHeading: { level: 2, text: 'Role' }, group8Canonical: group8 };
  assert.equal(validateRenderedRulesSoul(validSoul, expectation).headings.length, 6);

  const assertFinal = (soul: string, reason: string, line: number, code = 'RULE_SCHEMA_INVALID') => {
    assert.throws(
      () => validateRenderedRulesSoul(soul, expectation),
      (error: unknown) => error instanceof RulesRenderError
        && error.code === code
        && error.diagnostic?.reason === reason
        && error.diagnostic?.line === line
        && error.diagnostic?.source === 'soul',
    );
  };

  assertFinal(validSoul.replace('## Role\n\n', ''), 'FINAL_HEADINGS', 5);
  assertFinal(validSoul.replace('## Role', '## Role\n\n## Extra'), 'FINAL_HEADINGS', 7);
  assertFinal(validSoul.replace('## Paths (b)\n\n## Role', '## Role\n\n## Paths (b)'), 'FINAL_HEADINGS', 3);
  assertFinal(validSoul.replace('## Role', '### Role'), 'FINAL_HEADINGS', 5);
  assertFinal(validSoul.replace('## Role', '\n## Role'), 'FINAL_HEADINGS', 6);
  assertFinal(validSoul.replace(`\n\n${group8}`, '\n'), 'FINAL_GROUP8', 10, 'RULE_LOCKED_GROUP');
  assertFinal(validSoul.replace(group8, `${group8}\n${group8}`), 'FINAL_GROUP8', 13, 'RULE_LOCKED_GROUP');
  assertFinal(validSoul.replace(group8, `${GROUP8_EXACT_HEADING}\n- changed tail\n`), 'FINAL_GROUP8', 12, 'RULE_LOCKED_GROUP');
  assertFinal(validSoul.replace('## Role', '```\n## Role'), 'FENCE_UNCLOSED', 5, 'RULE_SCHEMA_INVALID');

  // Role duplicate from a template is rejected by final protected uniqueness.
  const defaults = loadPackagedDefaults();
  const store = structuredClone(defaults);
  const template = store.catalog.templates.find((entry) => entry.id === 'systems')!;
  const duplicateRoleTemplate = '# Systems\n\n## Test role\n';
  template.sha256 = sha256HexBytes(Buffer.from(duplicateRoleTemplate, 'utf8'));
  store.templates.systems = duplicateRoleTemplate;
  const safe = renderRulesSoulSafe(renderInput({ store, privateMarkdown: makePrivate() }));
  assert.equal(safe.ok, false);
  if (!safe.ok) {
    assert.equal(safe.code, 'RULE_SCHEMA_INVALID');
    assert.equal(safe.diagnostic?.reason, 'FINAL_HEADINGS');
    assert.equal(safe.diagnostic?.source, 'soul');
  }

  // A template or group heading repeating the selected role at ANY other level is refused.
  for (const duplicateHeading of ['### Test role', '#### Test role', '###### Test role']) {
    const levelStore = structuredClone(defaults);
    const levelTemplate = levelStore.catalog.templates.find((entry) => entry.id === 'systems')!;
    const levelText = `# Systems\n\n${duplicateHeading}\n`;
    levelTemplate.sha256 = sha256HexBytes(Buffer.from(levelText, 'utf8'));
    levelStore.templates.systems = levelText;
    const levelSafe = renderRulesSoulSafe(renderInput({ store: levelStore, privateMarkdown: makePrivate() }));
    assert.equal(levelSafe.ok, false, duplicateHeading);
    if (!levelSafe.ok) {
      assert.equal(levelSafe.code, 'RULE_SCHEMA_INVALID');
      assert.equal(levelSafe.diagnostic?.reason, 'FINAL_HEADINGS');
      assert.equal(levelSafe.diagnostic?.source, 'soul');
      assert.equal(levelSafe.diagnostic?.line, 3);
    }
  }

  const groupStore = structuredClone(defaults);
  const groupText = `${groupStore.groups['1']}\n#### Test role\n`;
  groupStore.groups['1'] = groupText;
  groupStore.catalog.groups = groupStore.catalog.groups.map((group) =>
    group.id === '1' ? { ...group, sha256: sha256HexBytes(Buffer.from(groupText, 'utf8')) } : group);
  const groupSafe = renderRulesSoulSafe(renderInput({ store: groupStore, privateMarkdown: makePrivate() }));
  assert.equal(groupSafe.ok, false);
  if (!groupSafe.ok) {
    assert.equal(groupSafe.code, 'RULE_SCHEMA_INVALID');
    assert.equal(groupSafe.diagnostic?.reason, 'FINAL_HEADINGS');
    assert.equal(groupSafe.diagnostic?.source, 'soul');
  }
});

const CORPUS_KINDS = ['paragraph', 'list', 'heading', 'closed fence', 'break', 'empty'] as const;
const CORPUS_NEWLINES = ['LF', 'CRLF', 'CR'] as const;
const CORPUS_INFOS = ['', 'text'] as const;
const SHARED_GROUP_IDS = ['1', '2', '3', '4', '5', '6', '7', '9', '10'] as const;

const GROUP_CORPUS_ORACLE: Readonly<Record<string, {
  lines: number;
  headings: Array<{ level: number; text: string; line: number }>;
  firstBlock: 'heading' | 'list';
  lastBlock: 'heading' | 'list';
}>> = {
  '1': { lines: 4, headings: [{ level: 3, text: 'Quota checks', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '2': { lines: 8, headings: [{ level: 3, text: 'Launcher', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '3': { lines: 10, headings: [{ level: 3, text: 'Swarm', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '4': { lines: 6, headings: [{ level: 3, text: 'Inter-bot messages', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '5': { lines: 3, headings: [{ level: 3, text: 'Model choice in reports', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '6': { lines: 5, headings: [{ level: 3, text: 'Reports where asked', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '7': { lines: 5, headings: [{ level: 3, text: 'Rule changes', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '8': {
    lines: 17,
    headings: [
      { level: 2, text: 'Cleanup after every job', line: 1 },
      { level: 3, text: 'Safe deletion', line: 13 },
    ],
    firstBlock: 'heading',
    lastBlock: 'list',
  },
  '9': { lines: 3, headings: [{ level: 3, text: 'Worktree location', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
  '10': { lines: 6, headings: [{ level: 3, text: 'Quota gates', line: 1 }], firstBlock: 'heading', lastBlock: 'list' },
};

interface CorpusPieceOracle {
  text: string;
  lines: number;
  headings: Array<{ level: number; text: string; line: number }>;
  firstBlock: 'heading' | 'paragraph' | 'list' | 'fence' | 'break' | null;
  lastBlock: 'heading' | 'paragraph' | 'list' | 'fence' | 'break' | null;
}

function directCorpusPiece(side: 'Left' | 'Right', kind: typeof CORPUS_KINDS[number], info: typeof CORPUS_INFOS[number]): CorpusPieceOracle {
  switch (kind) {
    case 'paragraph':
      return { text: `${side} paragraph line.`, lines: 1, headings: [], firstBlock: 'paragraph', lastBlock: 'paragraph' };
    case 'list':
      return { text: `- ${side} list item.`, lines: 1, headings: [], firstBlock: 'list', lastBlock: 'list' };
    case 'heading':
      return {
        text: `### ${side} heading`,
        lines: 1,
        headings: [{ level: 3, text: `${side} heading`, line: 1 }],
        firstBlock: 'heading',
        lastBlock: 'heading',
      };
    case 'closed fence':
      return {
        text: `\`\`\`${info}\n## How I work\n> quote\n\`\`\``,
        lines: 4,
        headings: [],
        firstBlock: 'fence',
        lastBlock: 'fence',
      };
    case 'break':
      return { text: '* * *', lines: 1, headings: [], firstBlock: 'break', lastBlock: 'break' };
    case 'empty':
      return { text: '', lines: 0, headings: [], firstBlock: null, lastBlock: null };
  }
}

function composeCorpusPieces(pieces: readonly CorpusPieceOracle[]): {
  canonical: string;
  headings: Array<{ level: number; text: string; line: number }>;
  firstBlock: CorpusPieceOracle['firstBlock'];
  lastBlock: CorpusPieceOracle['lastBlock'];
} {
  let assembled = '';
  let lineCount = 0;
  let previous: CorpusPieceOracle | null = null;
  let firstBlock: CorpusPieceOracle['firstBlock'] = null;
  let lastBlock: CorpusPieceOracle['lastBlock'] = null;
  const headings: Array<{ level: number; text: string; line: number }> = [];
  for (const piece of pieces) {
    if (piece.lines === 0) continue;
    let startLine: number;
    if (previous === null) {
      startLine = 1;
      assembled = piece.text;
      lineCount = piece.lines;
      firstBlock = piece.firstBlock;
    } else {
      const useBreak = previous.lastBlock === 'list' && piece.firstBlock === 'list';
      const separator = useBreak ? '\n\n* * *\n\n' : '\n\n';
      startLine = lineCount + (useBreak ? 4 : 2);
      assembled += separator + piece.text;
      lineCount = startLine + piece.lines - 1;
    }
    lastBlock = piece.lastBlock;
    for (const heading of piece.headings) {
      headings.push({ level: heading.level, text: heading.text, line: startLine + heading.line - 1 });
    }
    previous = piece;
  }
  return {
    canonical: `${assembled}\n`,
    headings,
    firstBlock,
    lastBlock,
  };
}

function encodeCorpusNewlines(canonicalLf: string, newline: typeof CORPUS_NEWLINES[number]): string {
  if (newline === 'LF') return canonicalLf;
  const eol = newline === 'CRLF' ? '\r\n' : '\r';
  return canonicalLf.replace(/\n/g, eol);
}

function productionPieceForOracle(piece: CorpusPieceOracle): RulesAssemblyPiece {
  if (piece.text === '') {
    return {
      source: 'soul',
      text: '',
      headings: [],
      firstBlock: null,
      lastBlock: null,
    };
  }
  const scan = scanRulesMarkdown(piece.text, 'soul');
  return {
    source: 'soul',
    text: piece.text,
    headings: scan.headings.map((heading) => ({ ...heading })),
    firstBlock: scan.firstBlock,
    lastBlock: scan.lastBlock,
  };
}

test('2A row 10/13: 216 direct boundary compositions and 512 end-to-end default subsets match the offline oracle', () => {
  // One vs multiple blank lines keep a same-list continuation as one list block.
  for (const blankCount of [1, 2, 3]) {
    const list = scanRulesMarkdown(`- first\n${'\n'.repeat(blankCount)}- second\n`, 'soul');
    assert.equal(list.firstBlock, 'list');
    assert.equal(list.lastBlock, 'list');
  }
  const listPiece = directCorpusPiece('Left', 'list', '');
  const rightListPiece = directCorpusPiece('Right', 'list', '');
  const emptyPiece = directCorpusPiece('Left', 'empty', '');
  const listEmptyList = `${assembleRulesMarkdownPieces(
    [listPiece, emptyPiece, rightListPiece].map(productionPieceForOracle),
  ).assembled}\n`;
  assert.equal(listEmptyList.split('* * *').length - 1, 1);
  const listEmptyListScan = scanRulesMarkdown(listEmptyList, 'soul');
  assert.equal(listEmptyListScan.firstBlock, 'list');
  assert.equal(listEmptyListScan.lastBlock, 'list');

  let directCount = 0;
  for (const leftKind of CORPUS_KINDS) {
    for (const rightKind of CORPUS_KINDS) {
      for (const newline of CORPUS_NEWLINES) {
        for (const info of CORPUS_INFOS) {
          const left = directCorpusPiece('Left', leftKind, info);
          const right = directCorpusPiece('Right', rightKind, info);
          const oracle = composeCorpusPieces([left, right]);
          const production = assembleRulesMarkdownPieces([
            productionPieceForOracle(left),
            productionPieceForOracle(right),
          ]);
          const productionCanonical = `${production.assembled}\n`;
          assert.equal(productionCanonical, oracle.canonical);
          assert.deepEqual(
            production.expectedHeadings.map(({ level, text, line }) => ({ level, text, line })),
            oracle.headings,
          );
          const encoded = encodeCorpusNewlines(productionCanonical, newline);
          const scan = scanRulesMarkdown(encoded, 'soul');
          assert.equal(scan.canonical, oracle.canonical);
          assert.deepEqual(
            scan.headings.map((heading) => ({ level: heading.level, text: heading.text, line: heading.line })),
            oracle.headings,
          );
          assert.equal(scan.firstBlock, oracle.firstBlock);
          assert.equal(scan.lastBlock, oracle.lastBlock);
          if (leftKind === 'list' && rightKind === 'list') {
            assert.equal(scan.canonical.includes('\n\n* * *\n\n'), true);
          }
          directCount += 1;
        }
      }
    }
  }
  assert.equal(directCount, 216);

  const defaults = loadPackagedDefaults();
  const workKinds = ['paragraph', 'list', 'closed fence', 'break', 'empty'] as const;
  let endToEndCount = 0;
  for (let mask = 0; mask < 512; mask += 1) {
    const selectedIds = SHARED_GROUP_IDS.filter((_, bit) => (mask & (1 << bit)) !== 0);
    const templateStore = {
      ...defaults,
      catalog: {
        ...defaults.catalog,
        templates: defaults.catalog.templates.map((entry) =>
          entry.id === 'systems' ? { ...entry, groups: [...selectedIds] } : entry),
      },
    };
    const workKind = workKinds[mask % 5];
    const workText = (() => {
      switch (workKind) {
        case 'paragraph': return 'Work paragraph line.';
        case 'list': return '- Work list item.';
        case 'closed fence': return `\`\`\`${(mask & 1) === 0 ? '' : 'text'}\n## How I work\n> quote\n\`\`\``;
        case 'break': return '* * *';
        case 'empty': return '';
      }
    })();
    const privateDraft = [
      '<!-- oabc:title -->', '# Corpus title',
      '<!-- oabc:preface -->', '',
      '<!-- oabc:role -->', '## Corpus role',
      '<!-- oabc:work -->', workText,
      '<!-- oabc:never -->', '## Never (a/b)',
    ].join('\n');
    const rendered = renderRulesSoul(renderInput({
      store: templateStore,
      templateId: 'systems',
      privateMarkdown: privateDraft,
    }));

    const workPiece: CorpusPieceOracle = (() => {
      switch (workKind) {
        case 'paragraph':
          return { text: workText, lines: 1, headings: [], firstBlock: 'paragraph', lastBlock: 'paragraph' };
        case 'list':
          return { text: workText, lines: 1, headings: [], firstBlock: 'list', lastBlock: 'list' };
        case 'closed fence':
          return { text: workText, lines: 4, headings: [], firstBlock: 'fence', lastBlock: 'fence' };
        case 'break':
          return { text: workText, lines: 1, headings: [], firstBlock: 'break', lastBlock: 'break' };
        case 'empty':
          return { text: '', lines: 0, headings: [], firstBlock: null, lastBlock: null };
      }
    })();
    const templateBodyPiece: CorpusPieceOracle = {
      text: '- placeholder body\n- placeholder body 2',
      lines: 6,
      headings: [],
      firstBlock: 'list',
      lastBlock: 'list',
    };
    const pathsPiece: CorpusPieceOracle = {
      text: 'placeholder paths',
      lines: 7,
      headings: [{ level: 2, text: 'Paths (b)', line: 1 }],
      firstBlock: 'heading',
      lastBlock: 'paragraph',
    };
    const oraclePieces: CorpusPieceOracle[] = [
      { text: '# Corpus title', lines: 1, headings: [{ level: 1, text: 'Corpus title', line: 1 }], firstBlock: 'heading', lastBlock: 'heading' },
      { text: '', lines: 0, headings: [], firstBlock: null, lastBlock: null },
      templateBodyPiece,
      pathsPiece,
      { text: '## Corpus role', lines: 1, headings: [{ level: 2, text: 'Corpus role', line: 1 }], firstBlock: 'heading', lastBlock: 'heading' },
      { text: '## How I work', lines: 1, headings: [{ level: 2, text: 'How I work', line: 1 }], firstBlock: 'heading', lastBlock: 'heading' },
      ...selectedIds.map((id) => {
        const group = GROUP_CORPUS_ORACLE[id];
        return {
          text: `group ${id}`,
          lines: group.lines,
          headings: group.headings,
          firstBlock: group.firstBlock,
          lastBlock: group.lastBlock,
        } satisfies CorpusPieceOracle;
      }),
      workPiece,
      { text: '## Never (a/b)', lines: 1, headings: [{ level: 2, text: 'Never (a/b)', line: 1 }], firstBlock: 'heading', lastBlock: 'heading' },
      {
        text: 'group 8',
        lines: GROUP_CORPUS_ORACLE['8'].lines,
        headings: GROUP_CORPUS_ORACLE['8'].headings,
        firstBlock: GROUP_CORPUS_ORACLE['8'].firstBlock,
        lastBlock: GROUP_CORPUS_ORACLE['8'].lastBlock,
      },
    ];
    const oracle = composeCorpusPieces(oraclePieces);
    const actual = scanRulesMarkdown(rendered.bytes, 'soul');
    assert.deepEqual(
      actual.headings.map((heading) => ({ level: heading.level, text: heading.text, line: heading.line })),
      oracle.headings,
      `mask ${mask}`,
    );
    assert.equal(rendered.soul.endsWith(defaults.groups['8']), true);
    if (selectedIds.length > 0 && workKind === 'list') {
      assert.equal(rendered.soul.includes('\n\n* * *\n\n- Work list item.'), true, `mask ${mask}`);
    }
    endToEndCount += 1;
  }
  assert.equal(endToEndCount, 512);
});

/** Visible-space notation of the R8 tables in docs/design/oabc-2a-private-markdown-grammar.md. */
const r8 = (text: string): string => text.replace(/␠/g, ' ');

type R8Template = string | { custom: string } | null;

function r8Store(template: R8Template, group1Tail: string | null): { store: LoadedRulesStore; templateId: string } {
  const store = structuredClone(loadPackagedDefaults());
  const digest = (text: string): string => sha256HexBytes(Buffer.from(text, 'utf8'));
  const department = store.catalog.templates.find((entry) => entry.id === 'systems')!;
  let templateId = 'systems';
  if (typeof template === 'string') {
    store.templates.systems = r8(template);
    department.sha256 = digest(store.templates.systems);
  } else if (template !== null) {
    templateId = 'custom';
    store.templates.custom = r8(template.custom);
    store.catalog.templates = [
      ...store.catalog.templates,
      { ...department, id: 'custom', sha256: digest(store.templates.custom) },
    ];
  }
  if (group1Tail !== null) {
    store.groups['1'] = `${store.groups['1']}\n${r8(group1Tail)}\n`;
    store.catalog.groups = store.catalog.groups.map((group) =>
      group.id === '1' ? { ...group, sha256: digest(store.groups['1']) } : group);
  }
  return { store, templateId };
}

function r8Render(overrides: Partial<RenderRulesInput>): string {
  const result = renderRulesSoulSafe(renderInput(overrides));
  if (result.ok) return 'ok';
  assert.equal('result' in result, false);
  if (result.diagnostic) {
    const { reason, line, source } = result.diagnostic;
    return `${result.code} ${reason} ${line} ${source}`;
  }
  return `${result.code} line ${result.line} ${result.detail}`;
}

// [id, title, role, template (null = default), text appended to group 1, expected]
const R8_ROLE_ROWS: ReadonlyArray<readonly [string, string, string, R8Template, string | null, string]> = [
  ['S01', '#␠Thursday', '##␠Thursday', null, null, 'ok'],
  ['S02', '#␠Thursday\n\nThursday', '##␠Thursday', null, null, 'ok'],
  ['S03', '#␠thursday', '##␠Thursday', null, null, 'ok'],
  ['S04', '#␠Test␠title', '##␠Thursday', '#␠Systems\n\n##␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S05', '#␠Test␠title', '##␠Thursday', '#␠Systems\n\n###␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S06', '#␠Test␠title', '##␠Thursday', '#␠Systems\n\n######␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S07', '#␠Thursday', '##␠Thursday', '#␠Systems\n\n###␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S08', '#␠Thursday', '##␠Thursday', '#␠Systems\n\n##␠Thursday\n', null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['S09', '#␠Test␠title', '##␠Thursday', null, '####␠Thursday', 'RULE_SCHEMA_INVALID FINAL_HEADINGS 27 soul'],
  ['S10', '#␠Thursday', '##␠Thursday', null, '####␠Thursday', 'RULE_SCHEMA_INVALID FINAL_HEADINGS 27 soul'],
  ['S11', '#␠Test␠title', '##␠Quota␠checks', null, null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 22 soul'],
  ['S12', '#␠Quota␠checks', '##␠Test␠role', null, null, 'ok'],
  ['S13', '#␠Test␠title', '##␠Safe␠deletion', null, null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 95 soul'],
  ['S14', '#␠Safe␠deletion', '##␠Safe␠deletion', null, null, 'RULE_SCHEMA_INVALID FINAL_HEADINGS 95 soul'],
  ['S15', '#␠Test␠title', '##␠Test␠role', '#␠Systems\n\n##␠Test␠title\n', null, 'ok'],
  ['S16', '#␠Test␠title', '##␠Test␠role', null, '####␠Test␠title', 'ok'],
  ['S17', '#␠Test␠title', '##␠Thursday', '#␠Systems\n\n###␠thursday\n', null, 'ok'],
  ['S18', '#␠Test␠title', '##␠Systems', null, null, 'ok'],
  ['S19', '#␠Test␠title', '##␠Thursday', { custom: '#␠Thursday\n\nBody.\n' }, null, 'ok'],
  ['S20', '#␠Test␠title', '##␠Test␠role', { custom: '#␠How␠I␠work\n\nBody.\n' }, null, 'ok'],
  ['S21', '#␠Paths␠(b)', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S22', '#␠How␠I␠work', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S23', '#␠Never␠(a/b)', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S24', '#␠Cleanup␠after␠every␠job', '##␠Test␠role', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 2 private'],
  ['S25', '#␠Paths', '##␠Test␠role', null, null, 'ok'],
  ['S26', '#␠Never', '##␠Test␠role', null, null, 'ok'],
  ['S27', '#␠Test␠title', '##␠Paths␠(b)', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S28', '#␠Test␠title', '##␠How␠I␠work', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S29', '#␠Test␠title', '##␠Never␠(a/b)', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S30', '#␠Test␠title', '##␠Cleanup␠after␠every␠job', null, null, 'RULE_SCHEMA_INVALID HEADING_POSITION 6 private'],
  ['S31', '#␠Test␠title', '##␠Paths', null, null, 'ok'],
  ['S32', '#␠Test␠title', '##␠Test␠role', '#␠Systems\n\n##␠Paths␠(b)\n', null, 'RULE_SCHEMA_INVALID HEADING_POSITION 3 template'],
  ['S33', '#␠Test␠title', '##␠Test␠role', '#␠Systems\n\n###␠How␠I␠work\n', null, 'RULE_SCHEMA_INVALID HEADING_POSITION 3 template'],
  ['S34', '#␠Test␠title', '##␠Test␠role', null, '####␠Never␠(a/b)', 'RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1'],
  ['S35', '#␠Test␠title', '##␠Test␠role', null, '####␠Cleanup␠after␠every␠job', 'RULE_SCHEMA_INVALID HEADING_POSITION 6 group:1'],
];
for (const [id, title, role, template, group1Tail, expected] of R8_ROLE_ROWS) {
  test(`2A R8 ${id}: title, role, template and group heading text`, () => {
    const { store, templateId } = r8Store(template, group1Tail);
    const privateMarkdown = makePrivate({ title: r8(title), role: r8(role) });
    assert.equal(r8Render({ store, templateId, privateMarkdown }), expected);
  });
}

type R8Heading = readonly [level: number, text: string, source?: RulesRenderSource];
const R8_G8 = GROUP8_EXACT_HEADING.slice(3);
const R8_FINAL_ROWS: ReadonlyArray<readonly [string, readonly R8Heading[], string]> = [
  ['F01', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F02', [
    [1, 'Role', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F03', [
    [1, 'Paths (b)', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F04', [
    [1, 'Title', 'private'],
    [3, 'Role', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['F05', [
    [1, 'Title', 'private'],
    [2, 'Role', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 3 soul'],
  ['F06', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [4, 'Role', 'group:1'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul'],
  ['F07', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
    [3, 'Role', 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 13 soul'],
  ['F08', [
    [1, 'Title', 'private'],
    [3, 'Role'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F09', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'Role'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 7 soul'],
  ['F10', [
    [1, 'Title', 'private'],
    [2, 'How I work', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 9 soul'],
  ['F11', [
    [1, 'Title', 'private'],
    [3, 'How I work', 'template'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Role', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'ok'],
  ['F12', [
    [1, 'Title', 'private'],
    [2, 'Paths (b)', 'soul'],
    [2, 'Other', 'private'],
    [2, 'How I work', 'soul'],
    [2, 'Never (a/b)', 'private'],
    [2, R8_G8, 'group:8'],
  ], 'RULE_SCHEMA_INVALID FINAL_HEADINGS 12 soul'],
];
for (const [id, headings, expected] of R8_FINAL_ROWS) {
  test(`2A R8 ${id}: final validator counts protected headings by level, text and source`, () => {
    const lines = headings.map(([level, text]) => `${'#'.repeat(level)} ${text}`);
    const group8Index = headings.findIndex((heading) => heading[2] === 'group:8');
    let actual = 'ok';
    try {
      validateRenderedRulesSoul(`${lines.join('\n\n')}\n`, {
        expectedHeadings: headings.map(([level, text, source], index) => ({
          level, text, line: index * 2 + 1, ...(source === undefined ? {} : { source }),
        })),
        roleHeading: { level: 2, text: 'Role' },
        group8Canonical: `${lines.slice(group8Index).join('\n\n')}\n`,
      });
    } catch (error) {
      if (!(error instanceof RulesRenderError) || !error.diagnostic) throw error;
      const { reason, line, source } = error.diagnostic;
      actual = `${error.code} ${reason} ${line} ${source}`;
    }
    assert.equal(actual, expected);
  });
}

test('2A R8 E51: renderer EOF of a SOUL that is one blank line is line 2', () => {
  assert.throws(
    () => validateRenderedRulesSoul('\n', {
      expectedHeadings: [],
      roleHeading: { level: 2, text: 'Role' },
      group8Canonical: `${GROUP8_EXACT_HEADING}\n`,
    }),
    (error: unknown) => error instanceof RulesRenderError
      && error.code === 'RULE_LOCKED_GROUP'
      && error.diagnostic?.reason === 'FINAL_GROUP8'
      && error.diagnostic.line === 2,
  );
});

interface R8ReadingSetup { work?: string; template?: string; group1Tail?: string; group1File?: string }
const R8_RENDER_READINGS: ReadonlyArray<readonly [string, R8ReadingSetup, string]> = [
  ['A31', { work: 'OPEN:␠p', template: '#␠Systems\n\nOPEN:␠t\n' }, 'OPEN_RULE line 8 private Markdown'],
  ['A32', { work: '`<X>`', group1Tail: 'OPEN:␠t' }, 'OPEN_RULE line 6 group 1'],
  ['A33', { work: '```\n-␠open␠:␠x\n```' }, 'OPEN_RULE line 9 private Markdown'],
  ['A34', { work: '`<X>`' }, 'PLACEHOLDER_UNRESOLVED line 8 <X>'],
  ['A35', { work: '[x]', template: '#␠Systems\n\n[x]\n' }, 'RULE_SCHEMA_INVALID LINK_SYNTAX 3 template'],
  ['A36', { group1File: '###␠Wrong\n\n<p>\n' }, 'RULE_SCHEMA_INVALID HTML_OR_ANGLE 3 group:1'],
  ['A37', { group1File: '###␠Wrong\n' }, 'RULE_SCHEMA_INVALID HEADING_POSITION 1 group:1'],
];
for (const [id, setup, expected] of R8_RENDER_READINGS) {
  test(`2A R8 ${id}: fixed render reading`, () => {
    const { store, templateId } = r8Store(setup.template ?? null, setup.group1Tail ?? null);
    if (setup.group1File !== undefined) store.groups['1'] = r8(setup.group1File);
    const privateMarkdown = makePrivate({ work: r8(setup.work ?? '') });
    assert.equal(r8Render({ store, templateId, privateMarkdown }), expected);
  });
}

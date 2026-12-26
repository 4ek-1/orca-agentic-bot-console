import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSuiteTempDir } from './test-temp-dirs';
import {
  HOME_UNVERIFIED,
  LOCAL_BOT_ID_PATTERN,
  TARGET_VERIFIED,
  confirmLocalBotTarget,
  listBindableBotHomeFolders,
  matchRestoreBotTarget,
  resolveLocalBotTarget,
  resolveLocalBotTargets,
  validateApprovedLocalBotsRoot,
  type LocalBotHomeBinding,
  type LocalBotListEntry,
  type LocalBotTarget,
} from './oabc-rules-target';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.promises.rm(dir, { recursive: true, force: true })));
});

interface Fixture {
  readonly dir: string;
  readonly botsRoot: string;
  readonly home: (name: string) => string;
}

async function createBotsRoot(prefix = 'orca-local-bots-', homes: readonly string[] = []): Promise<Fixture> {
  const dir = await createSuiteTempDir(prefix);
  dirs.push(dir);
  const botsRoot = path.join(dir, '.orca', 'bots');
  fs.mkdirSync(botsRoot, { recursive: true });
  for (const name of homes) {
    const home = path.join(botsRoot, name);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'SOUL.md'), 'synthetic soul\n', 'utf8');
  }
  return {
    dir,
    botsRoot,
    home: (name: string) => path.join(botsRoot, name),
  };
}

function createDirLink(target: string, linkPath: string): void {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function bot(id: string, name: string): LocalBotListEntry {
  return { id, name };
}

function expectTargetFailure(result: { ok: boolean; code?: string; reason?: string }, reason: string, forbiddenDir?: string): void {
  assert.equal(result.ok, false, `expected failure ${reason}`);
  if (result.ok) return;
  assert.equal(result.code, HOME_UNVERIFIED);
  assert.equal(result.reason, reason);
  if (forbiddenDir) assert.equal(JSON.stringify(result).includes(forbiddenDir), false, 'failure must not leak paths');
}

function expectResolved(result: { ok: boolean; code?: string; target?: LocalBotTarget }, forbiddenDir?: string): LocalBotTarget {
  assert.equal(result.ok, true, `expected resolved target, got ${JSON.stringify(result)}`);
  if (!result.ok || !result.target) throw new Error('target missing');
  assert.equal(result.code, TARGET_VERIFIED);
  if (forbiddenDir) assert.equal(JSON.stringify(result).includes(forbiddenDir), true);
  return result.target;
}

// ---------------------------------------------------------------------------
// Approved root and two-bot resolution
// ---------------------------------------------------------------------------

test('approved local bots root follows the canonical .orca/bots convention', async () => {
  const fixture = await createBotsRoot('orca-local-bots-root-');
  const ok = validateApprovedLocalBotsRoot(fixture.botsRoot);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.approvedBotsRoot, fs.realpathSync(fixture.botsRoot));
    assert.equal(ok.volumeRoot, path.parse(fs.realpathSync(fixture.botsRoot)).root);
  }

  const cases: Array<{ name: string; input: unknown; reason: string }> = [
    { name: 'not string', input: 42, reason: 'invalid-request' },
    { name: 'relative', input: '.orca/bots', reason: 'invalid-bots-root' },
    { name: 'forward slash alias', input: fixture.botsRoot.replace(/\\/g, '/'), reason: 'invalid-bots-root' },
    { name: 'trailing separator alias', input: `${fixture.botsRoot}${path.sep}`, reason: 'invalid-bots-root' },
    { name: 'traversal', input: `${fixture.botsRoot}${path.sep}..${path.sep}bots`, reason: 'invalid-bots-root' },
    { name: 'unc', input: '\\\\server\\share\\.orca\\bots', reason: 'invalid-bots-root' },
    { name: 'ads', input: `${fixture.botsRoot}:stream`, reason: 'invalid-bots-root' },
    { name: 'wrong convention', input: path.join(fixture.dir, 'custom', 'bots'), reason: 'unapproved-bots-root' },
    { name: 'missing root', input: path.join(fixture.dir, 'missing', '.orca', 'bots'), reason: 'missing-bots-root' },
  ];
  for (const entry of cases) {
    const result = validateApprovedLocalBotsRoot(entry.input);
    assert.equal(result.ok, false, entry.name);
    if (!result.ok) {
      assert.equal(result.code, HOME_UNVERIFIED, entry.name);
      assert.equal(result.reason, entry.reason, entry.name);
      assert.equal(JSON.stringify(result).includes(fixture.dir), false, entry.name);
    }
  }

  const fileRoot = await createBotsRoot('orca-local-bots-file-');
  fs.rmSync(fileRoot.botsRoot, { recursive: true, force: true });
  fs.writeFileSync(fileRoot.botsRoot, 'not a directory', 'utf8');
  expectTargetFailure(validateApprovedLocalBotsRoot(fileRoot.botsRoot), 'bots-root-not-directory', fileRoot.dir);
});

test('approved local bots root refuses case-alias spelling instead of normalizing it', async () => {
  const fixture = await createBotsRoot('orca-local-bots-rootcase-');
  const aliasedRoot = path.join(fixture.dir, '.orca', 'BOTS');
  if (process.platform === 'win32') {
    expectTargetFailure(validateApprovedLocalBotsRoot(aliasedRoot), 'alias-collision', fixture.dir);
  }
});

test('confirm compares canonical physical home exactly, never by alias-normalized equality', async () => {
  const fixture = await createBotsRoot('orca-local-bots-confirmcase-', ['Saturday']);
  const bots = [bot('bot-saturday-001', 'Saturday')];
  const resolved = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
  }));
  const caseVariant = process.platform === 'win32'
    ? resolved.physicalHome.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase())
    : resolved.physicalHome.toUpperCase();
  assert.notEqual(caseVariant, resolved.physicalHome);
  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected: {
      botId: resolved.botId,
      homeName: resolved.homeName,
      physicalHome: caseVariant,
      homeIdentity: resolved.homeIdentity,
    },
  }), 'identity-mismatch', fixture.dir);
});

test('two local bot IDs resolve safely to distinct canonical direct-child homes', async () => {
  const fixture = await createBotsRoot('orca-local-bots-two-', ['Saturday', 'Tuesday']);
  const bots = [bot('bot-saturday-001', 'Saturday'), bot('bot-tuesday-002', 'Tuesday')];

  const saturday = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
  }));
  const tuesday = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-tuesday-002',
  }));

  assert.equal(saturday.botId, 'bot-saturday-001');
  assert.equal(saturday.botName, 'Saturday');
  assert.equal(saturday.homeName, 'Saturday');
  assert.equal(saturday.physicalHome, fs.realpathSync(fixture.home('Saturday')));
  assert.equal(saturday.bound, false);
  assert.equal(tuesday.botId, 'bot-tuesday-002');
  assert.equal(tuesday.botName, 'Tuesday');
  assert.equal(tuesday.homeName, 'Tuesday');
  assert.equal(tuesday.physicalHome, fs.realpathSync(fixture.home('Tuesday')));
  assert.equal(tuesday.bound, false);
  assert.notEqual(saturday.physicalHome, tuesday.physicalHome);
  assert.notEqual(
    `${saturday.homeIdentity.volumeSerial}:${saturday.homeIdentity.fileId}`,
    `${tuesday.homeIdentity.volumeSerial}:${tuesday.homeIdentity.fileId}`,
  );
  assert.match(saturday.homeIdentity.volumeSerial, /^\d+$/);
  assert.match(saturday.homeIdentity.fileId, /^\d+$/);
  assert.equal(LOCAL_BOT_ID_PATTERN.test('bot-saturday-001'), true);

  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (all.ok) {
    assert.deepEqual(all.targets.map((target) => target.botId), ['bot-saturday-001', 'bot-tuesday-002']);
    assert.equal(all.unresolved.length, 0);
  }
});

test('lookup is by actual local bot ID, never by listed name or fallback ID', async () => {
  const fixture = await createBotsRoot('orca-local-bots-id-', ['Saturday']);
  const bots = [bot('bot-saturday-001', 'Saturday')];

  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'Saturday',
  }), 'bot-not-listed', fixture.dir);
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'BOT-SATURDAY-001',
  }), 'bot-not-listed', fixture.dir);
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: '../escape',
  }), 'invalid-bot-id', fixture.dir);
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-saturday-001', 'Saturday'), bot('bot-saturday-001', 'Saturday')],
    localBotId: 'bot-saturday-001',
  }), 'duplicate-bot-id', fixture.dir);
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-missing', 'Missing')],
    localBotId: 'bot-missing',
  }), 'missing-home', fixture.dir);
});

// ---------------------------------------------------------------------------
// Unresolved bots are listed with a reason and skipped
// ---------------------------------------------------------------------------

test('unresolved bots are listed with a reason while other bots still resolve', async () => {
  const fixture = await createBotsRoot('orca-local-bots-partial-', ['Good']);
  fs.writeFileSync(fixture.home('FileBot'), 'not a directory', 'utf8');
  const bots: unknown[] = [
    bot('bot-good', 'Good'),
    bot('bot-missing', 'Missing'),
    bot('bot-file', 'FileBot'),
    bot('bot-traversal', '../escape'),
    { id: '', name: 'NoId' },
    { id: 'bad/id', name: 'BadId' },
    bot('bot-dup', 'Good'),
    bot('bot-dup', 'Good'),
  ];
  const result = await resolveLocalBotTargets({
    approvedBotsRoot: fixture.botsRoot,
    bots: bots as LocalBotListEntry[],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.targets.map((target) => target.botId), ['bot-good']);
  const reasons = result.unresolved.map((entry) => [entry.botId, entry.reason]);
  assert.deepEqual(reasons, [
    ['bot-missing', 'missing-home'],
    ['bot-file', 'not-directory'],
    ['bot-traversal', 'invalid-bot-name'],
    [null, 'invalid-bot-id'],
    ['bad/id', 'invalid-bot-id'],
    ['bot-dup', 'duplicate-bot-id'],
    ['bot-dup', 'duplicate-bot-id'],
  ]);
  for (const entry of result.unresolved) {
    assert.equal(JSON.stringify(entry).includes(fixture.dir), false, 'unresolved reason must not leak paths');
  }
});

test('two bot IDs resolving to the same home are both refused as duplicate-home', async () => {
  const fixture = await createBotsRoot('orca-local-bots-duphome-', ['Shared']);
  const result = await resolveLocalBotTargets({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-one', 'Shared'), bot('bot-two', 'Shared')],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.targets.length, 0);
  assert.deepEqual(result.unresolved.map((entry) => [entry.botId, entry.reason]), [
    ['bot-one', 'duplicate-home'],
    ['bot-two', 'duplicate-home'],
  ]);
});

// ---------------------------------------------------------------------------
// Owner binding when convention does not resolve
// ---------------------------------------------------------------------------

test('a bot whose listed name does not resolve can bind an existing direct child by ID', async () => {
  const fixture = await createBotsRoot('orca-local-bots-bound-', ['ExistingFolder']);
  const bots = [bot('bot-renamed', 'RenamedBot')];
  const bindings: LocalBotHomeBinding[] = [{ botId: 'bot-renamed', homeName: 'ExistingFolder' }];

  const target = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    bindings,
    localBotId: 'bot-renamed',
  }));
  assert.equal(target.botId, 'bot-renamed');
  assert.equal(target.botName, 'RenamedBot');
  assert.equal(target.homeName, 'ExistingFolder');
  assert.equal(target.physicalHome, fs.realpathSync(fixture.home('ExistingFolder')));
  assert.equal(target.bound, true);

  const candidateFolders = await listBindableBotHomeFolders(fixture.botsRoot);
  assert.equal(candidateFolders.ok, true);
  if (candidateFolders.ok) {
    assert.deepEqual(candidateFolders.folders.map((folder) => folder.homeName), ['ExistingFolder']);
    assert.equal(candidateFolders.folders[0].physicalHome, fs.realpathSync(fixture.home('ExistingFolder')));
  }
});

test('an explicit owner binding takes precedence over the lowercase convention fallback', async () => {
  const fixture = await createBotsRoot('orca-local-bots-boundcase-', ['saturday', 'custom-home']);
  const bots = [bot('bot-saturday', 'Saturday')];
  const bindings: LocalBotHomeBinding[] = [{ botId: 'bot-saturday', homeName: 'custom-home' }];

  const target = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    bindings,
    localBotId: 'bot-saturday',
  }));
  assert.equal(target.botId, 'bot-saturday');
  assert.equal(target.botName, 'Saturday');
  assert.equal(target.homeName, 'custom-home');
  assert.equal(target.physicalHome, fs.realpathSync(fixture.home('custom-home')));
  assert.equal(target.bound, true);

  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots, bindings });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.unresolved.length, 0);
  assert.equal(all.targets.length, 1);
  assert.equal(all.targets[0].homeName, 'custom-home');
  assert.equal(all.targets[0].physicalHome, fs.realpathSync(fixture.home('custom-home')));
  assert.equal(all.targets[0].bound, true);
});

test('a bot with an invalid or reserved listed name can still bind a server-listed direct child by ID', async () => {
  const fixture = await createBotsRoot('orca-local-bots-bound-invalidname-', ['ExistingFolder']);
  const invalidNames = ['../escape', 'CON'];
  for (const listedName of invalidNames) {
    const bots = [bot('bot-weird', listedName)];
    const invalidFailure = await resolveLocalBotTarget({
      approvedBotsRoot: fixture.botsRoot,
      bots,
      localBotId: 'bot-weird',
    });
    if (process.platform === 'win32' || listedName.includes('/')) {
      expectTargetFailure(invalidFailure, 'invalid-bot-name', fixture.dir);
    }

    const bound = await resolveLocalBotTarget({
      approvedBotsRoot: fixture.botsRoot,
      bots,
      bindings: [{ botId: 'bot-weird', homeName: 'ExistingFolder' }],
      localBotId: 'bot-weird',
    });
    const target = expectResolved(bound);
    assert.equal(target.bound, true);
    assert.equal(target.homeName, 'ExistingFolder');
    assert.equal(target.physicalHome, fs.realpathSync(fixture.home('ExistingFolder')));

    if (process.platform === 'win32' && listedName === 'CON') {
      const boundReserved = await resolveLocalBotTarget({
        approvedBotsRoot: fixture.botsRoot,
        bots: [bot('bot-weird', 'Renamed')],
        bindings: [{ botId: 'bot-weird', homeName: 'CON' }],
        localBotId: 'bot-weird',
      });
      expectTargetFailure(boundReserved, 'invalid-binding', fixture.dir);
    }
  }
});

test('bindings receive the same direct-child, canonical, alias and link checks', async () => {
  const fixture = await createBotsRoot('orca-local-bots-bound-bad-', ['GoodFolder', 'OtherFolder']);
  fs.writeFileSync(fixture.home('RootFile.txt'), 'not a directory', 'utf8');
  const bots = [bot('bot-bound', 'ListedName')];
  const cases: Array<{ name: string; binding: unknown; reason: string }> = [
    { name: 'missing target', binding: { botId: 'bot-bound', homeName: 'MissingFolder' }, reason: 'missing-home' },
    { name: 'not a directory', binding: { botId: 'bot-bound', homeName: 'RootFile.txt' }, reason: 'not-directory' },
    { name: 'traversal', binding: { botId: 'bot-bound', homeName: '../GoodFolder' }, reason: 'invalid-binding' },
    { name: 'separator', binding: { botId: 'bot-bound', homeName: 'GoodFolder/..' }, reason: 'invalid-binding' },
    { name: 'absolute path', binding: { botId: 'bot-bound', homeName: fixture.home('GoodFolder') }, reason: 'invalid-binding' },
    { name: 'dot', binding: { botId: 'bot-bound', homeName: '.' }, reason: 'invalid-binding' },
    { name: 'padded', binding: { botId: 'bot-bound', homeName: ' GoodFolder' }, reason: 'invalid-binding' },
  ];
  for (const entry of cases) {
    const result = await resolveLocalBotTarget({
      approvedBotsRoot: fixture.botsRoot,
      bots,
      bindings: [entry.binding] as LocalBotHomeBinding[],
      localBotId: 'bot-bound',
    });
    expectTargetFailure(result, entry.reason, fixture.dir);
  }

  const duplicate = await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    bindings: [
      { botId: 'bot-bound', homeName: 'GoodFolder' },
      { botId: 'bot-bound', homeName: 'OtherFolder' },
    ],
    localBotId: 'bot-bound',
  });
  expectTargetFailure(duplicate, 'duplicate-binding', fixture.dir);

  const wrongId = await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    bindings: [{ botId: 'bot-other', homeName: 'GoodFolder' }],
    localBotId: 'bot-bound',
  });
  expectTargetFailure(wrongId, 'missing-home', fixture.dir);

  const invalidRow = await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    bindings: [{ botId: 'bad/id', homeName: 'GoodFolder' }],
    localBotId: 'bot-bound',
  });
  expectTargetFailure(invalidRow, 'invalid-binding', fixture.dir);

  const sameBound = await resolveLocalBotTargets({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-one', 'ListedOne'), bot('bot-two', 'ListedTwo')],
    bindings: [
      { botId: 'bot-one', homeName: 'GoodFolder' },
      { botId: 'bot-two', homeName: 'GoodFolder' },
    ],
  });
  assert.equal(sameBound.ok, true);
  if (sameBound.ok) {
    assert.equal(sameBound.targets.length, 0);
    assert.deepEqual(sameBound.unresolved.map((entry) => entry.reason), ['duplicate-home', 'duplicate-home']);
  }
});

// ---------------------------------------------------------------------------
// Links, junctions and aliases fail closed
// ---------------------------------------------------------------------------

test('a linked or junction home and linked ancestors fail closed', async () => {
  const fixture = await createBotsRoot('orca-local-bots-links-');
  const realHome = path.join(fixture.dir, 'real-home');
  fs.mkdirSync(realHome, { recursive: true });
  createDirLink(realHome, fixture.home('LinkedBot'));
  const bots = [bot('bot-linked', 'LinkedBot')];
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-linked',
  }), 'link-or-reparse', fixture.dir);

  // A binding to a junction must fail the same checks.
  fs.mkdirSync(fixture.home('PlainBot'), { recursive: true });
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-bound', 'NoSuchListed'), bot('bot-plain', 'PlainBot')],
    bindings: [{ botId: 'bot-bound', homeName: 'LinkedBot' }],
    localBotId: 'bot-bound',
  }), 'link-or-reparse', fixture.dir);

  const listed = await listBindableBotHomeFolders(fixture.botsRoot);
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.deepEqual(listed.folders.map((folder) => folder.homeName), ['PlainBot']);
    const skipped = listed.skipped.find((entry) => entry.name === 'LinkedBot');
    assert.equal(skipped?.reason, 'link-or-reparse');
  }

  // Linked ancestor of the approved root.
  const linkedRootFixture = await createBotsRoot('orca-local-bots-rootlink-', ['Saturday']);
  const realOrca = path.join(linkedRootFixture.dir, 'real-orca', '.orca');
  fs.mkdirSync(path.join(realOrca, 'bots', 'Saturday'), { recursive: true });
  fs.rmSync(path.join(linkedRootFixture.dir, '.orca'), { recursive: true, force: true });
  createDirLink(realOrca, path.join(linkedRootFixture.dir, '.orca'));
  expectTargetFailure(validateApprovedLocalBotsRoot(linkedRootFixture.botsRoot), 'unsafe-bots-root', linkedRootFixture.dir);
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: linkedRootFixture.botsRoot,
    bots: [bot('bot-saturday', 'Saturday')],
    localBotId: 'bot-saturday',
  }), 'unsafe-bots-root', linkedRootFixture.dir);
});

test('capitalized local bot names resolve to exact lowercase on-disk home folders', async () => {
  const fixture = await createBotsRoot('orca-local-bots-lower-', [
    'friday',
    'monday',
    'saturday',
    'sunday',
    'thursday',
    'tuesday',
    'wednesday',
  ]);
  const pairs: Array<readonly [string, string, string]> = [
    ['bot-friday', 'Friday', 'friday'],
    ['bot-monday', 'Monday', 'monday'],
    ['bot-saturday', 'Saturday', 'saturday'],
    ['bot-sunday', 'Sunday', 'sunday'],
    ['bot-thursday', 'Thursday', 'thursday'],
    ['bot-tuesday', 'Tuesday', 'tuesday'],
    ['bot-wednesday', 'Wednesday', 'wednesday'],
  ];
  const bots = pairs.map(([id, name]) => bot(id, name));
  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.unresolved.length, 0);
  assert.deepEqual(
    all.targets.map((target) => [target.botId, target.botName, target.homeName, target.bound]),
    pairs.map(([id, name, homeName]) => [id, name, homeName, false]),
  );
  for (let index = 0; index < all.targets.length; index += 1) {
    assert.equal(all.targets[index].physicalHome, fs.realpathSync(fixture.home(pairs[index][2])));
  }

  const saturday = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday',
  }));
  assert.equal(saturday.botName, 'Saturday');
  assert.equal(saturday.homeName, 'saturday');
  assert.equal(saturday.physicalHome, fs.realpathSync(fixture.home('saturday')));
  assert.equal(saturday.bound, false);
});

test('exact-case listed names still resolve to their exact on-disk home', async () => {
  const fixture = await createBotsRoot('orca-local-bots-exactcase-', ['Monday']);
  const target = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-monday', 'Monday')],
    localBotId: 'bot-monday',
  }));
  assert.equal(target.botName, 'Monday');
  assert.equal(target.homeName, 'Monday');
  assert.equal(target.physicalHome, fs.realpathSync(fixture.home('Monday')));
  assert.equal(target.bound, false);
});

test('mixed-case on-disk home spelling is refused instead of accepting an alias', async () => {
  const fixture = await createBotsRoot('orca-local-bots-mixedcase-', ['sAtUrDaY']);
  const bots = [bot('bot-saturday', 'Saturday')];
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday',
  }), 'alias-collision', fixture.dir);

  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.targets.length, 0);
  assert.deepEqual(all.unresolved.map((entry) => [entry.botId, entry.botName, entry.reason]), [
    ['bot-saturday', 'Saturday', 'alias-collision'],
  ]);
});

test('two bots whose names collide only by case are refused as alias-collision', async () => {
  const fixture = await createBotsRoot('orca-local-bots-casecollision-', ['saturday']);
  const bots = [bot('bot-sat-upper', 'Saturday'), bot('bot-sat-lower', 'saturday')];
  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.targets.length, 0);
  assert.deepEqual(
    all.unresolved.map((entry) => [entry.botId, entry.botName, entry.reason]),
    [
      ['bot-sat-upper', 'Saturday', 'alias-collision'],
      ['bot-sat-lower', 'saturday', 'alias-collision'],
    ],
  );
  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-sat-upper',
  }), 'alias-collision', fixture.dir);
});

test('Unicode names resolve their exact ECMAScript lowercase on-disk folders', async () => {
  const dottedLower = 'i\u0307';
  const dottedCapital = '\u0130';
  const greekLowerSigma = '\u03c3';
  const greekCapitalSigma = '\u03a3';
  const greekLowerFinalSigma = '\u03bf\u03c2';
  const greekCapitalWord = '\u039f\u03a3';
  const fixture = await createBotsRoot(
    'orca-local-bots-unicode-lower-',
    [dottedLower, greekLowerSigma, greekLowerFinalSigma],
  );
  const bots = [
    bot('bot-dotted', dottedCapital),
    bot('bot-sigma', greekCapitalSigma),
    bot('bot-sigma-word', greekCapitalWord),
  ];
  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.unresolved.length, 0);
  assert.deepEqual(
    all.targets.map((target) => [target.botId, target.botName, target.homeName, target.bound]),
    [
      ['bot-dotted', dottedCapital, dottedLower, false],
      ['bot-sigma', greekCapitalSigma, greekLowerSigma, false],
      ['bot-sigma-word', greekCapitalWord, greekLowerFinalSigma, false],
    ],
  );
  for (let index = 0; index < all.targets.length; index += 1) {
    assert.equal(all.targets[index].physicalHome, fs.realpathSync(fixture.home(all.targets[index].homeName)));
  }
});

test('Unicode names sharing an expanded ECMAScript lowercase spelling are refused as alias-collision', async () => {
  const dottedLower = 'i\u0307';
  const dottedCapital = '\u0130';
  const greekLowerSigma = '\u03c3';
  const greekCapitalSigma = '\u03a3';
  const greekLowerFinalSigma = '\u03bf\u03c2';
  const greekCapitalWord = '\u039f\u03a3';
  const fixture = await createBotsRoot(
    'orca-local-bots-unicode-collision-',
    [dottedLower, greekLowerSigma, greekLowerFinalSigma],
  );
  const bots = [
    bot('bot-dotted-capital', dottedCapital),
    bot('bot-dotted-lower', dottedLower),
    bot('bot-sigma-capital', greekCapitalSigma),
    bot('bot-sigma-lower', greekLowerSigma),
    bot('bot-sigma-word-capital', greekCapitalWord),
    bot('bot-sigma-word-lower', greekLowerFinalSigma),
  ];
  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.targets.length, 0);
  assert.deepEqual(
    all.unresolved.map((entry) => [entry.botId, entry.botName, entry.reason]),
    [
      ['bot-dotted-capital', dottedCapital, 'alias-collision'],
      ['bot-dotted-lower', dottedLower, 'alias-collision'],
      ['bot-sigma-capital', greekCapitalSigma, 'alias-collision'],
      ['bot-sigma-lower', greekLowerSigma, 'alias-collision'],
      ['bot-sigma-word-capital', greekCapitalWord, 'alias-collision'],
      ['bot-sigma-word-lower', greekLowerFinalSigma, 'alias-collision'],
    ],
  );
});

test('Unicode names with distinct ECMAScript lowercase spellings stay unresolved', async () => {
  const dottedCapital = '\u0130';
  const greekCapitalSigma = '\u03a3';
  const greekCapitalWord = '\u039f\u03a3';
  const fixture = await createBotsRoot(
    'orca-local-bots-unicode-distinct-',
    ['i', '\u03c2', '\u03bf\u03c3'],
  );
  const bots = [
    bot('bot-dotted', dottedCapital),
    bot('bot-sigma', greekCapitalSigma),
    bot('bot-sigma-word', greekCapitalWord),
  ];
  const all = await resolveLocalBotTargets({ approvedBotsRoot: fixture.botsRoot, bots });
  assert.equal(all.ok, true);
  if (!all.ok) return;
  assert.equal(all.targets.length, 0);
  assert.deepEqual(
    all.unresolved.map((entry) => [entry.botId, entry.botName]),
    [
      ['bot-dotted', dottedCapital],
      ['bot-sigma', greekCapitalSigma],
      ['bot-sigma-word', greekCapitalWord],
    ],
  );
  for (const entry of all.unresolved) {
    assert.ok(
      entry.reason === 'missing-home' || entry.reason === 'alias-collision',
      `distinct lowercase spellings must stay unresolved, got ${entry.reason}`,
    );
  }
});

test('case fallback still refuses trailing dot/space, 8.3 short names, traversal and links', async () => {
  const fixture = await createBotsRoot('orca-local-bots-lowersafety-');
  const realHome = path.join(fixture.dir, 'real-lower-home');
  fs.mkdirSync(realHome, { recursive: true });
  createDirLink(realHome, fixture.home('saturday'));

  const invalidNames = ['Saturday.', 'Saturday ', 'SATUR~1', '../saturday'];
  for (let index = 0; index < invalidNames.length; index += 1) {
    const listedName = invalidNames[index];
    expectTargetFailure(await resolveLocalBotTarget({
      approvedBotsRoot: fixture.botsRoot,
      bots: [bot(`bot-invalid-${index}`, listedName)],
      localBotId: `bot-invalid-${index}`,
    }), 'invalid-bot-name', fixture.dir);
  }

  expectTargetFailure(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots: [bot('bot-saturday', 'Saturday')],
    localBotId: 'bot-saturday',
  }), 'link-or-reparse', fixture.dir);
});

test('listBindableBotHomeFolders lists safe direct folders and reports skipped entries', async () => {
  const fixture = await createBotsRoot('orca-local-bots-folders-', ['Alpha', 'Beta']);
  fs.writeFileSync(fixture.home('notes.txt'), 'text', 'utf8');
  createDirLink(fixture.home('Alpha'), fixture.home('Linked'));
  const listed = await listBindableBotHomeFolders(fixture.botsRoot);
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.deepEqual(listed.folders.map((folder) => folder.homeName), ['Alpha', 'Beta']);
  const skipped = new Map(listed.skipped.map((entry) => [entry.name, entry.reason]));
  assert.equal(skipped.get('notes.txt'), 'not-directory');
  assert.equal(skipped.get('Linked'), 'link-or-reparse');
});

// ---------------------------------------------------------------------------
// Same home identity on confirm
// ---------------------------------------------------------------------------

test('confirm requires the same bot ID, home name, canonical path and home identity', async () => {
  const fixture = await createBotsRoot('orca-local-bots-confirm-', ['Saturday', 'Replacement']);
  const bots = [bot('bot-saturday-001', 'Saturday')];
  const resolved = expectResolved(await resolveLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
  }));
  const expected = {
    botId: resolved.botId,
    homeName: resolved.homeName,
    physicalHome: resolved.physicalHome,
    homeIdentity: resolved.homeIdentity,
  };
  const confirmed = expectResolved(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected,
  }));
  assert.deepEqual(confirmed, resolved);

  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected: { ...expected, homeName: 'Replacement' },
  }), 'identity-mismatch', fixture.dir);
  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected: { ...expected, physicalHome: fixture.home('Replacement') },
  }), 'identity-mismatch', fixture.dir);
  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected: { ...expected, homeIdentity: { ...expected.homeIdentity, fileId: '0' } },
  }), 'identity-mismatch', fixture.dir);
  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected: { ...expected, botId: 'bot-other' },
  }), 'identity-mismatch', fixture.dir);

  // Replace the folder at the same name with a pre-existing different folder:
  // the path and name match, but the captured home identity changed.
  fs.rmSync(resolved.physicalHome, { recursive: true, force: true });
  fs.renameSync(fixture.home('Replacement'), fixture.home('Saturday'));
  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected,
  }), 'identity-mismatch', fixture.dir);

  // If the previewed folder is later replaced by a link, confirm refuses.
  fs.rmSync(fixture.home('Saturday'), { recursive: true, force: true });
  fs.mkdirSync(path.join(fixture.dir, 'elsewhere'), { recursive: true });
  createDirLink(path.join(fixture.dir, 'elsewhere'), fixture.home('Saturday'));
  expectTargetFailure(await confirmLocalBotTarget({
    approvedBotsRoot: fixture.botsRoot,
    bots,
    localBotId: 'bot-saturday-001',
    expected,
  }), 'link-or-reparse', fixture.dir);
});

// ---------------------------------------------------------------------------
// Restore matching and removed-bot preview
// ---------------------------------------------------------------------------

test('restore matches by the same bot ID and requires removal proof plus both-name preview for a different ID', () => {
  const restoreMatch = (request: Record<string, unknown>) => matchRestoreBotTarget(request as never);
  const same = restoreMatch({
    packBotId: 'bot-saturday-001',
    packBotName: 'Saturday',
    localBotId: 'bot-saturday-001',
    localBotName: 'Saturday',
    currentLocalBotIds: ['bot-saturday-001'],
    destinationHomeIdentity: 'home:abc123',
  });
  assert.deepEqual(same, { ok: true, sameBotId: true, preview: null });

  const sameNotListed = restoreMatch({
    packBotId: 'bot-gone-removed',
    packBotName: 'Gone',
    localBotId: 'bot-gone-removed',
    localBotName: 'Gone',
    currentLocalBotIds: ['bot-other'],
    destinationHomeIdentity: 'home:gone',
  });
  assert.equal(sameNotListed.ok, false);
  if (!sameNotListed.ok) assert.equal(sameNotListed.reason, 'local-bot-not-listed');

  const stillListed = restoreMatch({
    packBotId: 'bot-old-removed',
    packBotName: 'Old Bot',
    localBotId: 'bot-new-local',
    localBotName: 'New Bot',
    currentLocalBotIds: ['bot-old-removed', 'bot-new-local'],
    destinationHomeIdentity: 'home:new123',
    confirmedPreview: { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' },
  });
  assert.equal(stillListed.ok, false);
  if (!stillListed.ok) {
    assert.equal(stillListed.code, HOME_UNVERIFIED);
    assert.equal(stillListed.reason, 'pack-bot-not-removed');
  }

  const needsPreview = restoreMatch({
    packBotId: 'bot-old-removed',
    packBotName: 'Old Bot',
    localBotId: 'bot-new-local',
    localBotName: 'New Bot',
    currentLocalBotIds: ['bot-new-local'],
    destinationHomeIdentity: 'home:new123',
  });
  assert.equal(needsPreview.ok, false);
  if (!needsPreview.ok) {
    assert.equal(needsPreview.code, HOME_UNVERIFIED);
    assert.equal(needsPreview.reason, 'removed-bot-confirmation-required');
    assert.deepEqual(needsPreview.preview, { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' });
  }

  const wrongPreview = restoreMatch({
    packBotId: 'bot-old-removed',
    packBotName: 'Old Bot',
    localBotId: 'bot-new-local',
    localBotName: 'New Bot',
    currentLocalBotIds: ['bot-new-local'],
    destinationHomeIdentity: 'home:new123',
    confirmedPreview: { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'Another Name', destinationHomeIdentity: 'home:new123' },
  });
  assert.equal(wrongPreview.ok, false);
  if (!wrongPreview.ok) {
    assert.equal(wrongPreview.reason, 'removed-bot-confirmation-required');
    assert.deepEqual(wrongPreview.preview, { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' });
  }

  const localNotListed = restoreMatch({
    packBotId: 'bot-old-removed',
    packBotName: 'Old Bot',
    localBotId: 'bot-new-local',
    localBotName: 'New Bot',
    currentLocalBotIds: ['bot-other'],
    destinationHomeIdentity: 'home:new123',
    confirmedPreview: { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' },
  });
  assert.equal(localNotListed.ok, false);
  if (!localNotListed.ok) assert.equal(localNotListed.reason, 'local-bot-not-listed');

  const confirmed = restoreMatch({
    packBotId: 'bot-old-removed',
    packBotName: 'Old Bot',
    localBotId: 'bot-new-local',
    localBotName: 'New Bot',
    currentLocalBotIds: ['bot-new-local'],
    destinationHomeIdentity: 'home:new123',
    confirmedPreview: { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' },
  });
  assert.equal(confirmed.ok, true);
  if (confirmed.ok) {
    assert.equal(confirmed.sameBotId, false);
    assert.deepEqual(confirmed.preview, { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' });
  }

  const changedDestination = restoreMatch({
    packBotId: 'bot-old-removed', packBotName: 'Old Bot',
    localBotId: 'bot-new-local', localBotName: 'New Bot',
    currentLocalBotIds: ['bot-new-local'], destinationHomeIdentity: 'home:changed',
    confirmedPreview: { packBotId: 'bot-old-removed', localBotId: 'bot-new-local', packBotName: 'Old Bot', localBotName: 'New Bot', destinationHomeIdentity: 'home:new123' },
  });
  assert.equal(changedDestination.ok, false, 'confirmation is bound to the destination folder identity');

  const invalid = restoreMatch({
    packBotId: '../bad',
    packBotName: 'Old Bot',
    localBotId: 'bot-new-local',
    localBotName: 'New Bot',
    currentLocalBotIds: ['bot-new-local'],
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.reason, 'invalid-request');
});

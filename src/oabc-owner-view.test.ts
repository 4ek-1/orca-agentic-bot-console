import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import vm from 'node:vm';
import { listBots, listBotsStrict, shareBotList, type CliRunner } from './adapters/orca-cli';
import { OabcBotWorkService } from './oabc-bot-work';
import { buildOwnerNames, OabcOwnerListService, parseProjects, parseReports } from './oabc-owner-view';
import { createServerV2 } from './server-v2';
import { Store } from './store';
import { createSuiteTempDir } from './test-temp-dirs';

// Every name, model and project below is made up.
const T0 = Date.UTC(2026, 0, 5, 3);
const BOTS = [{ id: 'raw-bot-alpha', name: 'Alpha', agent: 'quux-cli' }, { id: 'raw-bot-beta', name: 'Beta', agent: 'claude' }];
const DONE = { number: 4, title: 'Paint the door', status: 'done', closeNote: 'Two coats.\nDry by noon.', closedAt: T0 };
const REPOS = [
  { id: 'raw-repo-1', displayName: 'Garden', path: 'C:/made-up/garden', kind: 'git' },
  { id: 'raw-repo-2', displayName: '', path: 'C:/made-up/shed', kind: 'folder' },
  { id: 'raw-repo-3', displayName: 'Hidden', path: 'C:/made-up/hidden', hiddenAt: 1 },
];

function fakeOrca(answers: { repos?: unknown; items?: Record<string, unknown>; roster?: unknown }, calls: string[][] = []): CliRunner {
  const reply = (value: unknown, wrap: (value: unknown) => unknown) => {
    if (value instanceof Error) throw value;
    return { stdout: JSON.stringify({ ok: true, result: wrap(value) }), stderr: '' };
  };
  return async (_file, args) => {
    calls.push([...args]);
    if (args[0] === 'repo') return reply(answers.repos ?? REPOS, (repos) => ({ repos }));
    if (args[1] === 'list') return reply(answers.roster ?? BOTS, (bots) => ({ bots }));
    return reply(answers.items?.[String(args.find((arg) => arg.startsWith('--bot='))).slice(6)] ?? [], (items) => ({ items }));
  };
}
const named = (bot: { name: string }) => bot.name;
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test('names map every public id to one real id and never guess between two', () => {
  const names = buildOwnerNames({
    departments: [{ key: 'raw-key', label: 'Paint shop', bot: 'Alpha' }, { key: '__proto__', label: 'x'.repeat(500), bot: null }],
    catalog: {
      codex: { agentIds: ['quux-cli', 'quux-two', 7], models: [{ id: 'zz-demo-1' }, { id: 'aa-demo' }, { id: 'aa-other' }, { id: 'bad\nid' }, {}] },
      broken: 'text',
    },
    saved: [{ provider: 'codex', model: 'zz-demo-1' }, { provider: 'codex', model: 'zz-left' }, {}],
    project: {
      department: (key) => (key === 'raw-key' ? 'dept_1' : key),
      provider: (id) => id,
      agent: () => 'agent',
      model: (id) => (id.startsWith('aa') ? 'model_a' : `model_${id}`),
    },
  });
  assert.deepEqual({ ...names.departments.dept_1 }, { label: 'Paint shop', bot: 'Alpha' });
  assert.equal(Array.from(names.departments['__proto__'].label!).length, 80);
  assert.deepEqual(Object.keys(names.providers), ['codex']);
  assert.deepEqual({ ...names.providers.codex.agents }, { agent: null }, 'two agents behind one public id');
  assert.deepEqual({ ...names.providers.codex.models }, { 'model_zz-demo-1': 'zz-demo-1', model_a: null });
  assert.deepEqual({ ...names.retired }, { 'model_zz-left': 'zz-left' }, 'only what the catalog no longer has');
  assert.deepEqual(Object.keys(buildOwnerNames({ departments: [], catalog: null, saved: [], project: {
    department: String, provider: String, agent: String, model: String } }).providers), []);
});

test('projects carry a name and a kind, never a path', () => {
  const parsed = parseProjects({ ok: true, result: { repos: [...REPOS, null, { id: 3 }] } });
  assert.deepEqual(parsed?.projects.map((entry) => [entry.name, entry.kind]), [
    ['Garden', 'git'], [`Project (${parsed?.projects[1].id})`, 'folder'],
  ]);
  assert.doesNotMatch(JSON.stringify(parsed), /made-up|raw-repo|Hidden/);
  for (const bad of [null, { ok: false, result: { repos: [] } }, { result: {} }]) assert.equal(parseProjects(bad), null);
});

test('reports keep closed work only, newest first, and say which bot could not be read', async () => {
  assert.deepEqual(parseReports({ result: { items: [DONE, { ...DONE, status: 'waiting' }, { ...DONE, number: 'x' }] } })?.reports.map((entry) => entry.number), [4]);
  const later = { ...DONE, number: 5, title: '', closeNote: null, closedAt: T0 + 1000 };
  const all = await new OabcOwnerListService(fakeOrca({ items: { Alpha: [DONE], Beta: [later] } }), () => T0).readReports(named);
  assert.equal(all.state, 'ready');
  assert.deepEqual(all.reports.map((entry) => [entry.botName, entry.title, entry.note]), [['Beta', '#5', null], ['Alpha', 'Paint the door', 'Two coats.\nDry by noon.']]);
  assert.doesNotMatch(JSON.stringify(all), /raw-bot/);
  const partial = await new OabcOwnerListService(fakeOrca({ items: { Alpha: new Error('timed out') } })).readReports(named);
  assert.deepEqual([partial.state, partial.unread], ['partial', ['Alpha']]);
});

test('old and closed Orca are told apart, and open tabs share one read', async () => {
  const unknown = Object.assign(new Error('Command failed'), { stderr: 'Unknown command: repo list' });
  const down = new Error('ENOENT');
  assert.equal((await new OabcOwnerListService(fakeOrca({ repos: unknown })).readProjects()).state, 'unsupported');
  assert.equal((await new OabcOwnerListService(fakeOrca({ repos: down })).readProjects()).state, 'unavailable');
  assert.equal((await new OabcOwnerListService(fakeOrca({ roster: down })).readReports(named)).state, 'unavailable');
  let now = T0;
  const calls: string[][] = [];
  const service = new OabcOwnerListService(fakeOrca({}, calls), () => now);
  await Promise.all([service.readProjects(), service.readProjects(), service.readProjects(true)]);
  assert.deepEqual(calls, [['repo', 'list', '--json']]);
  await service.readProjects();
  assert.equal(calls.length, 1);
  now += 6_000;
  await service.readProjects();
  assert.equal(calls.length, 2);
});

test('display reads share one bot list, while strict and refresh reads always ask Orca', async () => {
  const calls: string[][] = [];
  const shared = shareBotList(fakeOrca({}, calls));
  const [one, two] = await Promise.all([listBots(shared), listBots(shared)]);
  assert.deepEqual([one.length, two.length, calls.length], [2, 2, 1]);
  await listBots(shared);
  assert.equal(calls.length, 2, 'nothing is reused unless the server asks for it');

  let now = T0;
  calls.length = 0;
  const reuse = shareBotList(fakeOrca({}, calls), { freshMs: 5_000, keepMs: 60_000, now: () => now });
  await listBots(reuse);
  await listBots(reuse);
  assert.equal(calls.length, 1);
  await listBotsStrict(reuse);
  assert.equal(calls.length, 2, 'the check before a write never sees a kept answer');
  await listBots(reuse, true);
  assert.equal(calls.length, 3, 'refresh asks Orca');
  now += 10_000;
  assert.equal((await listBots(reuse)).length, 2);
  assert.equal(calls.length, 4, 'an older answer is shown while a newer one is read');
  now += 60_000;
  await listBots(reuse);
  assert.equal(calls.length, 5);

  let down = false;
  const flaky = shareBotList(async (file, args) => {
    if (down) throw new Error('timed out');
    return fakeOrca({})(file, args);
  }, { freshMs: 5_000, keepMs: 60_000, now: () => now });
  await listBots(flaky);
  down = true;
  await assert.rejects(listBots(flaky, true));
  await assert.rejects(listBots(flaky), /timed out/, 'a closed Orca is not hidden by an old answer');
});

test('a page can fill in bot by bot, in the order Orca gives, without more commands', async () => {
  const calls: string[][] = [];
  const waiting = new Map<string, () => void>();
  const orca = fakeOrca({ items: { Alpha: [DONE], Beta: [{ ...DONE, number: 5 }] } }, calls);
  let slow = true;
  const runner: CliRunner = async (file, args, options) => {
    const bot = args.find((arg) => arg.startsWith('--bot='))?.slice(6);
    if (bot && slow) await new Promise<void>((resolve) => waiting.set(bot, resolve));
    return orca(file, args, options);
  };
  let now = T0;
  const work = new OabcBotWorkService(runner, () => now);
  const first = await work.readSnapshot({ now: true, displayName: named });
  assert.deepEqual([first.pending, first.bots.map((bot) => `${bot.name} ${bot.status}`)], [true, ['Alpha reading', 'Beta reading']]);
  await new Promise((resolve) => setImmediate(resolve));
  waiting.get('Beta')!();
  await new Promise((resolve) => setImmediate(resolve));
  const second = await work.readSnapshot({ now: true, displayName: named });
  assert.deepEqual([second.pending, second.bots.map((bot) => `${bot.name} ${bot.status}`)], [true, ['Alpha reading', 'Beta idle']]);
  waiting.get('Alpha')!();
  const whole = await work.readSnapshot({ displayName: named });
  assert.deepEqual([whole.pending, whole.bots.map((bot) => bot.status), calls.length], [false, ['idle', 'idle'], 3]);
  now += 10 * 60_000;
  const old = await work.readSnapshot({ now: true, displayName: named });
  assert.deepEqual([old.pending, old.observedAt, old.bots.map((bot) => bot.status)], [true, new Date(T0).toISOString(), ['idle', 'idle']], 'the kept answer says how old it is');
  await new Promise((resolve) => setImmediate(resolve));
  slow = false;
  waiting.forEach((go) => go());
  assert.equal((await work.readSnapshot({ displayName: named })).pending, false);
  assert.equal(calls.length, 6);

  const down = new OabcOwnerListService(fakeOrca({ roster: new Error('ENOENT') }));
  const closed = await down.readReports(named, { now: true });
  assert.deepEqual([closed.pending, closed.state], [false, 'unavailable']);
  const reports = new OabcOwnerListService(fakeOrca({ items: { Alpha: [DONE] } }));
  assert.equal((await reports.readReports(named, { now: true })).state, 'ready');
});

/** The page's editor adapter, run against a real server without a browser. */
async function pageEditor(base: string, cookie: string) {
  const says: string[] = [];
  const idle: Array<() => void> = [];
  let open = 0;
  const window: Record<string, unknown> = {};
  const context = vm.createContext({ window, get tr() { return window.tr; }, addEventListener: () => undefined, console, JSON, Promise });
  vm.runInContext(await readFile('public/components/profile-editor-state.js', 'utf8'), context);
  vm.runInContext(await readFile('public/next/lang.js', 'utf8'), context);
  vm.runInContext(`${await readFile('public/next/edit.js', 'utf8')}\nglobalThis.makeEditor = makeEditor;`, context);
  const make = vm.runInContext('makeEditor', context) as (hook: Record<string, unknown>) => any;
  const editor = make({
    api: async (path: string, options: { method: string; body?: string }) => {
      open += 1;
      try {
        const response = await fetch(base + path, { ...options, headers: { cookie, 'content-type': 'application/json' } });
        return { status: response.status, ok: response.ok, body: await response.json().catch(() => null) };
      } finally {
        setTimeout(() => { open -= 1; if (!open) idle.splice(0).forEach((done) => done()); }, 10);
      }
    },
    changed: () => undefined, lost: () => says.push('lost'), dialog: () => undefined, closeDialog: () => undefined,
    say: (text: string) => says.push(text),
  });
  return { editor, says, settled: () => new Promise<void>((resolve) => { idle.push(resolve); }) };
}

test('the page shows real models to the owner on the PC and saves them back unchanged', async () => {
  const dir = await createSuiteTempDir('oabc-owner-view-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  await mkdir(`${dir}/made-up`, { recursive: true });
  const optionsPath = `${dir}/made-up/options.json`;
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: { codex: { label: 'Codex', agentIds: ['quux-cli'], models: [{ id: 'zz-demo-1', efforts: ['low', 'high'] }, { id: 'zz-demo-2', efforts: ['low'] }] } },
    departments: { paint: { label: 'Paint / wood', bot: 'Alpha' } },
  }));
  await store.saveSettings({ optionsPath });
  const server = createServerV2(store, { cliRunner: fakeOrca({ items: { Alpha: [DONE] } }) });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const path of ['names', 'projects', 'reports']) assert.equal((await fetch(`${base}/api/oabc/${path}`)).status, 401, path);
  const setup = await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'made-up-owner-pass' }) });
  const cookie = String(setup.headers.get('set-cookie')).split(';')[0];
  const response = await fetch(`${base}/api/oabc/names`, { headers: { cookie } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const names = await response.json() as any;
  const key = Object.keys(names.departments).find((entry) => names.departments[entry].bot === 'Alpha')!;
  assert.match(key, /^dept_[a-f0-9]{8}$/);
  assert.equal(names.departments[key].label, 'Paint / wood');
  assert.deepEqual(Object.values(names.providers.codex.models), ['zz-demo-1', 'zz-demo-2']);

  const { editor, says, settled } = await pageEditor(base, cookie);
  editor.load();
  await settled();
  const [model] = editor.modelsOf('codex');
  assert.match(model.id, /^model_[a-f0-9]{8}$/, 'the draft keeps the public id');
  assert.equal(editor.modelId('codex', model.id), 'zz-demo-1');
  const pick = { provider: 'codex', agent: editor.agentsOf('codex')[0], model: model.id, effort: 'high' };
  editor.edit((profile: any) => { profile.departments[key].workers.push(pick); });
  editor.send({ type: 'save' });
  await settled();
  const [saved] = await store.listProfiles();
  assert.deepEqual(saved?.departments.paint?.workers, [{ provider: 'codex', agent: 'quux-cli', model: 'zz-demo-1', effort: 'high' }], says.join(' | '));
  assert.equal(editor.view().status.unsaved, false);

  // A model that leaves the catalog is named, flagged, and never sent as valid.
  await writeFile(optionsPath, JSON.stringify({
    optionsByProvider: { codex: { label: 'Codex', agentIds: ['quux-cli'], models: [{ id: 'zz-demo-2', efforts: ['low'] }] } }, departments: { paint: { label: 'Paint / wood', bot: 'Alpha' } },
  }));
  editor.load();
  await settled();
  const bad = editor.firstBad(editor.profileOf(editor.view().draft));
  assert.deepEqual([bad.key, bad.role, bad.i], [key, 'workers', 0]);
  assert.equal(editor.modelId('codex', model.id), 'zz-demo-1');
  assert.equal(editor.rawOf(pick), null);
});

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultCliRunner, type CliRunner } from './adapters/orca-cli';
import { OabcBotWorkService, parseBotItems, phoneSummary } from './oabc-bot-work';
import { createFakeRemoteAccessRunner, isFakeRemoteAccessRunner, resolveLocalReadCliRunner, resolveRemoteAccessCliRunner } from './remote-access';
import { localBotsCliRunner } from './oabc-write-routes';
import { createServerV2 } from './server-v2';
import { Store } from './store';
import { createSuiteTempDir } from './test-temp-dirs';

// Every name, title and question below is made up.
const BOTS = [
  { id: 'raw-bot-alpha', name: 'Alpha', agent: 'claude', paused: false },
  { id: 'raw-bot-beta', name: 'Beta', agent: 'codex', paused: false },
  { id: 'raw-bot-gamma', name: 'Gamma', agent: 'claude', paused: true },
];
const T0 = Date.UTC(2026, 0, 5, 3);
const ASK = {
  number: 12, title: 'Pick a colour', status: 'needs_you', chat: { id: 'raw-chat:12' }, lastActivityAt: T0,
  question: {
    asked: { at: T0 }, text: 'full comment', gist: 'Two colours fit.',
    decisions: [{
      question: 'Which colour?', multi: false,
      replies: [{ label: 'Blue', detail: 'Calm', recommended: true }, { label: 'Red' }, { detail: 'no label' }],
    }],
  },
};
const WORK = { number: 9, title: 'Draw the icon', status: 'in_progress', chat: { id: 'raw-chat:9' }, lastActivityAt: T0 + 5 };

type Items = Record<string, unknown[] | Error>;
function fakeOrca(items: Items, calls: string[][] = [], roster: unknown[] | Error = BOTS): CliRunner {
  return async (_file, args) => {
    calls.push([...args]);
    if (args[1] === 'list') {
      if (roster instanceof Error) throw roster;
      return { stdout: JSON.stringify({ ok: true, result: { bots: roster } }), stderr: '' };
    }
    if (args[1] === 'item') {
      const entry = items[String(args.find((arg) => arg.startsWith('--bot='))).slice(6)] ?? [];
      if (entry instanceof Error) throw entry;
      return { stdout: JSON.stringify({ ok: true, result: { items: entry, nextCursor: null } }), stderr: '' };
    }
    return { stdout: JSON.stringify({ ok: true, result: { focused: true } }), stderr: '' };
  };
}
const named = { displayName: (bot: { name: string }) => bot.name };
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); })));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test('parseBotItems keeps the shapes it knows and skips the rest', () => {
  const parsed = parseBotItems({ ok: true, result: { items: [ASK, WORK, null, { number: 'x', status: 'waiting' }, { number: 3, status: 'closed' }] } });
  assert.deepEqual(parsed?.items.map((item) => [item.number, item.status]), [[9, 'in-progress'], [12, 'needs-you']]);
  const question = parsed?.items[1];
  assert.equal(question?.context, 'Two colours fit.');
  assert.deepEqual(question?.questions, [{
    text: 'Which colour?', multi: false,
    options: [{ label: 'Blue', detail: 'Calm', recommended: true }, { label: 'Red', detail: null, recommended: false }],
  }]);
  for (const bad of [null, [], { ok: false, result: { items: [] } }, { ok: true, result: {} }, { result: { items: 'x' } }]) {
    assert.equal(parseBotItems(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseBotItems({ result: { items: [], nextCursor: 'more' } })?.more, true);
});

test('a question without separate lines uses the whole comment, bounded and without control characters', () => {
  const parsed = parseBotItems({ result: { items: [{
    ...ASK, title: `a\u0000b\u202e${'x'.repeat(500)}`, chat: { id: '--focus' }, question: { text: 'y'.repeat(5000) },
  }] } });
  const item = parsed!.items[0];
  assert.equal(Array.from(item.title).length, 200);
  assert.doesNotMatch(item.title, /[\u0000-\u001f\u202a-\u202e]/);
  assert.equal(Array.from(item.context!).length, 1200);
  assert.deepEqual(item.questions, []);
  assert.equal(item.chatId, null, 'an id that reads as a flag is never passed to the CLI');
});

test('the snapshot gives every bot one status and lists the oldest question first', async () => {
  const older = { ...ASK, number: 13, question: { ...ASK.question, asked: { at: T0 - 1000 } } };
  const service = new OabcBotWorkService(fakeOrca({ Alpha: [WORK, ASK], Beta: [{ ...WORK, status: 'waiting' }], Gamma: [older] }), () => T0);
  const snapshot = await service.readSnapshot(named);
  assert.equal(snapshot.state, 'ready');
  assert.deepEqual(snapshot.bots.map((bot) => [bot.name, bot.status, bot.doing]), [
    ['Alpha', 'needs-you', 'Pick a colour'], ['Beta', 'waiting', 'Draw the icon'], ['Gamma', 'needs-you', 'Pick a colour'],
  ]);
  assert.deepEqual(snapshot.asks.map((ask) => ask.number), [13, 12]);
  const idle = await new OabcBotWorkService(fakeOrca({ Beta: [WORK] })).readSnapshot(named);
  assert.deepEqual(idle.bots.map((bot) => bot.status), ['idle', 'in-progress', 'paused']);
  assert.doesNotMatch(JSON.stringify(snapshot), /raw-(bot|chat)/, 'raw bot and chat ids stay on the server');
  assert.equal((await service.readSnapshot()).bots.some((bot) => bot.name === 'Alpha'), false, 'no resolver, no raw name');
});

test('partial, unsupported and unavailable reads are told apart', async () => {
  const state = async (runner: CliRunner) => (await new OabcBotWorkService(runner).readSnapshot(named)).state;
  const unknown = Object.assign(new Error('Command failed'), { stderr: 'Unknown command: bot item list' });
  const down = new Error('timed out');
  assert.equal(await state(fakeOrca({ Alpha: down })), 'partial');
  assert.equal(await state(fakeOrca({ Alpha: unknown, Beta: unknown, Gamma: unknown })), 'unsupported');
  assert.equal(await state(fakeOrca({ Alpha: unknown, Beta: down, Gamma: unknown })), 'unavailable');
  assert.equal(await state(fakeOrca({}, [], new Error('ENOENT'))), 'unavailable');
  assert.equal(await state(fakeOrca({}, [], [])), 'ready');
  const partial = await new OabcBotWorkService(fakeOrca({ Alpha: down })).readSnapshot(named);
  assert.equal(partial.bots[0].status, 'unknown', 'an unread bot is never shown as idle');
});

test('reads are shared, cached for five seconds, and only read from Orca', async () => {
  let now = T0;
  const calls: string[][] = [];
  const service = new OabcBotWorkService(fakeOrca({ Alpha: [ASK] }, calls), () => now);
  await Promise.all([service.readSnapshot(named), service.readSnapshot(named)]);
  assert.equal(calls.length, 1 + BOTS.length);
  now += 4_000;
  await service.readSnapshot(named);
  assert.equal(calls.length, 4, 'inside the cache window');
  await service.readSnapshot({ ...named, fresh: true });
  assert.equal(calls.length, 8, 'a fresh read skips the cache');
  now += 6_000;
  await service.readSnapshot(named);
  assert.equal(calls.length, 12);
  for (const args of calls) assert.match(args.join(' '), /^bot (list|item list) /);
});

test('a trial copy still reads the real Orca, while an injected runner is kept', async () => {
  assert.equal(localBotsCliRunner({ cliRunner: createFakeRemoteAccessRunner() }), defaultCliRunner);
  const injected = fakeOrca({});
  assert.equal(localBotsCliRunner({ cliRunner: injected }), injected);
  const routes = await readFile('src/routes.ts', 'utf8');
  assert.doesNotMatch(routes, /oabcBotWork\(ctx\.store, ctx\.cliRunner/, 'both routes go through the local runner');
});

test('local reads use the real Orca in a trial copy, while remote access stays fake there', async () => {
  const trial = { env: {}, execArgv: [], argv: ['node', 'dist/server.js'] };
  const remote = resolveRemoteAccessCliRunner({ ...trial, dataDir: 'no-such-data-dir' });
  assert.equal(isFakeRemoteAccessRunner(remote), true);
  assert.equal(resolveLocalReadCliRunner(remote, trial), defaultCliRunner);
  assert.equal(resolveLocalReadCliRunner(remote), remote, 'a test run never starts the real CLI');
  const injected = fakeOrca({});
  assert.equal(resolveLocalReadCliRunner(injected, trial), injected);
  const routes = await readFile('src/routes.ts', 'utf8');
  for (const call of routes.match(/(?:getRemoteAccessStatus|applyRemoteAccessMode)WithPort\([^)]*\)/g) ?? []) {
    assert.doesNotMatch(call, /localCliRunner/, 'remote access never uses the local runner');
  }
});

test('openChat opens only a chat from the last read', async () => {
  const calls: string[][] = [];
  const service = new OabcBotWorkService(fakeOrca({ Alpha: [ASK, WORK] }, calls));
  assert.equal(await service.openChat('ask_0000000000000000'), 'not-found');
  const { asks } = await service.readSnapshot(named);
  calls.length = 0;
  assert.equal(await service.openChat('ask_0000000000000000'), 'not-found');
  assert.equal(calls.length, 0);
  assert.equal(await service.openChat(asks[0].key), 'opened');
  assert.deepEqual(calls, [['bot', 'chats', 'open', 'raw-chat:12', '--bot=Alpha', '--focus', '--json']]);
});

test('the routes need the signed-in owner on the PC and never store what a bot wrote', async () => {
  const dir = await createSuiteTempDir('oabc-bot-work-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  const server = createServerV2(store, { cliRunner: fakeOrca({ Alpha: [ASK] }) });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = { 'content-type': 'application/json' };
  assert.equal((await fetch(`${base}/api/oabc/bot-work`)).status, 401);
  const setup = await fetch(`${base}/api/setup`, { method: 'POST', headers: json, body: JSON.stringify({ password: 'made-up-owner-pass' }) });
  const cookie = String(setup.headers.get('set-cookie')).split(';')[0];
  const response = await fetch(`${base}/api/oabc/bot-work`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.match(body, /Which colour\?/);
  assert.doesNotMatch(body, /raw-(bot|chat)/);
  const key = JSON.parse(body).asks[0].key as string;
  const open = (value: unknown) => fetch(`${base}/api/oabc/bot-work/open`, {
    method: 'POST', headers: { ...json, cookie }, body: JSON.stringify({ key: value }),
  });
  assert.equal((await open(key)).status, 200);
  assert.equal((await open('raw-chat:12')).status, 400);
  assert.equal((await open('ask_0000000000000000')).status, 404);
  for (const file of ['settings.json', 'audit.log']) {
    const saved = await readFile(`${dir}/${file}`, 'utf8').catch(() => '');
    assert.doesNotMatch(saved, /colour/, file);
  }
});

test('a phone gets names, states and counts, and nothing a bot wrote', async () => {
  const snapshot = await new OabcBotWorkService(fakeOrca({ Alpha: [ASK, WORK], Beta: [WORK] })).readSnapshot(named);
  const summary = phoneSummary(snapshot, true);
  assert.deepEqual(Object.keys(summary).sort(), ['bots', 'observedAt', 'pending', 'schemaVersion', 'state', 'truncated', 'waiting']);
  for (const bot of summary.bots) assert.deepEqual(Object.keys(bot).sort(), ['name', 'status', 'waiting']);
  assert.equal(summary.waiting, 1);
  assert.equal(summary.bots.find((bot) => bot.name === 'Alpha')?.waiting, 1);
  assert.doesNotMatch(JSON.stringify({ ...summary, observedAt: null }), /colour|icon|Blue|Calm|ask_|raw-|"12"|:12\b/);
  const hidden = phoneSummary(snapshot, false);
  assert.ok(hidden.bots.every((bot) => bot.name === null));
  assert.doesNotMatch(JSON.stringify(hidden), /Alpha|Beta|Gamma/);
  const opaque = await new OabcBotWorkService(fakeOrca({ Alpha: [ASK] })).readSnapshot({});
  assert.ok(phoneSummary(opaque, true).bots.every((bot) => bot.name === null), 'an opaque label is not a name');
});

test('when Orca closes, the last good answer stays with its own time, and a phone still gets no text', async () => {
  let now = T0;
  let open = true;
  const orca = fakeOrca({ Alpha: [ASK, WORK], Beta: [WORK] });
  const service = new OabcBotWorkService((async (...args: Parameters<CliRunner>) => {
    if (!open) throw Object.assign(new Error('closed'), { code: 'ENOENT' });
    return orca(...args);
  }) as CliRunner, () => now);
  const before = await service.readSnapshot({ ...named, fresh: true });
  assert.equal(before.last, undefined);
  open = false;
  now += 60 * 60_000;
  const after = await service.readSnapshot({ ...named, fresh: true });
  assert.equal(after.state, 'unavailable');
  assert.deepEqual(after.bots, []);
  assert.equal(after.last?.observedAt, before.observedAt);
  assert.deepEqual(after.last?.bots, before.bots);
  assert.deepEqual(after.last?.asks, before.asks.map((ask) => ({ ...ask, canOpen: false })));
  const summary = phoneSummary(after, true);
  assert.equal(summary.waiting, 0);
  assert.equal(summary.last?.waiting, 1);
  for (const bot of summary.last?.bots ?? []) assert.deepEqual(Object.keys(bot).sort(), ['name', 'status', 'waiting']);
  assert.doesNotMatch(JSON.stringify(summary.last?.bots), /colour|icon|Blue|Calm|ask_|raw-/);
  open = true;
  now += 60_000;
  assert.equal((await service.readSnapshot({ ...named, fresh: true })).last, undefined);
  open = false;
  assert.equal((await new OabcBotWorkService(async () => { throw new Error('closed'); }).readSnapshot(named)).last, undefined, 'nothing read yet');
});

test('the phone route: names for a paired device only, nothing signed out, the rest stays on the PC', async () => {
  const dir = await createSuiteTempDir('oabc-phone-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  const server = createServerV2(store, { cliRunner: fakeOrca({ Alpha: [ASK] }) });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const cookieOf = (response: Response) => String(response.headers.get('set-cookie')).split(';')[0];
  const password = 'made-up-owner-pass';
  const pc = cookieOf(await post('/api/setup', { password }));
  const proxy = {
    'x-forwarded-host': 'test-node.example.ts.net', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.30',
  };
  const { remoteAccess } = await store.getSettings();
  await store.saveSettings({
    remoteAccess: { ...remoteAccess, mode: 'tailscale-funnel', tailscaleFunnel: { url: 'https://test-node.example.ts.net' } },
  });
  const { code } = await (await post('/api/pairing/create', {}, { cookie: pc })).json() as { code: string };
  const paired = cookieOf(await post('/api/pairing/redeem', { code, deviceName: 'Test phone' }, proxy));
  const typed = cookieOf(await post('/api/login', { password }, proxy));
  const read = (path: string, cookie: string, far = true) => fetch(base + path, { headers: { ...(far ? proxy : {}), ...(cookie ? { cookie } : {}) } });
  const until = async (cookie: string, far = true) => {
    for (let tries = 0; ; tries += 1) {
      const response = await read('/api/phone-summary', cookie, far);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const text = await response.text();
      assert.doesNotMatch(text, /colour|Blue|raw-|ask_/);
      const body = JSON.parse(text);
      if (!body.pending || tries > 50) return body;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  assert.equal((await read('/api/phone-summary', '')).status, 401);
  const phone = await until(paired);
  assert.equal(phone.waiting, 1);
  assert.ok(phone.bots.some((bot: { name: string }) => bot.name === 'Alpha'));
  const stranger = await until(typed);
  assert.equal(stranger.waiting, 1);
  assert.ok(stranger.bots.every((bot: { name: unknown }) => bot.name === null));
  assert.ok((await until(pc, false)).bots.some((bot: { name: string }) => bot.name === 'Alpha'));
  for (const path of ['bot-work', 'names', 'projects', 'reports', 'snapshot']) {
    assert.equal((await read(`/api/oabc/${path}`, paired)).status, 403, path);
  }
});

test('the new page loads only its own files', async () => {
  const page = await readFile('public/next.html', 'utf8');
  const sources = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(sources.includes('/next/app.js') && sources.includes('/next/style.css'));
  for (const source of sources) assert.match(source, /^(\/(next|assets)\/|\/components\/(?:profile-editor-state|qr-svg)\.js$|\/favicon\.ico$|#)/, source);
  assert.doesNotMatch(page, /<script(?![^>]*\bsrc=)/, 'the CSP blocks inline script');
  for (const file of ['app.js', 'art.js', 'door.js', 'edit.js', 'find.js', 'kit.js', 'lang.js', 'logo.js', 'projects.js', 'settings.js', 'style.css', 'team.js']) {
    assert.doesNotMatch(await readFile(`public/next/${file}`, 'utf8'), /https?:\/\/(?!www\.w3\.org\/)/, `${file} calls nothing outside`);
  }
  const old = await readFile('public/index.html', 'utf8');
  assert.match(old, /<a class="oabc-new-page" href="\/">/, 'the old page links back');
});

test('/ is the new page and the old page stays at /index.html', async () => {
  const dir = await createSuiteTempDir('oabc-root-');
  dirs.push(dir);
  const store = new Store(dir);
  await store.init();
  const server = createServerV2(store, { cliRunner: fakeOrca({}) });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const text = async (path: string) => (await fetch(base + path)).text();
  assert.equal(await text('/'), await readFile('public/next.html', 'utf8'));
  assert.equal(await text('/next.html'), await text('/'));
  assert.equal(await text('/index.html'), await readFile('public/index.html', 'utf8'));
});

test('every Thai text on the new page has an English one with the same values', async () => {
  const lang = await readFile('public/next/lang.js', 'utf8');
  const quoted = (text: string) => JSON.parse(text) as string;
  const english = new Map([...lang.matchAll(/^  ("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*"),$/gm)].map((match) => [quoted(match[1]), quoted(match[2])]));
  assert.ok(english.size > 600);
  const values = (text: string) => [...new Set([...text.matchAll(/\{(\d)/g)].map((match) => match[1]))].sort();
  for (const [thai, text] of english) {
    assert.doesNotMatch(text, /[\u0e00-\u0e7f]/, thai);
    assert.deepEqual(values(text), values(thai), thai);
  }
  for (const file of ['app.js', 'door.js', 'edit.js', 'find.js', 'projects.js', 'settings.js', 'team.js']) {
    const source = await readFile(`public/next/${file}`, 'utf8');
    const keys = [...source.matchAll(/\btr(?:\.all)?\('((?:[^'\\]|\\.)*)'/g)].map((match) => match[1].replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'));
    for (const key of keys) assert.ok(english.has(key), `${file}: ${key}`);
    // Thai outside tr('...') would stay Thai on the English page. Comments, the server's own words and a font probe are fine.
    const rest = source.replace(/\btr(?:\.all)?\('(?:[^'\\]|\\.)*'/g, '').replace(/\/\*.*?\*\//g, '').replace(/^\s*\/\/.*$|\s\/\/ .*$/gm, '')
      .replace(/\.includes\('[^']*'\)/g, '').replace(/\/\[ก-๙\]\//g, '').replace("'กA'", '');
    assert.doesNotMatch(rest, /[\u0e00-\u0e7f]/, file);
  }
});

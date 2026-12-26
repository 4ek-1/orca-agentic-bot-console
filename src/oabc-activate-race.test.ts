import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Store, defaultProfile } from './store';
import { saveProfileForFixture } from './store-test-support';
import { createServerV2 } from './server-v2';
import { installStoreWriteBarrier, isBasename, waitForStoreBarrier } from './item319-test-support';

// P3 fix round 14 (C), item 278: the legacy console is a real browser module.
// These tests evaluate public/app.js in a VM sandbox with a controllable fetch
// so a save response can resolve exactly between the click on "Use this
// profile" and the /api/active request. No server and no data dir are used.

const projectRoot = path.resolve(__dirname, '..');
const appJs = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function jsonResponse(body: unknown, status = 200): any {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  };
}

function profile(id: string, name: string): any {
  return { schemaVersion: 2, id, name, departments: {}, blocked: [], savedAt: '2026-12-10T00:00:00.000Z', revision: `rev-${id}` };
}

function loadApp(fetchImpl: (url: string, init: any) => any): any {
  return loadAppWithSandbox(fetchImpl).App;
}

function loadAppWithSandbox(fetchImpl: (url: string, init: any) => any): { App: any; sandbox: any } {
  const storage = {
    store: {} as Record<string, string>,
    getItem(key: string) { return this.store[key] ?? null; },
    setItem(key: string, value: string) { this.store[key] = String(value); },
    removeItem(key: string) { delete this.store[key]; },
  };
  const documentStub: any = {
    readyState: 'loading',
    addEventListener() {},
    removeEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return { style: {}, setAttribute() {}, appendChild() {}, classList: { add() {}, remove() {} } }; },
    body: { style: {}, appendChild() {} },
  };
  const sandbox: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: fetchImpl,
    localStorage: storage,
    navigator: { userAgent: 'test' },
    location: { reload() {} },
    document: documentStub,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'profile-editor-state.js'), 'utf8'), sandbox, { filename: 'profile-editor-state.js' });
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'render-gate.js'), 'utf8'), sandbox, { filename: 'render-gate.js' });
  vm.runInNewContext(appJs, sandbox, { filename: 'app.js' });
  const App = sandbox.OrcaApp;
  assert.ok(App, 'public/app.js must expose OrcaApp');
  App.authenticated = true;
  App.isLoopbackDirect = true;
  App.lang = 'en';
  App.tab = 'profile';
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.auth = { hasPassword: true, isLoopbackDirect: true };
  App.health = {};
  App.warnings = [];
  App.unsavedIds = new Set();
  App.dirty = false;
  App.options = { optionsByProvider: {}, departments: {} };
  App.config = { version: 1, hidden: [], overrides: {}, custom: [] };
  App.deptRecords = [];
  App.deptBots = {};
  App.state = {
    profiles: [],
    activeId: null,
    activeRevision: 'rev-active-initial',
    options: App.options,
    settings: { auth: { requirePasswordOnPc: true } },
    optionsError: '',
  };
  return { App, sandbox };
}

// The editor switched to the pure reducer. These adapter-level tests keep the
// original P3-14C intent (one user action, one correctly proven request) while
// the old queue/lineage internals are gone.

function seedEditor(App: any, sandbox: any, profiles: any[], selection: any, openId?: string): any {
  const API = sandbox.OrcaProfileEditorState;
  let state = API.createState({ language: 'en' });
  state = API.transition(state, { type: 'reloadStart' }).state;
  const reload = state.reload.pending;
  state = API.transition(state, {
    type: 'reloadSuccess',
    requestId: reload.requestId,
    targetKey: reload.key,
    profiles: profiles.map((item) => ({ id: item.id, label: item.name, profile: item, revision: item.revision })),
    selection,
    valid: true,
  }).state;
  if (openId && API.view(state).profileId !== openId) {
    const target = profiles.filter((item) => item.id === openId)[0];
    state = API.transition(state, {
      type: 'switchBack',
      profileId: target.id,
      profile: target,
      revision: target.revision,
    }).state;
  }
  App.editor = state;
  App.profile = API.view(state).draft;
  App.state.profiles = profiles.slice();
  return state;
}

function viewOf(App: any, sandbox: any): any {
  return sandbox.OrcaProfileEditorState.view(App.editor);
}

const activation = (id: string, revision: string) => ({ known: true, activeId: id, activeLabel: id, revision });

test('P3-14C: a clean Activate sends only the clicked id and the versions the user saw', async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const { App, sandbox } = loadAppWithSandbox(async (url: string, init: any) => {
    calls.push({ url, init });
    if (url === '/api/active') return jsonResponse({ ok: true, activeRevision: 'rev-selection-committed' });
    throw new Error('unexpected fetch ' + url);
  });
  const target = profile('p1', 'Review A');
  seedEditor(App, sandbox, [target], activation('p1', 'rev-selection-seen'), 'p1');
  await App.activateProfile();
  await tick();
  const posts = calls.filter((call) => call.url === '/api/active');
  assert.equal(posts.length, 1, 'exactly one Activate request');
  const body = JSON.parse(posts[0].init.body);
  assert.equal(body.id, 'p1');
  assert.equal(body.expectedRevision, 'rev-p1');
  assert.equal(body.expectedActiveRevision, 'rev-selection-seen');
  assert.equal(calls.filter((call) => call.url === '/api/profiles').length, 0, 'Activate never saves');
  assert.equal(viewOf(App, sandbox).selection.revision, 'rev-selection-committed');
});

test('P3-14C fix2: a dirty Activate sends nothing and keeps the unsaved draft', async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const { App, sandbox } = loadAppWithSandbox(async (url: string, init: any) => {
    calls.push({ url, init });
    if (url.indexOf('/api/warnings') === 0) return jsonResponse({ warnings: [] });
    throw new Error('unexpected fetch ' + url);
  });
  seedEditor(App, sandbox, [profile('p1', 'Review A')], activation('p1', 'rev-selection-seen'), 'p1');
  App.profile = { ...App.profile, name: 'Draft A' };
  App.touch();
  await App.activateProfile();
  await tick();
  assert.equal(calls.length, 0, 'a dirty Activate sends no request at all');
  assert.equal(App.profile.name, 'Draft A', 'the unsaved draft survives');
  assert.equal(viewOf(App, sandbox).status.unsaved, true);
  assert.ok(App.renderProfileView().includes('Save your changes first'), 'the save-first answer is rendered');
});

test('P3-14C: a held Save blocks a second press with BUSY and sends one write', async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const gate = deferred<any>();
  const { App, sandbox } = loadAppWithSandbox(async (url: string, init: any) => {
    calls.push({ url, init });
    if (url === '/api/profiles') return gate.promise;
    if (url.indexOf('/api/warnings') === 0) return jsonResponse({ warnings: [] });
    throw new Error('unexpected fetch ' + url);
  });
  seedEditor(App, sandbox, [profile('p1', 'Review A')], activation('p1', 'rev-selection-seen'), 'p1');
  const first = App.saveProfile();
  await tick();
  await App.saveProfile();
  await tick();
  assert.equal(calls.filter((call) => call.url === '/api/profiles').length, 1, 'the second press sends no write');
  assert.ok(App.renderProfileView().includes('Wait for the current action to finish'), 'the second press answers BUSY');
  gate.resolve(jsonResponse({ profile: { ...profile('p1', 'Review A'), schemaVersion: 2 }, revision: 'rev-saved' }));
  await first;
  await tick();
  assert.equal(viewOf(App, sandbox).pendingWrite, null);
  assert.equal(App.editorMessage && App.editorMessage.id, 'SAVED');
});

test('P3-14C: a late save response for another profile never replaces the profile being edited', async () => {
  const gates: Array<any> = [];
  const { App, sandbox } = loadAppWithSandbox(async (url: string, init: any) => {
    if (url === '/api/profiles') {
      const gate = deferred<any>();
      gates.push(gate);
      return gate.promise;
    }
    if (url.indexOf('/api/warnings') === 0) return jsonResponse({ warnings: [] });
    throw new Error('unexpected fetch ' + url);
  });
  const a = profile('p1', 'Review A');
  const b = profile('p2', 'Review B');
  seedEditor(App, sandbox, [a, b], activation('p1', 'rev-selection-seen'), 'p1');
  const saving = App.saveProfile();
  await tick();
  App.switchProfile('p2');
  await tick();
  assert.equal(App.profile.id, 'p2');
  App.profile = { ...App.profile, name: 'B edited during the save' };
  App.touch();
  gates[0].resolve(jsonResponse({ profile: { ...a, schemaVersion: 2, name: 'A saved' }, revision: 'rev-a2' }));
  await saving;
  await tick();
  assert.equal(App.profile.id, 'p2', 'the other editor still owns the form');
  assert.equal(App.profile.name, 'B edited during the save', 'the newer edit survives');
  assert.equal(viewOf(App, sandbox).records.some((record: any) => record.profileId === 'p1' && record.baseState === 'C'), true,
    'the off-screen save settles on its own record');
});

test('P3-14C fix1: a save response keeps edits made after the press and reports SAVED_MORE', async () => {
  const gate = deferred<any>();
  const { App, sandbox } = loadAppWithSandbox(async (url: string, init: any) => {
    if (url === '/api/profiles') return gate.promise;
    if (url.indexOf('/api/warnings') === 0) return jsonResponse({ warnings: [] });
    throw new Error('unexpected fetch ' + url);
  });
  seedEditor(App, sandbox, [profile('p1', 'Review A')], activation('p1', 'rev-selection-seen'), 'p1');
  const saving = App.saveProfile();
  await tick();
  App.profile = { ...App.profile, name: 'Typed while saving' };
  App.touch();
  gate.resolve(jsonResponse({ profile: { ...profile('p1', 'Review A'), schemaVersion: 2, name: 'Saved copy' }, revision: 'rev-saved' }));
  await saving;
  await tick();
  assert.equal(App.profile.name, 'Typed while saving', 'the newer draft is not replaced');
  assert.equal(viewOf(App, sandbox).base.revision, 'rev-saved', 'the returned base is installed');
  assert.equal(App.editorMessage && App.editorMessage.id, 'SAVED_MORE');
});

test('OABC W2: API Activate and thresholds settings writes serialize in both orders', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-console-319-race-'));
  let server: ReturnType<typeof createServerV2> | null = null;
  try {
    const store = new Store(dir);
    await store.init();
    const optionsPath = path.join(dir, 'options.json');
    await fs.promises.writeFile(optionsPath, JSON.stringify({
      optionsByProvider: {
        claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] },
      },
      departments: {},
    }));
    const thresholds1 = path.join(dir, 'thresholds-1.json');
    const thresholds2 = path.join(dir, 'thresholds-2.json');
    await store.saveSettings({ optionsPath, sundayThresholdsPath: thresholds1, coordinatorProvider: 'claude' });
    const savedA = await saveProfileForFixture(store, defaultProfile('Race A', {}));
    const savedB = await saveProfileForFixture(store, defaultProfile('Race B', {}));
    await store.setActive(savedA);
    server = createServerV2(store, {
      publicDir: path.resolve('public'),
      cliRunner: async () => ({ stdout: '', stderr: '' }),
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const postJson = (route: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const password = 'correct-horse-battery';
    const setup = await postJson('/api/setup', { password });
    assert.equal(setup.status, 200);
    const cookie = (setup.headers.get('set-cookie') || '').split(';')[0];

    // Order 1: Activate (profile queue) holds the barrier while settings waits.
    const activateB = {
      id: savedB.id,
      expectedRevision: await store.profileRevisionFor(savedB.id),
      expectedActiveRevision: await store.activeRevision(),
    };
    const activateFirst = installStoreWriteBarrier(store, (file) => isBasename(file, 'active-profile.json'));
    let activated: Response;
    let settings: Response;
    try {
      const activatedPromise = postJson('/api/active', activateB, { cookie });
      await waitForStoreBarrier(activateFirst.reached, 'Activate write barrier');
      const settingsPromise = postJson('/api/settings', { sundayThresholdsPath: thresholds2, currentPassword: password }, { cookie });
      await waitForStoreBarrier(activateFirst.secondQueueEntry, 'settings queued behind Activate');
      assert.equal(await store.activeProfile().then((active) => active?.sources.sundayThresholdsPath), thresholds1,
        'settings has not written while Activate holds the queue');
      activateFirst.release();
      [activated, settings] = await Promise.all([activatedPromise, settingsPromise]);
    } finally {
      activateFirst.release();
      activateFirst.uninstall();
    }
    assert.equal(activated.status, 200);
    assert.equal(settings.status, 200);
    let active = await store.activeProfile();
    assert.equal(active?.id, savedB.id);
    assert.equal(active?.sources.sundayThresholdsPath, thresholds2);

    // Order 2: settings (profile then settings queue) holds the barrier while Activate waits.
    const activateA = {
      id: savedA.id,
      expectedRevision: await store.profileRevisionFor(savedA.id),
      expectedActiveRevision: await store.activeRevision(),
    };
    const settingsFirst = installStoreWriteBarrier(store, (file) => isBasename(file, 'settings.json'));
    let settingsAgain: Response;
    let activatedAgain: Response;
    try {
      const settingsPromise = postJson('/api/settings', { sundayThresholdsPath: thresholds1, currentPassword: password }, { cookie });
      await waitForStoreBarrier(settingsFirst.reached, 'settings write barrier');
      const activatedPromise = postJson('/api/active', activateA, { cookie });
      await waitForStoreBarrier(settingsFirst.secondQueueEntry, 'Activate queued behind settings');
      assert.equal(await store.activeProfile().then((active) => active?.id), savedB.id,
        'Activate has not written while settings holds the queue');
      settingsFirst.release();
      [settingsAgain, activatedAgain] = await Promise.all([settingsPromise, activatedPromise]);
    } finally {
      settingsFirst.release();
      settingsFirst.uninstall();
    }
    assert.equal(settingsAgain.status, 200);
    assert.equal(activatedAgain.status, 200);
    active = await store.activeProfile();
    assert.equal(active?.id, savedA.id);
    assert.equal(active?.sources.sundayThresholdsPath, thresholds1);
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-14C fix2: a form edit marks the reducer draft dirty synchronously', async () => {
  const { App, sandbox } = loadAppWithSandbox(async (url: string) => {
    if (url.indexOf('/api/warnings') === 0) return jsonResponse({ warnings: [] });
    throw new Error('unexpected fetch ' + url);
  });
  seedEditor(App, sandbox, [profile('p1', 'Review A')], activation('p1', 'rev-selection-seen'), 'p1');
  assert.equal(viewOf(App, sandbox).status.unsaved, false);
  App.profile = { ...App.profile, name: 'Typing now' };
  App.touch();
  assert.equal(viewOf(App, sandbox).status.unsaved, true);
  assert.equal(viewOf(App, sandbox).baseState, 'D');
  assert.equal(viewOf(App, sandbox).editCount, 1);
});

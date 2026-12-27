import { after, before, test } from 'node:test';
import { createSuiteTempDir } from './test-temp-dirs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Store } from './store';
import { startServerV2 } from './server-v2';
import { OABC_FEATURE_FLAGS, defaultFeatureFlags } from './oabc-feature-flags';
import {
  createFileSettingsRepository,
  createSettingsToolsService,
  defaultLocalSettings,
  systemSettingsClock,
  type LocalSettingsV2,
  type SettingsAuthorizationContext,
} from './oabc-settings-tools';

interface OabcUi {
  FIXTURE_URL: string;
  NAV: Array<{ id: string; labelKey: string; legacyTab: string }>;
  PALETTE: Array<{ id: string; page: string; tab: string }>;
  actionPolicy(): {
    openInOrca: { externalNavigation: boolean; itemDeepLink: boolean; mode: string };
    copyItemNumber: { enabled: boolean; clipboard: boolean; textareaFallback: boolean };
    answerInApp: { enabled: boolean; reason: string; writes: boolean };
  };
  validateHomeFixture(raw: unknown): { ok: boolean; reason?: string };
  createHomeView(raw: unknown, lang: string): { ok: boolean; reason?: string; model?: { stale: boolean } };
  renderHome(model: unknown): string;
  renderReadOnlyPage(
    id: string,
    lang: string,
    selectedProjectId?: string,
    selectedBotId?: string,
    selectedBotTab?: string,
    helpFields?: Record<string, boolean>,
    historyState?: Record<string, unknown>,
  ): string;
  navPage(id: string): { id: string; labelKey: string; legacyTab: string };
  navState(activeId: string, lang: string): Array<{ id: string; current: boolean }>;
  utf8ByteLength(value: unknown): number;
  measureHelpIssueUrl(url: unknown): {
    ok: boolean;
    reason?: string;
    urlBytes?: number;
    maxBytes?: number;
    withinLimit?: boolean;
    fallback?: string[];
  };
  helpIssuePreviewView(issuePreview: unknown, lang: string): {
    preview: unknown;
    url: string;
    bytesText: string;
    fallbackHidden: boolean;
  };
  emitGenericNotificationPreview(
    type: string,
    resourceId: string,
    transitionId: string,
    seen: Set<string>,
    lang: string,
  ): { title: string; body: string } | null;
}

const projectRoot = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);
const ui = localRequire(path.join(projectRoot, 'public', 'oabc.js')) as OabcUi;
const indexHtml = fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8');
const oabcJs = fs.readFileSync(path.join(projectRoot, 'public', 'oabc.js'), 'utf8');

const SETUP_PASSWORD = 'Chunk-19-Temporary-DataDir-8841';
const OWNER_CONTEXT: SettingsAuthorizationContext = Object.freeze({
  ownerPc: true,
  sessionId: 'chunk-19-session',
  host: '127.0.0.1:0',
  machineId: 'chunk-19-machine',
});

const temporaryRoots: string[] = [];
let dataDir = '';
let server: Server | undefined;
let baseUrl = '';
let sessionCookie = '';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cookieFrom(response: Response): string {
  const headers = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') || ''];
  return headers[0].split(';', 1)[0];
}

async function closeServer(): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
}

function settingsWith(overrides: { theme?: 'system' | 'light' | 'dark'; language?: 'en' | 'th' }): LocalSettingsV2 {
  const base = defaultLocalSettings();
  return {
    ...base,
    general: { ...base.general, ...overrides },
  };
}

before(async () => {
  dataDir = await createSuiteTempDir('oabc-chunk19-e2e-');
  temporaryRoots.push(dataDir);
  assert.equal(path.resolve(dataDir).startsWith(path.resolve(os.tmpdir())), true, 'DATA_DIR must stay in the OS temp root');

  const store = new Store(dataDir);
  await store.init();
  const started = await startServerV2(store, { port: 0, publicDir: path.join(projectRoot, 'public') });
  server = started.server;
  baseUrl = `http://${started.host}:${started.port}`;

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200, 'temporary DATA_DIR server must report healthy before setup');

  const setup = await fetch(`${baseUrl}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: SETUP_PASSWORD }),
  });
  assert.equal(setup.status, 200, 'fresh temporary DATA_DIR setup must succeed');
  sessionCookie = cookieFrom(setup);
  assert.match(sessionCookie, /^orca_session=/, 'setup must return a session cookie');
});

after(async () => {
  await closeServer();
  await Promise.all(temporaryRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test('temporary DATA_DIR startup serves health, shell, fixtures and static assets on loopback only', async () => {
  const address = server?.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(address.address, '127.0.0.1', 'the server must bind loopback only');

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json() as { ok: boolean; bindHost: string; port: number };
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.bindHost, '127.0.0.1');
  assert.equal(healthBody.port, (server?.address() as { port: number }).port);

  const first = await fetch(`${baseUrl}/`, { headers: { cookie: sessionCookie } });
  assert.equal(first.status, 200);
  assert.match(await first.text(), /src="\/next\/app\.js/, 'the new page is the first page');
  const page = await fetch(`${baseUrl}/index.html`, { headers: { cookie: sessionCookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="oabcSurface"/, 'OABC shell must be served');
  assert.match(html, /id="legacySurface"/, 'legacy console must remain reachable');

  const assets = [
    ['/oabc.js', 'javascript'],
    ['/oabc.css', 'text/css'],
    ['/oabc-home-preview.json', 'application/json'],
  ] as const;
  for (const [asset, contentType] of assets) {
    const response = await fetch(`${baseUrl}${asset}`);
    assert.equal(response.status, 200, asset);
    assert.match(response.headers.get('content-type') || '', new RegExp(contentType), asset);
  }

  const files = fs.readdirSync(dataDir).sort();
  assert.ok(files.includes('settings.json'), 'temporary DATA_DIR stores settings locally');
  assert.equal(files.includes('devices.json'), false, 'a fresh temp DATA_DIR starts without paired devices');
});

test('every OABC view stays navigable and read-only with P2 capabilities OFF', async () => {
  const navIds = ui.NAV.map((entry) => entry.id);
  assert.deepEqual(navIds, ['home', 'projects', 'bots', 'tools', 'history', 'settings', 'help']);
  for (const id of navIds) {
    assert.match(indexHtml, new RegExp(`data-page="${id}"`), `shell navigation links ${id}`);
  }
  assert.deepEqual(ui.navState('home', 'en').filter((entry) => entry.current).map((entry) => entry.id), ['home']);

  const fixture = await (await fetch(`${baseUrl}/oabc-home-preview.json`)).json();
  const home = ui.createHomeView(fixture, 'en');
  assert.equal(home.ok, true);
  const homeHtml = ui.renderHome(home.model);
  assert.match(homeHtml, /Home/);
  assert.doesNotMatch(homeHtml, /href=/, 'Home has no external or deep links');

  const surfaces: Array<{ id: string; marker: RegExp }> = [
    { id: 'projects', marker: /Local projects/ },
    { id: 'bots', marker: /Orca inventory · 3 local bots/ },
    { id: 'tools', marker: /Live local workspaces on this PC/ },
    { id: 'history', marker: /History/ },
    { id: 'settings', marker: /data-settings-category="general"/ },
    { id: 'help', marker: /Validated issue draft preview/ },
  ];
  for (const surface of surfaces) {
    const rendered = ui.renderReadOnlyPage(surface.id, 'en');
    assert.match(rendered, surface.marker, `${surface.id} surface renders`);
    assert.doesNotMatch(rendered, /<a\b/i, `${surface.id} stays link-free in P2`);
    assert.doesNotMatch(rendered, /href\s*=/i, `${surface.id} has no href`);
  }

  const backupTab = ui.renderReadOnlyPage('bots', 'en', undefined, 'juniper', 'backup');
  assert.match(backupTab, /data-restore-coming-soon="disabled"/);
  assert.match(backupTab, /<button[^>]*disabled[^>]*aria-disabled="true"[^>]*>Restore · Coming soon<\/button>/);
  assert.doesNotMatch(backupTab, /data-action="[^"]*restore/i);
  assert.doesNotMatch(backupTab, /<a\b|href\s*=/i);

  const policy = ui.actionPolicy();
  assert.deepEqual(policy.openInOrca, { externalNavigation: false, itemDeepLink: false, mode: 'manual-guidance' });
  assert.equal(policy.answerInApp.enabled, false);
  assert.equal(policy.answerInApp.writes, false);
  assert.deepEqual(defaultFeatureFlags().enabledWriteFlags(), []);
  assert.equal(OABC_FEATURE_FLAGS.backupRestore.defaultValue, false);

  // Setup stays a native/legacy PC surface in the shell; it is never replaced by an OABC write page.
  assert.match(indexHtml, /id="auth"/);
  assert.match(indexHtml, /id="setupPcNoPasswordRow"/);
  assert.match(indexHtml, /id="passwordForm"/);
});

test('setup skip keeps existing credentials and never replaces the temporary DATA_DIR password', async () => {
  const stateBefore = await (await fetch(`${baseUrl}/api/auth-state`)).json() as Record<string, unknown>;
  assert.equal(stateBefore.needsSetup, false);
  assert.equal(stateBefore.hasPassword, true);

  const secondSetup = await fetch(`${baseUrl}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'Should-Not-Replace-8841' }),
  });
  assert.equal(secondSetup.status, 409, 'setup is skipped when a password already exists');

  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: SETUP_PASSWORD }),
  });
  assert.equal(login.status, 200, 'the original temporary password remains usable');
  assert.match(cookieFrom(login), /^orca_session=/);

  const rejected = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'Should-Not-Replace-8841' }),
  });
  assert.equal(rejected.status, 401, 'the skipped setup password must never become valid');

  const authenticated = await (await fetch(`${baseUrl}/api/auth-state`, { headers: { cookie: sessionCookie } })).json() as Record<string, unknown>;
  assert.equal(authenticated.authenticated, true);
  assert.equal(authenticated.needsSetup, false);
});

test('two editors hit REVISION_CONFLICT and must explicitly reload or merge', async () => {
  const dir = await createSuiteTempDir('oabc-chunk19-cas-');
  temporaryRoots.push(dir);
  const service = createSettingsToolsService({
    authorization: {
      authorize(input) {
        return input.context.ownerPc === true
          ? { ok: true, actorId: 'chunk-19-owner' }
          : { ok: false, reason: 'not-owner-pc' };
      },
    },
    orcaCapability: {
      issue: () => null,
      check: () => false,
    },
    orcaSource: { read: async () => ({}) },
    repository: createFileSettingsRepository(dir),
    clock: systemSettingsClock,
    events: { publish() {} },
  });

  const editorA = await service.saveSettings({
    context: OWNER_CONTEXT,
    expectedRevision: 0,
    settings: settingsWith({ theme: 'dark' }),
  });
  assert.equal(editorA.ok, true);
  if (!editorA.ok) return;
  assert.equal(editorA.revision, 1);

  const editorB = await service.saveSettings({
    context: OWNER_CONTEXT,
    expectedRevision: 0,
    settings: settingsWith({ theme: 'light', language: 'th' }),
  });
  assert.equal(editorB.ok, false);
  if (editorB.ok) return;
  assert.equal(editorB.code, 'REVISION_CONFLICT');
  assert.equal(editorB.currentRevision, 1);
  assert.equal(editorB.conflict?.baseRevision, 0);
  assert.equal(editorB.conflict?.currentRevision, 1);
  assert.deepEqual(editorB.conflict?.allowedActions, ['reload', 'merge']);
  assert.equal(editorB.conflict?.resolution, 'required');
  assert.equal(editorB.conflict?.currentSettings.general.theme, 'dark');

  const fileAfterConflict = JSON.parse(await readFile(path.join(dir, 'settings-tools.json'), 'utf8')) as Record<string, any>;
  assert.equal(fileAfterConflict.revision, 1, 'a stale save must not overwrite the newer file');
  assert.equal(fileAfterConflict.settings.general.theme, 'dark');

  const reload = await service.saveSettings({
    context: OWNER_CONTEXT,
    expectedRevision: 0,
    settings: settingsWith({ theme: 'light', language: 'th' }),
    conflictAction: 'reload',
  });
  assert.equal(reload.ok, false);
  if (!reload.ok) {
    assert.equal(reload.code, 'REVISION_CONFLICT');
    assert.equal(reload.conflict?.resolution, 'reload');
  }
  const fileAfterReload = JSON.parse(await readFile(path.join(dir, 'settings-tools.json'), 'utf8')) as Record<string, any>;
  assert.equal(fileAfterReload.revision, 1, 'explicit reload keeps the current file untouched');

  const merged = await service.saveSettings({
    context: OWNER_CONTEXT,
    expectedRevision: 0,
    settings: settingsWith({ theme: 'light', language: 'th' }),
    conflictAction: 'merge',
    dirtyPaths: ['general.language'],
  });
  assert.equal(merged.ok, true);
  if (!merged.ok) return;
  assert.equal(merged.revision, 2);
  assert.equal(merged.conflictResolved, 'merge');
  assert.equal(merged.settings.general.language, 'th');
  assert.equal(merged.settings.general.theme, 'dark');

  const fileAfterMerge = JSON.parse(await readFile(path.join(dir, 'settings-tools.json'), 'utf8')) as Record<string, any>;
  assert.equal(fileAfterMerge.revision, 2);
  assert.equal(fileAfterMerge.settings.general.theme, 'dark');
  assert.equal(fileAfterMerge.settings.general.language, 'th');
});

test('offline snapshots fall back to the last good items and stay read-only', async () => {
  const fixture = await (await fetch(`${baseUrl}/oabc-home-preview.json`)).json() as Record<string, any>;
  assert.equal(ui.validateHomeFixture(fixture).ok, true);

  const offline = clone(fixture);
  offline.state = 'offline';
  offline.source.offline = true;
  const view = ui.createHomeView(offline, 'en');
  assert.equal(view.ok, true);
  assert.equal(view.model?.stale, true);
  const html = ui.renderHome(view.model);
  assert.match(html, /Stale · /);
  assert.match(html, /Showing the last available items\./);
  assert.equal((html.match(/data-action="open-in-orca"/g) || []).length, 2, 'last-good items remain visible');
  assert.equal((html.match(/<button[^>]*disabled[^>]*data-action="answer-in-app"/g) || []).length, 2, 'offline answering stays disabled');
  assert.doesNotMatch(html, /href=/, 'offline Home adds no navigation');

  const corrupt = clone(fixture);
  corrupt.state = 'live';
  assert.deepEqual(ui.createHomeView(corrupt, 'en'), { ok: false, reason: 'fixture-state' });
});

test('notification previews are generic, deduplicated and never leak local resource tokens', async () => {
  const seen = new Set<string>();
  const first = ui.emitGenericNotificationPreview('backupFailure', 'chunk19-resource', 'failed-1', seen, 'en');
  assert.deepEqual(first, {
    title: 'Backup needs attention',
    body: 'A local backup event needs attention. Open OABC to review.',
  });
  assert.equal(ui.emitGenericNotificationPreview('backupFailure', 'chunk19-resource', 'failed-1', seen, 'en'), null);
  assert.deepEqual(
    ui.emitGenericNotificationPreview('backupFailure', 'chunk19-resource', 'failed-2', seen, 'en'),
    first,
    'a new transition still produces one preview',
  );
  assert.equal(ui.emitGenericNotificationPreview('unknownType', 'chunk19-resource', 'failed-1', seen, 'en'), null);
  assert.doesNotMatch(JSON.stringify(first), /chunk19-resource|failed-1|backup-job/);

  const settings = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'notifications' },
  });
  assert.match(settings, /data-action="preview-notification"/);
  assert.match(settings, /data-notification-type="backupFailure"/);
});

test('Help measures the exact 2,000-byte UTF-8 boundary and never navigates before confirmation', () => {
  const endpoint = 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new';
  const prefix = `${endpoint}?title=OABC%20issue%20report&body=`;
  const exact = `${prefix}${'a'.repeat(2000 - ui.utf8ByteLength(prefix))}`;
  const over = `${prefix}${'a'.repeat(2001 - ui.utf8ByteLength(prefix))}`;

  const exactMeasured = ui.measureHelpIssueUrl(exact);
  assert.equal(exactMeasured.ok, true);
  assert.equal(exactMeasured.urlBytes, 2000);
  assert.equal(exactMeasured.withinLimit, true);
  assert.deepEqual(exactMeasured.fallback, []);

  const overMeasured = ui.measureHelpIssueUrl(over);
  assert.equal(overMeasured.ok, true);
  assert.equal(overMeasured.urlBytes, 2001);
  assert.equal(overMeasured.withinLimit, false);
  assert.deepEqual(overMeasured.fallback, ['copy-redacted-draft', 'open-blank-issue']);

  const multibyte = `${prefix}${encodeURIComponent('กู้คืน')}`;
  const multibyteMeasured = ui.measureHelpIssueUrl(multibyte);
  assert.equal(multibyteMeasured.ok, true);
  assert.equal(multibyteMeasured.urlBytes, ui.utf8ByteLength(multibyte));
  assert.equal(ui.utf8ByteLength(encodeURIComponent('ก')), ui.utf8ByteLength('%E0%B8%81'));

  const overView = ui.helpIssuePreviewView(overMeasured, 'en');
  assert.equal(overView.fallbackHidden, false, 'over-limit previews expose the copy/blank-issue fallbacks');

  const help = ui.renderReadOnlyPage('help', 'en');
  assert.match(help, /Open GitHub · Unavailable/);
  assert.match(help, /External issue submission stays disabled in this build/);
  assert.equal(/<a\b/i.test(help), false, 'Help has no anchors');
  assert.equal(/href\s*=/i.test(help), false, 'Help has no href attributes');
  assert.equal(ui.actionPolicy().openInOrca.externalNavigation, false);
  assert.equal(/window\.open\s*\(/.test(oabcJs), false);
  assert.equal(/location\.assign|location\.href\s*=/.test(oabcJs), false);

  const apiPaths = Array.from(new Set(Array.from(oabcJs.matchAll(/'(\/api\/[^']+)'/g), (match) => match[1])));
  assert.deepEqual(apiPaths.sort(), ['/api/oabc/events', '/api/oabc/snapshot', '/api/remote-access', '/api/remote-access/mode']);
  assert.match(oabcJs, /new EventSourceCtor\(EVENTS_URL\)/, 'live refresh uses a bounded snapshot event stream');
  const externalLiterals = Array.from(new Set(Array.from(oabcJs.matchAll(/https?:\/\/[^'"\s]+/g), (match) => match[0]))).sort();
  assert.deepEqual(externalLiterals, [
    'https://github.com',
    'https://github.com/4ek-1/orca-agentic-bot-console/issues/new',
  ]);
});

test('E2E fixture writes stay inside the temporary DATA_DIR', async () => {
  const marker = path.join(dataDir, 'chunk19-marker.txt');
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, 'temporary fixture\n', 'utf8');
  assert.equal(await readFile(marker, 'utf8'), 'temporary fixture\n');

  const rootContents = fs.readdirSync(projectRoot).sort();
  assert.equal(rootContents.includes('chunk19-marker.txt'), false, 'test writes must not leak into the checkout');
  const dataFiles = fs.readdirSync(dataDir);
  assert.ok(dataFiles.includes('chunk19-marker.txt'));
  assert.ok(dataFiles.includes('settings.json'));
});

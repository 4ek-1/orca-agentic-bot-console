import { after, test } from 'node:test';
import { createSuiteTempDir, cleanupSuiteTempDir, cleanupSuiteTempDirs } from './test-temp-dirs';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { Store, hashPasswordAsync } from './store';
import { createNativeStagerConfig } from './native-stager-test-support';
import { startServerV2 } from './server-v2';
import { closeFixtureResources, stopTestChild, trackTestChild, type TestChildStopResult } from './test-child-processes-test-support';
import { getRemoteAccessStatus } from './adapters/remote-access';
import {
  createFakeRemoteAccessRunner,
  hasLiveInstallMarker,
  isLiveDataDir,
  isTestOrDevRuntime,
  LIVE_INSTALL_MARKER_FILE,
  remoteAccessProviderMode,
  resolveRemoteAccessCliRunner,
} from './remote-access';
import { OABC_FEATURE_FLAGS, defaultFeatureFlags, setOabcFeatureFlags } from './oabc-feature-flags';
import { defaultCliRunner, type CliRunner } from './adapters/orca-cli';
import { createBotTouchedPack } from './oabc-backup';
import { validateBackupFolder, type BackupProtectedRoots } from './oabc-backup-folder';
import { createOabcFreshCheckpoint } from './oabc-bot-recovery';
import { writeOabcMarker, type OabcSwapHelperRunner } from './oabc-bot-write';
import { withOabcJobLock } from './oabc-write';
import { seedRulesStore } from './oabc-rules-store';

interface OabcUi {
  FIXTURE_URL: string;
  SNAPSHOT_URL: string;
  EVENTS_URL: string;
  LIVE_FALLBACK_RETRY_MS: number;
  LIVE_FALLBACK_RETRY_LIMIT: number;
  LIVE_POLL_INTERVAL_MS: number;
  SSE_RECONNECT_BASE_MS: number;
  SSE_RECONNECT_MAX_MS: number;
  SSE_RECONNECT_ATTEMPT_LIMIT: number;
  SSE_RECONNECT_STABILITY_MS: number;
  THEME_STORAGE_KEY: string;
  LANG_STORAGE_KEY: string;
  I18N: Record<'en' | 'th', Record<string, string>>;
  NAV: Array<{ id: string; labelKey: string; icon: string; legacyTab: string }>;
  PALETTE: Array<{ id: string; labelKey: string; page: string; tab: string }>;
  t(lang: string, key: string, vars?: Record<string, unknown>): string;
  normalizeLang(value: unknown): 'en' | 'th';
  parseLanguagePreference(value: unknown): 'en' | 'th';
  parseThemePreference(value: unknown): 'system' | 'light' | 'dark';
  nextTheme(value: unknown): 'system' | 'light' | 'dark';
  resolveTheme(value: unknown, systemPrefersDark: boolean): 'light' | 'dark';
  validateHomeFixture(raw: unknown): { ok: boolean; reason?: string };
  createHomeView(raw: unknown, lang: string): { ok: boolean; reason?: string; model?: any };
  createLiveSnapshotView(raw: unknown, lang: string, stale?: boolean): { ok: boolean; reason?: string; revision?: number; home?: any; projects?: any[]; bots?: any[]; history?: any[] };
  shouldApplyRevision(current: number, next: number): boolean;
  init(doc: any, win: any): void;
  formatItemNumber(value: unknown): string;
  actionPolicy(): {
    openInOrca: { externalNavigation: boolean; itemDeepLink: boolean; mode: string };
    copyItemNumber: { enabled: boolean; clipboard: boolean; textareaFallback: boolean };
    answerInApp: { enabled: boolean; reason: string; writes: boolean };
  };
  buildLiveHomeModel(snapshot: unknown, lang: string, stale?: boolean): any;
  renderHome(model: any): string;
  renderComingPage(id: string, lang: string): string;
  renderReadOnlyPage(id: string, lang: string, selectedProjectId?: string, selectedBotId?: string, selectedBotTab?: string, helpFields?: Record<string, boolean>, historyState?: any): string;
  buildHelpDraft(fields: Record<string, unknown>, options?: { lang?: string; appVersion?: string }): { ok: boolean; reason?: string; payload?: { title: string; body: string } };
  validateHelpDraft(payload: unknown): boolean;
  utf8ByteLength(value: unknown): number;
  measureHelpIssueUrl(url: unknown): { ok: boolean; reason?: string; urlBytes?: number; maxBytes?: number; withinLimit?: boolean; fallback?: string[] };
  buildHelpIssuePreview(payload: unknown): { ok: boolean; reason?: string; endpoint?: string; url?: string; urlBytes?: number; maxBytes?: number; withinLimit?: boolean; blankIssueUrl?: string; fallback?: string[] };
  helpIssuePreviewView(issuePreview: unknown, lang: string): { preview: unknown; url: string; bytesText: string; fallbackHidden: boolean };
  filterProjectChoices(query: string, projects?: unknown[]): string[];
  filterHistoryFixtures(query: string, month: string, project: string, bot: string, view: string): string[];
  paletteEntries(lang: string): Array<{ id: string; label: string; group: string; searchText: string }>;
  filterPalette(query: string, lang: string): Array<{ id: string }>;
  moveSelection(index: number, delta: number, length: number): number;
  navState(activeId: string, lang: string): Array<{ id: string; label: string; current: boolean }>;
  navPage(id: string): { id: string; labelKey: string; legacyTab: string };
  emitGenericNotificationPreview(type: string, resourceId: string, transitionId: string, seen: Set<string> | Record<string, boolean>, lang: string): { title: string; body: string } | null;
  copyItemNumber(itemNumber: unknown, deps: unknown): Promise<{ ok: boolean; method: string; text: string }>;
  normalizeRemoteAccessResponse(raw: unknown): { ok: boolean; reason?: string; canManage?: boolean; status?: any };
  buildRemoteModeRequest(mode: string, currentPassword?: string): { ok: boolean; reason?: string; body?: Record<string, unknown> };
  isPublicRemoteMode(mode: string): boolean;
  isOwnerReauthRemoteMode(mode: string): boolean;
  REMOTE_ACCESS_MODES: string[];
  escapeHtml(value: unknown): string;
}

const projectRoot = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);
const ui = localRequire(path.join(projectRoot, 'public', 'oabc.js')) as OabcUi;
const fixture = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'public', 'oabc-home-preview.json'), 'utf8'),
);
const indexHtml = fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8');
const oabcCss = fs.readFileSync(path.join(projectRoot, 'public', 'oabc.css'), 'utf8');
const oabcJs = fs.readFileSync(path.join(projectRoot, 'public', 'oabc.js'), 'utf8');

// Tracked for the timeout path: a timed-out test never reaches its own finally,
// so the file-level hook must stop the browser and server before removing dirs.
let activeFlowBrowser: { child?: ChildProcess; close: () => Promise<TestChildStopResult | boolean> } | undefined;
let activeFlowServer: import('node:http').Server | undefined;
let activeFlowChromeChild: import('node:child_process').ChildProcess | undefined;

after(async () => {
  const chromeChild = activeFlowChromeChild;
  const browser = activeFlowBrowser;
  const server = activeFlowServer;
  activeFlowChromeChild = undefined;
  activeFlowBrowser = undefined;
  activeFlowServer = undefined;
  // Every resource is stopped/closed on every outcome: a browser that refuses
  // to stop must not leave the fixture server listening, because a live server
  // handle keeps this test-file process (and therefore the runner) alive forever.
  const { failures } = await closeFixtureResources({
    browser,
    chromeChild,
    server,
  });
  // A test that timed out or failed before its own finally still leaves its
  // registered directories here; try each once before the process exits.
  // Removal failures only warn.
  await cleanupSuiteTempDirs();
  if (failures.length > 0) throw new Error(failures.join('; '));
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function remoteStatusFixture(overrides: Record<string, unknown> = {}): any {
  return {
    mode: 'tailscale-serve',
    preferredMode: 'tailscale-funnel',
    bindHost: '127.0.0.1',
    port: 3100,
    activeUrl: 'https://node.tailnet.ts.net',
    tailscale: {
      installed: true,
      installation: 'installed',
      version: '1.104.7',
      loggedIn: true,
      funnelEnabled: false,
      serveEnabled: true,
      dnsName: 'node.tailnet.ts.net',
    },
    cloudflare: {
      installed: false,
      configured: false,
      hostname: '',
      tunnelName: '',
      accessConfigured: false,
      running: false,
    },
    options: [
      { mode: 'tailscale-serve', available: true, active: true, url: 'https://node.tailnet.ts.net' },
      { mode: 'tailscale-funnel', available: true, active: false, url: null },
      { mode: 'cloudflare-tunnel', available: false, active: false, reason: 'ยังไม่ได้ตั้งค่า Cloudflare' },
      { mode: 'off', available: true, active: false, url: null },
    ],
    ...overrides,
  };
}

function remoteSettings(status: any, canManage = true, selectedMode = '', extra: Record<string, unknown> = {}): any {
  return {
    settings: {
      category: 'advanced',
      remoteAccess: {
        loaded: true,
        loading: false,
        status,
        canManage,
        selectedMode: selectedMode || status.mode,
        error: null,
        notice: '',
        ...extra,
      },
    },
  };
}

test('OABC Home UI copy exists in both English and Thai', () => {
  const enKeys = Object.keys(ui.I18N.en).sort();
  const thKeys = Object.keys(ui.I18N.th).sort();
  assert.deepEqual(thKeys, enKeys, 'EN and TH must expose the same keys');
  for (const key of enKeys) {
    assert.ok(ui.I18N.en[key].trim().length > 0, `EN ${key}`);
    assert.ok(ui.I18N.th[key].trim().length > 0, `TH ${key}`);
    assert.notEqual(ui.I18N.en[key], key, `EN ${key} is translated`);
    assert.notEqual(ui.I18N.th[key], key, `TH ${key} is translated`);
  }
  assert.equal(ui.normalizeLang('th'), 'th');
  assert.equal(ui.normalizeLang('fr'), 'en');
  assert.equal(ui.parseLanguagePreference('th'), 'th');
  assert.equal(ui.parseLanguagePreference(undefined), 'en');
  assert.equal(ui.t('th', 'needsYou'), 'รอคุณตอบ');
  assert.equal(ui.t('en', 'itemsReadOnly', { count: 2 }), '2 items · Read-only');
  assert.equal(ui.t('th', 'itemsReadOnly', { count: 2 }), '2 รายการ · อ่านอย่างเดียว');
  assert.equal(ui.t('en', 'appearanceInHeader'), 'Use the header controls to change language and theme.');
  assert.equal(ui.t('th', 'appearanceInHeader'), 'ใช้ปุ่มส่วนหัวเพื่อเปลี่ยนภาษาและธีม');
});

test('Home renders the accepted EN/TH labels and item copy per language', () => {
  const english = ui.createHomeView(fixture, 'en');
  const thai = ui.createHomeView(fixture, 'th');
  assert.equal(english.ok, true);
  assert.equal(thai.ok, true);
  const enHtml = ui.renderHome(english.model);
  const thHtml = ui.renderHome(thai.model);
  assert.match(enHtml, /Needs you/);
  assert.match(enHtml, /Choose the Atlas rollout window/);
  assert.match(enHtml, /Open in Orca/);
  assert.match(enHtml, /Copy item number/);
  assert.match(enHtml, /Provider quota/);
  assert.match(thHtml, /รอคุณตอบ/);
  assert.match(thHtml, /เลือกช่วงเวลาเปิดใช้ Atlas/);
  assert.match(thHtml, /เปิดใน Orca/);
  assert.match(thHtml, /คัดลอกหมายเลขรายการ/);
  assert.match(thHtml, /โควตาผู้ให้บริการ/);
  assert.equal(ui.navState('settings', 'en').filter((entry) => entry.current)[0].label, 'Settings');
  assert.equal(ui.navState('settings', 'th').filter((entry) => entry.current)[0].label, 'ตั้งค่า');
  assert.equal(ui.renderComingPage('settings', 'th').includes('เร็ว ๆ นี้'), true);
  assert.equal(ui.renderComingPage('settings', 'en').includes('Coming soon'), true);
});

test('P3-11 P2b: Home renders the active profile name from the live snapshot', () => {
  const snapshot: any = {
    observedAt: '2026-12-09T00:00:00.000Z',
    home: {
      activeProfile: { id: 'prof_60e51d5f', name: 'Owner profile' },
      needsYou: [],
      quota: [],
      bots: [],
      backup: null,
    },
  };
  const model = ui.buildLiveHomeModel(snapshot, 'en', false);
  assert.equal(model.activeProfileName, 'Owner profile');
  const html = ui.renderHome(model);
  assert.match(html, /data-active-profile/, 'Home renders an active-profile panel');
  assert.match(html, /Active profile/, 'Home labels the active profile');
  assert.match(html, /Owner profile/, 'Home shows the owner-visible profile name');

  const thaiModel = ui.buildLiveHomeModel(snapshot, 'th', false);
  const thaiHtml = ui.renderHome(thaiModel);
  assert.match(thaiHtml, /โปรไฟล์ที่ใช้งาน/, 'Home has the Thai active-profile label');
  assert.match(thaiHtml, /Owner profile/, 'the profile name is not language-translated away');

  // A remote/proxy request only ever carries the opaque label; the view must
  // never invent or un-hide a real name on its own.
  const remote = ui.buildLiveHomeModel({
    ...snapshot,
    home: { ...snapshot.home, activeProfile: { id: 'prof_60e51d5f', name: 'Profile (prof_60e51d5f)' } },
  }, 'en', false);
  const remoteHtml = ui.renderHome(remote);
  assert.match(remoteHtml, /Profile \(prof_60e51d5f\)/);
  assert.doesNotMatch(remoteHtml, /Owner profile/);
});

test('theme preference resolves system/light/dark and cycles deterministically', () => {
  assert.equal(ui.parseThemePreference(null), 'system');
  assert.equal(ui.parseThemePreference('nope'), 'system');
  assert.equal(ui.parseThemePreference('dark'), 'dark');
  assert.equal(ui.resolveTheme('system', true), 'dark');
  assert.equal(ui.resolveTheme('system', false), 'light');
  assert.equal(ui.resolveTheme('light', true), 'light');
  assert.equal(ui.resolveTheme('dark', false), 'dark');
  assert.equal(ui.nextTheme('system'), 'light');
  assert.equal(ui.nextTheme('light'), 'dark');
  assert.equal(ui.nextTheme('dark'), 'system');
  assert.equal(ui.THEME_STORAGE_KEY, 'oabc-theme');
  assert.equal(ui.LANG_STORAGE_KEY, 'oabc-lang');
  assert.match(oabcCss, /#oabcSurface\[data-theme="dark"\]/);
  assert.match(oabcCss, /--oabc-canvas: #161616/);
  assert.match(oabcCss, /--oabc-canvas: #F6F6F6/);
});

test('Ctrl+K command palette filters EN/TH aliases and wraps keyboard selection', () => {
  assert.equal(ui.paletteEntries('en').length, 7);
  assert.equal(ui.filterPalette('', 'en').length, 7);
  assert.deepEqual(ui.filterPalette('backup', 'en').map((entry) => entry.id), ['backup']);
  assert.deepEqual(ui.filterPalette('แจ้งเตือน', 'th').map((entry) => entry.id), ['notifications']);
  assert.deepEqual(ui.filterPalette('โควตา', 'th').map((entry) => entry.id), ['models-quota', 'check-quota']);
  assert.deepEqual(ui.filterPalette('DOES-NOT-EXIST', 'en'), []);
  assert.equal(ui.moveSelection(0, 1, 3), 1);
  assert.equal(ui.moveSelection(2, 1, 3), 0, 'wraps forward');
  assert.equal(ui.moveSelection(0, -1, 3), 2, 'wraps backward');
  assert.equal(ui.moveSelection(-1, 1, 3), 0);
  assert.equal(ui.moveSelection(-1, -1, 3), 2);
  assert.equal(ui.moveSelection(0, 1, 0), -1);
  assert.match(indexHtml, /role="combobox"/);
  assert.match(indexHtml, /aria-controls="oabcPaletteResults"/);
  assert.match(indexHtml, /aria-haspopup="dialog"/);
  assert.match(oabcJs, /aria-activedescendant/);
  assert.match(oabcJs, /ArrowDown/);
  assert.match(oabcJs, /ArrowUp/);
  assert.match(oabcJs, /event\.key === 'Enter'/);
  assert.match(oabcJs, /event\.key === 'Escape'/);
});

test('narrow navigation exposes a labelled menu button, drawer and 899px breakpoint', () => {
  const nav = ui.navState('home', 'en');
  assert.deepEqual(nav.map((entry) => entry.id), ['home', 'projects', 'bots', 'tools', 'history', 'settings', 'help']);
  assert.equal(nav.filter((entry) => entry.current).length, 1);
  assert.equal(ui.navPage('missing-page').id, 'home');
  assert.match(indexHtml, /id="oabcMenu"[^>]*aria-controls="oabcRail"[^>]*aria-expanded="false"/);
  assert.match(indexHtml, /id="oabcRail"/);
  assert.match(indexHtml, /data-drawer-close/);
  assert.match(indexHtml, /id="oabcScrim"/);
  assert.match(oabcCss, /@media \(max-width: 899px\)/);
  assert.match(oabcCss, /@media \(max-width: 520px\)[\s\S]*\.oabc-preview \{ display: none; \}/);
  assert.match(oabcCss, /\.oabc-top \{ flex-wrap: wrap/);
  assert.match(oabcCss, /\.oabc-row-between \{ flex-wrap: wrap/);
  assert.match(oabcCss, /\.oabc-between \{ flex-wrap: wrap/);
  assert.match(oabcCss, /\.oabc-pair \{[^}]*flex-wrap: wrap/);
  assert.match(oabcCss, /\.oabc-rail[\s\S]*translateX\(-100%\)/);
  assert.match(oabcCss, /\.oabc-menu \{[^}]*display: inline-flex/);
  assert.match(oabcCss, /min-height: 44px/);
  assert.match(oabcJs, /setAttribute\('inert'/);
});

test('Coming soon Answer in app is disabled and Open in Orca never deep-links or navigates', () => {
  const policy = ui.actionPolicy();
  assert.equal(policy.answerInApp.enabled, false);
  assert.equal(policy.answerInApp.reason, 'coming-soon');
  assert.equal(policy.answerInApp.writes, false);
  assert.equal(policy.openInOrca.externalNavigation, false);
  assert.equal(policy.openInOrca.itemDeepLink, false);
  assert.equal(policy.copyItemNumber.enabled, true);
  assert.equal(policy.copyItemNumber.textareaFallback, true);

  const view = ui.createHomeView(fixture, 'en');
  assert.equal(view.ok, true);
  const html = ui.renderHome(view.model);
  assert.match(html, /<button type="button" disabled aria-disabled="true" data-action="answer-in-app"/);
  assert.match(html, /Answer in app — Coming soon/);
  assert.match(html, /data-action="copy-item" data-item-number="3104"/);
  assert.match(html, /data-action="open-in-orca" data-item-number="3104"/);
  assert.equal(/orca:\/\//.test(oabcJs), false, 'no Orca deep links');
  assert.equal(/window\.open\s*\(/.test(oabcJs), false, 'no external navigation');
  assert.equal(/location\.assign|location\.href\s*=/.test(oabcJs), false, 'no external navigation');
  assert.match(oabcJs, /openInOrcaGuidance/);
});

test('Help draft is allowlisted, optional fields only, localized and external handoff stays disabled', () => {
  const defaults = ui.buildHelpDraft({ appVersion: true, routeSymptom: true, environment: false }, { lang: 'en', appVersion: '2.0.0' });
  assert.equal(defaults.ok, true);
  assert.deepEqual(defaults.payload, {
    title: 'OABC issue report',
    body: 'OABC issue report\nApp version: 2.0.0\nPage: Home / Provider quota\nObserved: Status badge stays stale after reconnect.\nExpected: Status updates after the next poll.',
  });
  assert.equal(ui.validateHelpDraft(defaults.payload), true);
  const versionOnly = ui.buildHelpDraft({ appVersion: true, routeSymptom: false, environment: false }, { lang: 'en', appVersion: '2.0.0' });
  assert.deepEqual(versionOnly.payload, { title: 'OABC issue report', body: 'OABC issue report\nApp version: 2.0.0' });
  const fallbackVersion = ui.buildHelpDraft({ appVersion: true, routeSymptom: false, environment: false }, { lang: 'en' });
  assert.deepEqual(fallbackVersion.payload, { title: 'OABC issue report', body: 'OABC issue report\nApp version: unknown' });
  assert.equal(ui.validateHelpDraft(fallbackVersion.payload), true);
  const thaiFallbackVersion = ui.buildHelpDraft({ appVersion: true, routeSymptom: false, environment: false }, { lang: 'th' });
  assert.deepEqual(thaiFallbackVersion.payload, { title: 'รายงานปัญหา OABC', body: 'รายงานปัญหา OABC\nเวอร์ชันแอป: ไม่ทราบเวอร์ชัน' });
  assert.equal(ui.validateHelpDraft(thaiFallbackVersion.payload), true, 'the localized Thai fallback version is allowlisted');
  assert.equal(ui.validateHelpDraft({ title: 'รายงานปัญหา OABC', body: 'รายงานปัญหา OABC\nเวอร์ชันแอป: unknown' }), false, 'the Thai draft never falls back to raw English unknown');
  assert.equal(ui.validateHelpDraft({ title: 'OABC issue report', body: 'OABC issue report\nApp version: 2.0.0' }), true, 'dynamic server version stays allowlisted');
  assert.doesNotMatch(JSON.stringify(defaults.payload), /2\.1\.0-demo/);
  assert.equal(ui.validateHelpDraft({ title: 'OABC issue report', body: 'OABC issue report\nApp version: 2.0.0/evil' }), false, 'version text cannot smuggle arbitrary values');
  const thaiDraft = ui.buildHelpDraft({ appVersion: true, routeSymptom: true, environment: false }, { lang: 'th', appVersion: '2.0.0' });
  assert.equal(thaiDraft.ok, true);
  assert.equal(thaiDraft.payload!.title, 'รายงานปัญหา OABC');
  assert.match(thaiDraft.payload!.body, /เวอร์ชันแอป: 2\.0\.0/);
  assert.match(thaiDraft.payload!.body, /หน้า: หน้าหลัก \/ โควตาผู้ให้บริการ/);
  assert.match(thaiDraft.payload!.body, /พบ: ป้ายสถานะยังไม่เปลี่ยนหลังเชื่อมต่อใหม่/);
  assert.equal(/App version|Observed|Expected|Page:/.test(thaiDraft.payload!.body), false, 'Thai draft has no English field labels');
  assert.equal(ui.validateHelpDraft(thaiDraft.payload), true);
  assert.equal(ui.validateHelpDraft({ title: 'รายงานปัญหา OABC', body: 'รายงานปัญหา OABC\nApp version: 2.0.0' }), false, 'a draft cannot mix the Thai title with an English version label');
  assert.equal(ui.buildHelpDraft({ appVersion: true, routeSymptom: true, environment: false, freeText: true }).reason, 'invalid-fields');
  assert.equal(ui.buildHelpDraft({ appVersion: 'yes', routeSymptom: true, environment: false }).reason, 'invalid-fields');
  assert.equal(ui.validateHelpDraft({ title: 'OABC issue report', body: 'OABC issue report\nContact owner@example.test' }), false);
  assert.equal(ui.validateHelpDraft({ title: 'OABC issue report', body: 'OABC issue report\nPath: C:\\Users\\owner\\secret' }), false);
  const issuePreview = ui.buildHelpIssuePreview(defaults.payload);
  assert.equal(issuePreview.ok, true);
  assert.equal(issuePreview.endpoint, 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new');
  assert.equal(issuePreview.withinLimit, true);
  assert.equal(issuePreview.urlBytes, ui.utf8ByteLength(issuePreview.url));
  assert.deepEqual(issuePreview.fallback, []);
  const parsedIssueUrl = new URL(issuePreview.url!);
  assert.equal(parsedIssueUrl.origin + parsedIssueUrl.pathname, issuePreview.endpoint);
  assert.equal(parsedIssueUrl.searchParams.get('title'), defaults.payload!.title);
  assert.equal(parsedIssueUrl.searchParams.get('body'), defaults.payload!.body);
  assert.equal(ui.buildHelpIssuePreview({ title: 'OABC issue report', body: 'free text' }).ok, false);
  assert.equal(ui.measureHelpIssueUrl('https://example.test/4ek-1/orca-agentic-bot-console/issues/new?title=x&body=y').ok, false);
  assert.equal(ui.utf8ByteLength('ก'), 3);
  const urlPrefix = 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new?title=x&body=';
  const exactLimit = ui.measureHelpIssueUrl(urlPrefix + 'a'.repeat(2000 - urlPrefix.length));
  const overLimit = ui.measureHelpIssueUrl(urlPrefix + 'a'.repeat(2001 - urlPrefix.length));
  assert.equal(exactLimit.urlBytes, 2000);
  assert.equal(exactLimit.withinLimit, true);
  assert.equal(overLimit.urlBytes, 2001);
  assert.equal(overLimit.withinLimit, false);
  assert.deepEqual(overLimit.fallback, ['copy-redacted-draft', 'open-blank-issue']);
  assert.equal(ui.measureHelpIssueUrl(urlPrefix + encodeURIComponent('ก')).urlBytes, ui.utf8ByteLength(urlPrefix + encodeURIComponent('ก')));
  const help = ui.renderReadOnlyPage('help', 'en', undefined, undefined, undefined, undefined, { appVersion: '2.0.0' });
  assert.match(help, /data-help-field="appVersion" checked/);
  assert.match(help, /data-help-field="routeSymptom" checked/);
  assert.match(help, /data-help-version>2\.0\.0</);
  assert.match(help, /App version: 2\.0\.0/);
  assert.doesNotMatch(help, /2\.1\.0-demo|P2|Disabled in P2|External navigation remains off/);
  assert.match(help, /External issue submission stays disabled in this build/);
  assert.match(help, /Open GitHub · Unavailable/);
  assert.match(help, /data-help-url/);
  assert.match(help, /UTF-8 bytes after encoding:/);
  assert.match(help, /https:\/\/github\.com\/4ek-1\/orca-agentic-bot-console\/issues\/new\?/);
  assert.match(help, /<button type="button" data-action="copy-help-draft">Copy validated draft<\/button>/);
  assert.match(help, /<button type="button" class="oabc-primary" data-action="review-help-draft">Review draft<\/button>/);
  assert.equal(/<a\b/i.test(help), false, 'no anchor elements in Help page');
  assert.equal(/href\s*=/i.test(help), false, 'no href attributes in Help page');
  assert.match(help, /<button type="button" disabled aria-disabled="true">Open blank issue · Unavailable<\/button>/);
  const thaiHelp = ui.renderReadOnlyPage('help', 'th', undefined, undefined, undefined, undefined, { appVersion: '2.0.0' });
  assert.match(thaiHelp, /ตรวจทานตัวอย่าง/);
  assert.match(thaiHelp, /รายงานปัญหา OABC/);
  assert.match(thaiHelp, /เวอร์ชันแอป: 2\.0\.0/);
  assert.match(thaiHelp, /data-help-version>2\.0\.0</);
  assert.doesNotMatch(thaiHelp, /2\.1\.0-demo|\bP2\b/);
  const fallbackHelp = ui.renderReadOnlyPage('help', 'en');
  assert.match(fallbackHelp, /data-help-version>Unknown version</);
  assert.match(fallbackHelp, /App version: unknown/);
  const thaiFallbackHelp = ui.renderReadOnlyPage('help', 'th');
  assert.match(thaiFallbackHelp, /data-help-version>ไม่ทราบเวอร์ชัน</);
  assert.match(thaiFallbackHelp, /เวอร์ชันแอป: ไม่ทราบเวอร์ชัน/);
  assert.doesNotMatch(thaiFallbackHelp, /เวอร์ชันแอป: unknown|App version:/);
  assert.equal(ui.validateHelpDraft({ title: 'OABC issue report', body: 'OABC issue report\nApp version: unknown' }), true, 'EN draft fallback stays allowlisted');
  assert.equal(/window\.open\s*\(/.test(oabcJs), false);
  assert.equal(/location\.assign|location\.href\s*=/.test(oabcJs), false);
  const directFetchPaths = Array.from(oabcJs.matchAll(/fetch\('([^']+)'/g), (match) => match[1]);
  assert.deepEqual(directFetchPaths.sort(), [], 'check status and save leave remote auth handling to OrcaApp.api');
  assert.match(oabcJs, /remoteApi\('\/api\/remote-access'/);
  assert.match(oabcJs, /remoteApi\('\/api\/remote-access\/mode'/);
  assert.match(oabcJs, /httpFetch\(SNAPSHOT_URL/);
  assert.match(oabcJs, /httpFetch\(FIXTURE_URL/);
});

test('Help issue URL enforces exact origin and canonical query syntax', () => {
  const endpoint = 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new';
  const validUrl = endpoint + '?title=' + encodeURIComponent('OABC issue report') + '&body=' + encodeURIComponent('OABC issue report\nApp version: 2.0.0');
  const valid = ui.measureHelpIssueUrl(validUrl);
  assert.equal(valid.ok, true);
  assert.equal(valid.urlBytes, ui.utf8ByteLength(validUrl));

  const rejectedDestination = [
    endpoint.replace('https://github.com', 'https://github.com:8443') + '?title=x&body=y',
    endpoint.replace('https://github.com', 'https://github.com:443') + '?title=x&body=y',
    endpoint.replace('https://github.com', 'http://github.com') + '?title=x&body=y',
    endpoint.replace('/issues/new', '/issues') + '?title=x&body=y',
    endpoint.replace('https://github.com', 'https://user:pass@github.com') + '?title=x&body=y',
    endpoint + '?title=x&body=y#frag',
    endpoint + '?title=x&body=ก',
  ];
  for (const url of rejectedDestination) {
    const measured = ui.measureHelpIssueUrl(url);
    assert.equal(measured.ok, false, 'must reject destination ' + url);
    assert.equal(measured.reason, 'unexpected-destination', 'reason for ' + url);
  }

  const rejectedQuery = [
    endpoint + '?title=x&body=y&labels=bug',
    endpoint + '?title=x&body=y&body=z',
    endpoint + '?title=x&title=z&body=y',
    endpoint + '?body=y&title=x',
    endpoint + '?title=x&body=y&',
    endpoint + '?title=x&&body=y',
    endpoint + '?&title=x&body=y',
    endpoint + '?title=x&body=%41',
  ];
  for (const url of rejectedQuery) {
    const measured = ui.measureHelpIssueUrl(url);
    assert.equal(measured.ok, false, 'must reject query ' + url);
    assert.equal(measured.reason, 'unexpected-query', 'reason for ' + url);
  }
});

test('Help URL preview requires strict boolean ok before exposing a URL', () => {
  const valid = {
    ok: true,
    url: 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new?title=x&body=y',
    urlBytes: ui.utf8ByteLength('https://github.com/4ek-1/orca-agentic-bot-console/issues/new?title=x&body=y'),
    maxBytes: 2000,
    withinLimit: true,
  };
  const validView = ui.helpIssuePreviewView(valid, 'en');
  assert.equal(validView.preview, valid);
  assert.equal(validView.url, valid.url);
  assert.equal(validView.bytesText, 'UTF-8 bytes after encoding: ' + valid.urlBytes + ' / 2000');
  assert.equal(validView.fallbackHidden, true);

  for (const truthyNonBoolean of [
    { ok: 'true', url: 'https://attacker.test/x', urlBytes: 1, maxBytes: 2000, withinLimit: true },
    { ok: 1, url: 'https://attacker.test/x', urlBytes: 1, maxBytes: 2000, withinLimit: true },
    { ok: {}, url: 'https://attacker.test/x', urlBytes: 1, maxBytes: 2000, withinLimit: true },
  ]) {
    const view = ui.helpIssuePreviewView(truthyNonBoolean, 'en');
    assert.equal(view.preview, null, 'truthy non-boolean ok is rejected');
    assert.equal(view.url, '', 'no URL is exposed');
    assert.equal(view.bytesText, 'URL validation failed');
    assert.equal(view.fallbackHidden, true);
  }

  const rejected = ui.helpIssuePreviewView({ ok: false, url: 'https://attacker.test/x' }, 'en');
  assert.equal(rejected.preview, null);
  assert.equal(rejected.url, '');
  assert.equal(rejected.bytesText, 'URL validation failed');
  assert.equal(ui.helpIssuePreviewView(null, 'en').url, '');
  assert.equal(ui.helpIssuePreviewView({ ok: 'true', url: 'x' }, 'th').bytesText, 'URL ไม่ผ่านการตรวจสอบ');

  const help = ui.renderReadOnlyPage('help', 'en');
  assert.match(help, /data-help-url>https:\/\/github\.com\/4ek-1\/orca-agentic-bot-console\/issues\/new\?/);
  assert.match(help, /UTF-8 bytes after encoding:/);
  assert.equal(/URL validation failed/.test(help), false, 'valid Help preview still renders a URL');
});

test('History and Reports stay fixture-only with working filters and disabled mutations', () => {
  assert.deepEqual(ui.filterHistoryFixtures('', '2026-12', 'atlas', 'all', 'history'), ['quota-policy-12', 'atlas-report', 'project-profile-4']);
  assert.deepEqual(ui.filterHistoryFixtures('recovery', '2026-12', 'atlas', 'iris', 'report'), ['atlas-report']);
  assert.deepEqual(ui.filterHistoryFixtures('missing fixture', '2026-12', 'atlas', 'all', 'history'), []);
  const history = ui.renderReadOnlyPage('history', 'en');
  assert.match(history, /Local versions and archived evidence/);
  assert.match(history, /Quota policy saved · rev 12/);
  assert.match(history, /highFiveHour: 55/);
  assert.match(history, /highFiveHour: 50/);
  assert.match(history, /Revert · Coming soon/);
  assert.match(history, /data-history-filter="query"/);
  const report = ui.renderReadOnlyPage('history', 'th', undefined, undefined, undefined, undefined, {
    view: 'report', selected: 'atlas-report', filters: { month: '2026-12', project: 'atlas', bot: 'all', query: '' },
  });
  assert.match(report, /คลังในเครื่อง/);
  assert.match(report, /คัดลอกหมายเลขรายการ/);
  assert.match(report, /เปิดใน Orca · เร็ว ๆ นี้/);
  assert.match(ui.renderReadOnlyPage('history', 'en', undefined, undefined, undefined, undefined, {
    view: 'history', selected: '', filters: { month: '2026-12', project: 'atlas', bot: 'all', query: 'missing fixture' },
  }), /No history in this filter/);
});

test('Settings categories expose declared defaults without persisting or scheduling changes', () => {
  const english = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'notifications', query: '', notifications: { backupFailure: true, quotaStop: true } },
  });
  const thai = ui.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, {
    settings: { category: 'notifications', query: '', notifications: { backupFailure: true, quotaStop: true } },
  });
  assert.match(english, /Notifications/);
  assert.match(english, /Backup failed/);
  assert.match(english, /Verified quota stop/);
  assert.match(english, /data-settings-notification="backupFailure" checked/);
  assert.match(english, /data-settings-notification="quotaStop" checked/);
  assert.match(english, /data-settings-notification="backupSuccess" aria-label/);
  assert.match(english, /No settings are saved and no OS notification is sent/);
  assert.match(english, /data-action="preview-notification" data-notification-type="backupFailure"/);
  assert.match(english, /data-action="preview-notification" data-notification-type="quotaStop"/);
  assert.doesNotMatch(english, /Save is disabled|Save · Coming soon|Disabled in P2/);
  assert.match(english, /data-action="settings-reset"/);
  assert.match(english, /Preview values only — live changes open in the current console workspace/);
  assert.match(english, /data-action="open-backup-workspace" data-legacy-focus="backup"[^>]*>Open live Backup Settings & Bot Rules/);
  assert.match(thai, /การแจ้งเตือน/);
  assert.match(thai, /การสำรองล้มเหลว/);
  assert.match(ui.renderReadOnlyPage('settings', 'en'), /data-settings-category="general"/);
  assert.match(ui.renderReadOnlyPage('settings', 'en'), /data-settings-category="models"/);
  assert.match(ui.renderReadOnlyPage('settings', 'en'), /data-settings-category="backup"/);
  assert.match(ui.renderReadOnlyPage('settings', 'en'), /data-settings-category="advanced"/);
  const backup = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'backup', query: '' },
  });
  assert.match(backup, /data-backup-live-signpost/);
  assert.match(backup, /Backup settings and Bot Rules are live on this PC/);
  assert.match(backup, /data-action="open-backup-workspace" data-legacy-focus="backup"[^>]*>Open live Backup Settings & Bot Rules/);
  assert.match(backup, /data-action="open-backup-workspace" data-legacy-focus="backup-settings"[^>]*>Backup settings/);
  assert.match(backup, /data-action="open-backup-workspace" data-legacy-focus="rules"[^>]*>Bot Rules/);
  assert.equal((backup.match(/class="oabc-settings-row"/g) || []).length, 5, 'backup preview rows stay available as a summary');
  const thaiBackup = ui.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, {
    settings: { category: 'backup', query: '' },
  });
  assert.match(thaiBackup, /ข้อมูลสำรองและกฎของบอทใช้งานได้จริงบนเครื่องนี้/);
  assert.match(thaiBackup, /เปิดพื้นที่ทำงานสำรองและกฎของบอท/);
});

test('Remote Access renders all four modes, owner gating, status and guidance in EN/TH', () => {
  const status = remoteStatusFixture();
  const normalized = ui.normalizeRemoteAccessResponse({ status, canManageRemoteAccess: true });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.canManage, true);
  assert.equal(normalized.status?.mode, 'tailscale-serve');
  assert.equal(normalized.status?.preferredMode, 'tailscale-funnel');
  assert.deepEqual(ui.REMOTE_ACCESS_MODES, ['tailscale-serve', 'tailscale-funnel', 'cloudflare-tunnel', 'off']);
  for (const preferredMode of ui.REMOTE_ACCESS_MODES) {
    const preferred = ui.normalizeRemoteAccessResponse({ status: remoteStatusFixture({ preferredMode }) });
    assert.equal(preferred.ok, true, `preferred mode ${preferredMode} is accepted`);
    assert.equal(preferred.status?.preferredMode, preferredMode, `preferred mode ${preferredMode} is preserved`);
  }
  for (const invalidPreferred of [undefined, null, '', 'live', 'TAILSCALE-SERVE', 0]) {
    const fallback = ui.normalizeRemoteAccessResponse({ status: remoteStatusFixture({ preferredMode: invalidPreferred }) });
    assert.equal(fallback.ok, true, `invalid preferred mode ${String(invalidPreferred)} keeps a valid status`);
    assert.equal(fallback.status?.preferredMode, 'tailscale-funnel', `invalid preferred mode ${String(invalidPreferred)} falls back`);
  }
  const missingPreferred = remoteStatusFixture();
  delete missingPreferred.preferredMode;
  assert.equal(ui.normalizeRemoteAccessResponse({ status: missingPreferred }).status?.preferredMode, 'tailscale-funnel');
  assert.deepEqual(ui.normalizeRemoteAccessResponse({ status: remoteStatusFixture({ mode: 'live' }) }), { ok: false, reason: 'status' });
  assert.deepEqual(ui.normalizeRemoteAccessResponse(null), { ok: false, reason: 'response' });
  const quickTunnel = ui.normalizeRemoteAccessResponse({
    status: remoteStatusFixture({
      activeUrl: 'https://random.trycloudflare.com',
      cloudflare: { installed: true, configured: true, hostname: 'random.trycloudflare.com', tunnelName: 'x', accessConfigured: true, running: true },
    }),
  });
  assert.equal(quickTunnel.ok, true);
  assert.equal(quickTunnel.status?.activeUrl, null);
  assert.equal(quickTunnel.status?.cloudflare.hostname, '');

  const english = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(status));
  for (const label of ['Tailscale Serve', 'Tailscale Funnel', 'Cloudflare Named Tunnel + Access', 'Off · This PC only']) {
    assert.match(english, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(english, /Current mode: Tailscale Serve/);
  assert.match(english, /Preferred remote mode: Tailscale Funnel/);
  assert.match(english, /Local settings preview · Live workspaces are in the current console/);
  assert.match(english, /data-remote-access-deferred/);
  assert.match(english, /Remote access is deferred to item 411/);
  assert.match(english, /data-remote-access-deferred-panel hidden><div class="oabc-remote-access" data-remote-access>/);
  assert.doesNotMatch(english, /Local settings \?/);
  assert.match(english, /Current/);
  assert.match(english, /Connected/);
  assert.match(english, /data-action="refresh-remote-access"/);
  assert.match(english, /data-action="save-remote-mode" disabled/);
  assert.match(english, /data-action="copy-remote-link" data-remote-link="https:\/\/node\.tailnet\.ts\.net"/);
  assert.match(english, /Tailscale help/);
  assert.match(english, /Cloudflare help/);
  assert.match(english, /Paired mobile app/);
  assert.match(english, /Multiple machines/);
  assert.match(english, /Coming soon/);
  assert.doesNotMatch(english, /href=/);
  assert.doesNotMatch(english, /data-action="(?:pair|open-pairing|pairing)/);

  const selectable = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(status, true, 'tailscale-funnel'));
  assert.match(selectable, /data-action="save-remote-mode">Save mode/);
  assert.match(selectable, /name="oabcRemoteMode" value="tailscale-funnel" data-remote-mode checked/);

  const thai = ui.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, remoteSettings(status));
  assert.match(thai, /โหมดปัจจุบัน: Tailscale Serve/);
  assert.match(thai, /โหมดระยะไกลที่ต้องการ: Tailscale Funnel/);
  assert.match(thai, /การตั้งค่าภายในเครื่อง · พื้นที่ทำงานจริงอยู่ในคอนโซลปัจจุบัน/);
  assert.match(thai, /การเข้าถึงระยะไกลเลื่อนไปในรายการ 411/);
  assert.match(thai, /Tailscale Serve/);
  assert.doesNotMatch(thai, /การตั้งค่าภายในเครื่อง \?/);
  assert.match(thai, /ปิด · เฉพาะพีซีนี้/);
  assert.match(thai, /ตรวจสอบสถานะ/);
  assert.match(thai, /บันทึกโหมด/);
  assert.match(thai, /ช่วยเหลือ Tailscale/);
  assert.match(thai, /แอปมือถือที่จับคู่/);
  assert.match(thai, /กำลัง|ตั้งค่า/);

  const restricted = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(status, false, 'tailscale-funnel'));
  assert.match(restricted, /Owner PC required/);
  assert.match(restricted, /data-action="save-remote-mode" disabled/);
  assert.equal((restricted.match(/data-remote-mode[^>]*disabled/g) || []).length, 4);

  const loading = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'advanced', remoteAccess: { loaded: false, loading: true, status: null, canManage: false, selectedMode: '', error: null, notice: '' } },
  });
  assert.match(loading, /Reading the last connection state from this PC/);
  assert.match(loading, /data-action="refresh-remote-access" disabled/);

  const failed = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'advanced', remoteAccess: { loaded: false, loading: false, status: null, canManage: false, selectedMode: '', error: 'HTTP 500', notice: '' } },
  });
  assert.match(failed, /Connection status could not be read safely/);
  assert.match(failed, /HTTP 500/);
  assert.match(failed, /data-action="refresh-remote-access"/);

  const signedOut = remoteStatusFixture({ tailscale: { installed: true, loggedIn: false, version: '1.104.7', dnsName: 'node.tailnet.ts.net' } });
  const signedOutHtml = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(signedOut));
  assert.match(signedOutHtml, /Tailscale is installed but signed out/);
  assert.match(signedOutHtml, /Sign in to Tailscale from the System Tray/);

  const cloudflare = remoteStatusFixture({
    cloudflare: { installed: true, configured: true, hostname: 'console.example.test', tunnelName: 'oabc-home', accessConfigured: true, running: true },
  });
  cloudflare.options = cloudflare.options.map((option: any) => option.mode === 'cloudflare-tunnel' ? { ...option, available: true } : option);
  const cloudflareHtml = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(cloudflare, true, 'cloudflare-tunnel'));
  assert.match(cloudflareHtml, /console\.example\.test/);
  assert.match(cloudflareHtml, /oabc-home/);
  assert.match(cloudflareHtml, /Protected with Access/);
  assert.match(cloudflareHtml, /data-action="save-remote-mode">Save mode/);

  const unconfigured = remoteStatusFixture();
  const unconfiguredHtml = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(unconfigured, true, 'cloudflare-tunnel'));
  assert.match(unconfiguredHtml, /Setup required/);
  assert.match(unconfiguredHtml, /Quick Tunnel is not supported/);
  assert.match(unconfiguredHtml, /data-action="save-remote-mode" disabled/);

  const activeCloudflareOptions = remoteStatusFixture().options.map((option: any) => option.mode === 'cloudflare-tunnel' ? { ...option, available: true } : option);
  const stoppedCloudflare = remoteStatusFixture({
    mode: 'cloudflare-tunnel',
    activeUrl: null,
    options: activeCloudflareOptions,
    cloudflare: { installed: true, configured: true, hostname: 'console.example.test', tunnelName: 'oabc-home', accessConfigured: true, running: false },
  });
  const stoppedHtml = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(stoppedCloudflare, true, 'cloudflare-tunnel'));
  assert.match(stoppedHtml, /console\.example\.test/, 'saved hostname is still shown as configuration');
  assert.match(stoppedHtml, /No active remote link/, 'a stopped tunnel must not fabricate an active link');
  assert.doesNotMatch(stoppedHtml, /data-action="copy-remote-link"/, 'a stopped tunnel must not expose a copy action');
  assert.doesNotMatch(stoppedHtml, /https:\/\/console\.example\.test/, 'a stopped tunnel must not fabricate an active URL');

  const unprotectedCloudflare = remoteStatusFixture({
    mode: 'cloudflare-tunnel',
    activeUrl: null,
    options: activeCloudflareOptions,
    cloudflare: { installed: true, configured: true, hostname: 'console.example.test', tunnelName: 'oabc-home', accessConfigured: false, running: true },
  });
  const unprotectedHtml = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(unprotectedCloudflare, true, 'cloudflare-tunnel'));
  assert.match(unprotectedHtml, /Not protected with Access/, 'unprotected Access is reported');
  assert.match(unprotectedHtml, /No active remote link/, 'an unprotected tunnel must not fabricate an active link');
  assert.doesNotMatch(unprotectedHtml, /data-action="copy-remote-link"/, 'an unprotected tunnel must not expose a copy action');
  assert.doesNotMatch(unprotectedHtml, /https:\/\/console\.example\.test/, 'an unprotected tunnel must not fabricate an active URL');

  const mismatch = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(remoteStatusFixture({ mismatch: 'observed funnel open' })));
  assert.match(mismatch, /does not match the saved mode/);

  const mobileOnly = english.slice(english.indexOf('Paired mobile app'));
  assert.doesNotMatch(mobileOnly, /data-action="(?:pair|open-pairing|pairing)|href=/);
});

test('Remote Access trust/exposure changes require a fresh per-action owner password in both shipped UIs', () => {
  assert.equal(ui.isPublicRemoteMode('tailscale-funnel'), true);
  assert.equal(ui.isPublicRemoteMode('cloudflare-tunnel'), true);
  assert.equal(ui.isPublicRemoteMode('tailscale-serve'), false);
  assert.equal(ui.isPublicRemoteMode('off'), false);
  assert.equal(ui.isOwnerReauthRemoteMode('tailscale-funnel'), true);
  assert.equal(ui.isOwnerReauthRemoteMode('tailscale-serve'), true);
  assert.equal(ui.isOwnerReauthRemoteMode('cloudflare-tunnel'), true);
  assert.equal(ui.isOwnerReauthRemoteMode('off'), false);

  assert.deepEqual(ui.buildRemoteModeRequest('tailscale-funnel', ''), { ok: false, reason: 'password-required' });
  assert.deepEqual(ui.buildRemoteModeRequest('cloudflare-tunnel'), { ok: false, reason: 'password-required' });
  assert.deepEqual(ui.buildRemoteModeRequest('live', 'Owner-Pass-8841'), { ok: false, reason: 'mode' });
  assert.deepEqual(ui.buildRemoteModeRequest('tailscale-serve'), { ok: false, reason: 'password-required' });
  assert.deepEqual(ui.buildRemoteModeRequest('off', 'ignored'), { ok: true, body: { mode: 'off' } });
  assert.deepEqual(ui.buildRemoteModeRequest('tailscale-serve', 'Owner-Pass-8841'), {
    ok: true,
    body: { mode: 'tailscale-serve', currentPassword: 'Owner-Pass-8841' },
  });
  assert.deepEqual(ui.buildRemoteModeRequest('tailscale-funnel', 'Owner-Pass-8841'), {
    ok: true,
    body: { mode: 'tailscale-funnel', currentPassword: 'Owner-Pass-8841' },
  });

  const status = remoteStatusFixture();
  const funnelSelected = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(status, true, 'tailscale-funnel'));
  assert.match(funnelSelected, /data-remote-current-password/);
  assert.match(funnelSelected, /type="password" data-remote-current-password autocomplete="current-password"/);
  assert.match(funnelSelected, /Used for this action only and never saved/);
  const serveSelected = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(remoteStatusFixture({ mode: 'off', activeUrl: null }), true, 'tailscale-serve'));
  assert.match(serveSelected, /data-remote-current-password/, 'a pending Tailscale Serve switch also needs the owner password');
  const remoteOnly = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(status, false, 'tailscale-funnel'));
  assert.doesNotMatch(remoteOnly, /data-remote-current-password/, 'remote devices never see the owner password field');

  // Legacy interface: per-action modal prompt, submitted only for this call.
  const appJs = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(appJs, /App\.remoteModeNeedsOwnerPassword/);
  assert.match(appJs, /App\.requestOwnerPassword/);
  assert.match(appJs, /body\.currentPassword = ownerPassword/);
  assert.match(appJs, /type="password" id="' \+ inputId/);
  assert.doesNotMatch(appJs, /localStorage[^\n]*password|sessionStorage[^\n]*password/i, 'owner password is never persisted by the UI');
});

test('remote re-auth and save errors are translated from structured codes (R1)', () => {
  const status = remoteStatusFixture();
  const render = (language: string, error: unknown, selectedMode = 'tailscale-funnel') => ui.renderReadOnlyPage(
    'settings', language, undefined, undefined, undefined, undefined,
    remoteSettings(status, true, selectedMode, { error }),
  );
  const failedEn = render('en', { code: 'OWNER_REAUTH_FAILED' });
  assert.match(failedEn, /Owner password needed/);
  assert.match(failedEn, /The owner password was incorrect/);
  assert.doesNotMatch(failedEn, /Connection status could not be read safely/, 'a password error is not a status read error');
  assert.doesNotMatch(failedEn, /[\u0E00-\u0E7F]/, 'EN mode never shows raw Thai server text');
  const failedTh = render('th', { code: 'OWNER_REAUTH_FAILED' });
  assert.match(failedTh, /รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง/);
  assert.match(render('en', { code: 'OWNER_REAUTH_REQUIRED' }), /Enter the owner password again/);
  assert.match(render('th', { code: 'OWNER_REAUTH_REQUIRED' }), /กรุณากรอกรหัสผ่านเจ้าของเครื่องอีกครั้ง/);
  assert.match(render('en', { code: 'RATE_LIMITED' }), /Too many password attempts/);
  assert.match(render('th', { code: 'RATE_LIMITED' }), /กรอกรหัสผ่านผิดหลายครั้งเกินไป/);
  const unknownEn = render('en', { code: 'remote-save-failed' });
  assert.match(unknownEn, /The mode could not be changed/);
  assert.doesNotMatch(unknownEn, /[\u0E00-\u0E7F]/, 'unknown save failures stay in EN');
  // A plain string remains the read-error path (HTTP/status failures).
  assert.match(render('en', 'HTTP 500'), /Connection status could not be read safely/);
});

test('empty owner password and non-reauth save failures render structured, bilingual headings (N1/N3)', () => {
  const status = remoteStatusFixture();
  const render = (language: string, error: unknown) => ui.renderReadOnlyPage(
    'settings', language, undefined, undefined, undefined, undefined,
    remoteSettings(status, true, 'tailscale-funnel', { error }),
  );

  // N1: the local empty-password guard stores a code, not a translated string.
  assert.match(
    oabcJs,
    /state\.remoteAccess\.error = \{\s*code: request\.reason === 'password-required' \? 'REMOTE_PASSWORD_REQUIRED'/,
    'the local password guard stores a structured code',
  );
  const emptyEn = render('en', { code: 'REMOTE_PASSWORD_REQUIRED' });
  assert.match(emptyEn, /Owner password needed/);
  assert.match(emptyEn, /Enter the owner password to change remote access trust or exposure/);
  assert.doesNotMatch(emptyEn, /Connection status could not be read safely/, 'an empty password is not a status read error');
  assert.doesNotMatch(emptyEn, /[\u0E00-\u0E7F]/, 'EN mode never shows Thai');
  const emptyTh = render('th', { code: 'REMOTE_PASSWORD_REQUIRED' });
  assert.match(emptyTh, /ต้องใช้รหัสผ่านเจ้าของเครื่อง/);
  assert.match(emptyTh, /เปลี่ยนความน่าเชื่อถือหรือการเปิดเผยการเข้าถึงระยะไกล/);

  // N3: every non-reauth save failure gets the generic heading, not "Owner
  // password needed". This includes OWNER_REAUTH_STALE, unknown 500s and
  // prerequisite 400s.
  for (const code of ['OWNER_REAUTH_STALE', 'UNKNOWN_SERVER_ERROR', 'prerequisite-failed']) {
    const en = render('en', { code });
    assert.match(en, /Change not saved/, code);
    assert.doesNotMatch(en, /Owner password needed/, code);
    assert.match(en, /The mode could not be changed/, code);
    assert.doesNotMatch(en, /[\u0E00-\u0E7F]/, code);
    const th = render('th', { code });
    assert.match(th, /บันทึกการเปลี่ยนแปลงไม่สำเร็จ/, code);
    assert.doesNotMatch(th, /ต้องใช้รหัสผ่านเจ้าของเครื่อง/, code);
  }
});

test('the owner password field is hidden after a successful switch and only shown for a pending public change (R2)', () => {
  const serveStatus = remoteStatusFixture();
  const pending = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(serveStatus, true, 'tailscale-funnel'));
  assert.match(pending, /data-remote-current-password/, 'a pending public switch asks for the owner password');
  const publicStatus = remoteStatusFixture({ mode: 'tailscale-funnel' });
  const afterPublicSwitch = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(publicStatus, true, 'tailscale-funnel'));
  assert.doesNotMatch(afterPublicSwitch, /data-remote-current-password/, 'no password field once the public mode is already current');
  const afterOffSwitch = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(serveStatus, true, 'tailscale-serve'));
  assert.doesNotMatch(afterOffSwitch, /data-remote-current-password/, 'private/off modes never show the password field');
  const offStatus = remoteStatusFixture({ mode: 'off', activeUrl: null });
  const offHtml = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(offStatus, true, 'off'));
  assert.doesNotMatch(offHtml, /data-remote-current-password/, 'switching to off hides the password field');
});

test('remote mismatch banner is translated from backend codes in EN and TH (R3)', () => {
  const openStatus = remoteStatusFixture({
    mode: 'off',
    activeUrl: null,
    mismatch: 'ตรวจพบประตูระยะไกลที่ยังเปิดอยู่ (Tailscale Funnel)',
    mismatchCode: 'unexpected-door-open',
    mismatchDoors: { unexpected: ['tailscale-funnel'], unverified: [] },
  });
  const openEn = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(openStatus, true, 'off'));
  assert.match(openEn, /These remote doors are still open \(Tailscale Funnel\)/);
  assert.match(openEn, /saved mode is Off · This PC only/);
  assert.doesNotMatch(openEn, /[\u0E00-\u0E7F]/, 'EN mismatch banner never shows Thai server text');
  const openTh = ui.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, remoteSettings(openStatus, true, 'off'));
  assert.match(openTh, /ประตูระยะไกลเหล่านี้ยังเปิดอยู่/);
  const unverifiedStatus = remoteStatusFixture({
    mismatch: 'ตรวจสอบสถานะประตูไม่ได้',
    mismatchCode: 'door-unverified',
    mismatchDoors: { unexpected: [], unverified: ['tailscale-serve'] },
  });
  assert.match(
    ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(unverifiedStatus, true, 'off')),
    /could not be verified \(Tailscale Serve\)/,
  );
  const bothStatus = remoteStatusFixture({
    mismatchCode: 'unexpected-door-open-and-unverified',
    mismatchDoors: { unexpected: ['tailscale-funnel'], unverified: ['tailscale-serve'] },
  });
  assert.match(
    ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(bothStatus)),
    /still open \(Tailscale Funnel\) and others could not be verified \(Tailscale Serve\)/,
  );
  // Legacy payload without a code must still avoid Thai in EN mode.
  const legacyEn = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(remoteStatusFixture({ mismatch: 'สถานะไม่ตรง' })));
  assert.match(legacyEn, /does not match the saved mode\. Check status again/);
  assert.doesNotMatch(legacyEn, /[\u0E00-\u0E7F]/, 'code-less mismatch stays English in EN mode');
});

test('remote-access status exposes structured mismatch codes and doors (R3 backend)', async () => {
  const dataDir = await createSuiteTempDir('remote-mismatch-');
  const runner: CliRunner = async (file, args) => {
    if (file === 'tailscale') {
      const key = args.join(' ');
      if (key === 'version') return { stdout: '1.104.7\n', stderr: '' };
      if (key === 'status --json') return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'node.tailnet.ts.net.' } }), stderr: '' };
      if (key === 'funnel status --json') {
        return {
          stdout: JSON.stringify({
            TCP: { '443': { HTTPS: true } },
            Web: { 'node.tailnet.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
            AllowFunnel: { 'node.tailnet.ts.net:443': true },
          }),
          stderr: '',
        };
      }
      if (key === 'serve status --json') return { stdout: '{}', stderr: '' };
      throw new Error(`unexpected Tailscale call ${key}`);
    }
    if (file === 'cloudflared') throw Object.assign(new Error('not installed'), { code: 'ENOENT' });
    throw new Error(`unexpected CLI ${file}`);
  };
  try {
    const store = new Store(dataDir);
    await store.init();
    const settings = await store.getSettings();
    assert.equal(settings.remoteAccess.mode, 'off');
    const status = await getRemoteAccessStatus(settings, runner);
    assert.equal(status.mismatchCode, 'unexpected-door-open');
    assert.deepEqual(status.mismatchDoors, { unexpected: ['tailscale-funnel'], unverified: [] });
    assert.match(status.mismatch ?? '', /Tailscale Funnel/);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('only an explicit live-install marker outside a test/dev harness selects the real provider (A)', async () => {
  const tempDir = await createSuiteTempDir('remote-guard-unit-');
  const harnessFree = { env: {}, execArgv: [], argv: ['node', 'dist/server.js'] };
  const liveDir = path.join(tempDir, 'installed-data');
  const noMarkerDir = path.join(tempDir, 'no-marker');
  const malformedDir = path.join(tempDir, 'malformed-marker');
  const directoryMarkerDir = path.join(tempDir, 'directory-marker');
  try {
    await mkdir(liveDir, { recursive: true });
    await writeFile(path.join(liveDir, LIVE_INSTALL_MARKER_FILE), JSON.stringify({ live: true }));
    await mkdir(noMarkerDir, { recursive: true });
    await mkdir(malformedDir, { recursive: true });
    await writeFile(path.join(malformedDir, LIVE_INSTALL_MARKER_FILE), '{not json');
    await mkdir(directoryMarkerDir, { recursive: true });
    await mkdir(path.join(directoryMarkerDir, LIVE_INSTALL_MARKER_FILE), { recursive: true });

    // A valid marker is the only live identity: no homedir/cwd/.git/env
    // inference is allowed to create or suppress it.
    assert.equal(hasLiveInstallMarker(liveDir), true);
    assert.equal(isLiveDataDir({ dataDir: liveDir, ...harnessFree }), true);
    assert.equal(remoteAccessProviderMode({ dataDir: liveDir, ...harnessFree }), 'live');

    // Missing, malformed and non-regular markers fail closed.
    assert.equal(isLiveDataDir({ dataDir: noMarkerDir, ...harnessFree }), false);
    assert.equal(remoteAccessProviderMode({ dataDir: noMarkerDir, ...harnessFree }), 'fake');
    assert.equal(isLiveDataDir({ dataDir: malformedDir, ...harnessFree }), false);
    assert.equal(remoteAccessProviderMode({ dataDir: malformedDir, ...harnessFree }), 'fake');
    assert.equal(isLiveDataDir({ dataDir: directoryMarkerDir, ...harnessFree }), false);
    assert.equal(remoteAccessProviderMode({ dataDir: directoryMarkerDir, ...harnessFree }), 'fake');

    // Every test/dev/harness signal wins over a valid marker.
    const harnessCases: Array<[string, Parameters<typeof isTestOrDevRuntime>[0]]> = [
      ['NODE_ENV=test', { env: { NODE_ENV: 'test' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['NODE_ENV=development', { env: { NODE_ENV: 'development' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['NODE_ENV=dev', { env: { NODE_ENV: 'dev' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['VITEST', { env: { VITEST: '1' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['JEST_WORKER_ID', { env: { JEST_WORKER_ID: '1' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['ORCA_CONSOLE_TEST', { env: { ORCA_CONSOLE_TEST: '1' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['node --test', { env: {}, execArgv: ['--test'], argv: ['node'] }],
      ['*.test.js entrypoint', { env: {}, execArgv: [], argv: ['node', 'dist-test/oabc-ui.test.js'] }],
      ['Tauri dev', { env: { TAURI_DEV: '1' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['Tauri debug build', { env: { TAURI_ENV_DEBUG: '1' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
      ['desktop dev bridge', { env: { ORCA_CONSOLE_DESKTOP_DEV: '1' }, execArgv: [], argv: ['node', 'dist/server.js'] }],
    ];
    for (const [label, harness] of harnessCases) {
      assert.equal(isTestOrDevRuntime(harness), true, label);
      assert.equal(isLiveDataDir({ dataDir: liveDir, ...harness }), false, label);
      assert.equal(remoteAccessProviderMode({ dataDir: liveDir, ...harness }), 'fake', label);
    }

    // An environment override must never neutralise a harness signal, and an
    // explicit fake still wins over a valid marker.
    assert.equal(
      remoteAccessProviderMode({ dataDir: liveDir, env: { ORCA_CONSOLE_REMOTE_ACCESS: 'live', NODE_ENV: 'test' } }),
      'fake',
      'ORCA_CONSOLE_REMOTE_ACCESS=live must not escape NODE_ENV=test',
    );
    assert.equal(
      remoteAccessProviderMode({ dataDir: liveDir, env: { ORCA_CONSOLE_REMOTE_ACCESS: 'live', ORCA_CONSOLE_DESKTOP_DEV: '1' } }),
      'fake',
    );
    assert.equal(
      remoteAccessProviderMode({ ...harnessFree, dataDir: liveDir, env: { ORCA_CONSOLE_REMOTE_ACCESS: 'fake' } }),
      'fake',
      'an explicit fake override always wins',
    );
    assert.equal(
      remoteAccessProviderMode({ ...harnessFree, dataDir: noMarkerDir, env: { ORCA_CONSOLE_REMOTE_ACCESS: 'live' } }),
      'fake',
      'the env override cannot invent a missing marker',
    );

    let injectedCalls = 0;
    const injected: CliRunner = async () => {
      injectedCalls += 1;
      return { stdout: '', stderr: '' };
    };
    const honoured = resolveRemoteAccessCliRunner({ dataDir: tempDir, runner: injected });
    await honoured('tailscale', ['version']);
    assert.equal(injectedCalls, 1, 'an explicit unit-test-injected runner is preserved');

    const guarded = resolveRemoteAccessCliRunner({
      dataDir: liveDir,
      env: { NODE_ENV: 'test' },
      execArgv: [],
      argv: ['node', 'dist/server.js'],
    });
    await assert.rejects(
      () => guarded('cloudflared', ['--version']),
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    const fake = createFakeRemoteAccessRunner();
    await assert.rejects(
      () => fake('tailscale', ['funnel', '--bg', 'http://127.0.0.1:3000']),
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('a symlink or junction to a directory with a live marker stays fake (A)', async () => {
  const tempDir = await createSuiteTempDir('remote-guard-link-');
  const harnessFree = { env: {}, execArgv: [], argv: ['node', 'dist/server.js'] };
  const targetDir = path.join(tempDir, 'real-install');
  const linkDir = path.join(tempDir, 'linked-install');
  try {
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, LIVE_INSTALL_MARKER_FILE), JSON.stringify({ live: true }));
    let linked = false;
    try {
      fs.symlinkSync(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'UNKNOWN') throw error;
    }
    if (linked) {
      // The target itself is a legitimate live install...
      assert.equal(hasLiveInstallMarker(targetDir), true);
      // ...but the alias path has a reparse point in its ancestry.
      assert.equal(hasLiveInstallMarker(linkDir), false);
      assert.equal(isLiveDataDir({ dataDir: linkDir, ...harnessFree }), false);
      assert.equal(remoteAccessProviderMode({ dataDir: linkDir, ...harnessFree }), 'fake');
    }

    // A symlinked marker file must also be rejected, even inside a real dir.
    const symlinkMarkerDir = path.join(tempDir, 'symlink-marker');
    await mkdir(symlinkMarkerDir, { recursive: true });
    const markerTarget = path.join(tempDir, 'outside-marker.json');
    await writeFile(markerTarget, JSON.stringify({ live: true }));
    try {
      fs.symlinkSync(markerTarget, path.join(symlinkMarkerDir, LIVE_INSTALL_MARKER_FILE), 'file');
      assert.equal(hasLiveInstallMarker(symlinkMarkerDir), false);
      assert.equal(remoteAccessProviderMode({ dataDir: symlinkMarkerDir, ...harnessFree }), 'fake');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'UNKNOWN') throw error;
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('a temporary DATA_DIR never invokes the real Tailscale/Cloudflare binaries, even with a valid owner password (A)', async () => {
  const dataDir = await createSuiteTempDir('remote-guard-server-');
  const tailscaleMarker = path.join(dataDir, 'tailscale-called.txt');
  const cloudflaredMarker = path.join(dataDir, 'cloudflared-called.txt');
  const sentinelScript = path.join(dataDir, 'sentinel.cjs');
  // Invocation-independent sentinel: every intercepted CLI spawn runs the real
  // Node executable with this script *first*, so the marker is written for any
  // argument shape (`--version`, `serve`, `funnel`, `tunnel`, ...). An
  // exe-copy sentinel cannot do this: `node.exe --version` is handled by Node
  // before any preload, so that argument shape would never run the script.
  await writeFile(
    sentinelScript,
    [
      "const fs = require('node:fs');",
      "const marker = process.env.ORCA_CONSOLE_SENTINEL_MARKER;",
      "const cli = process.env.ORCA_CONSOLE_SENTINEL_CLI || 'unknown';",
      "if (marker) fs.writeFileSync(marker, cli + ' ' + process.argv.slice(2).join(' '));",
      '',
    ].join('\n'),
  );
  // Spawn interception at the single seam the production runner uses. It is
  // independent of the executable name, PATH and argument shape.
  const childProcessModule = localRequire('node:child_process') as { execFile: (...args: any[]) => any };
  const originalExecFile = childProcessModule.execFile;
  const spawnLog: Array<{ file: string; args: string[] }> = [];
  const cliName = (file: string): string =>
    path.basename(String(file)).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  childProcessModule.execFile = (file: string, args: string[] = [], options?: any, callback?: any) => {
    if (typeof options === 'function') {
      callback = options;
      options = undefined;
    }
    const cli = cliName(file);
    if (cli !== 'tailscale' && cli !== 'cloudflared') {
      return originalExecFile(file, args, options, callback);
    }
    spawnLog.push({ file: String(file), args: [...args] });
    const marker = cli === 'tailscale' ? tailscaleMarker : cloudflaredMarker;
    return originalExecFile(
      process.execPath,
      [sentinelScript, ...args],
      {
        ...(options ?? {}),
        env: {
          ...process.env,
          ORCA_CONSOLE_SENTINEL_MARKER: marker,
          ORCA_CONSOLE_SENTINEL_CLI: cli,
        },
      },
      callback,
    );
  };
  let server: import('node:http').Server | undefined;
  try {
    // Positive controls: the unguarded production runner must reach BOTH
    // sentinels for realistic, different argument shapes. Without these, "no
    // marker" below would not prove the sentinels were reachable at all.
    await defaultCliRunner('tailscale', ['serve', 'status', '--json']);
    assert.equal(fs.existsSync(tailscaleMarker), true, 'positive control: the unguarded runner fires the Tailscale sentinel');
    assert.match(await readFile(tailscaleMarker, 'utf8'), /^tailscale serve status --json$/);
    await defaultCliRunner('tailscale', ['funnel', '--bg', 'http://127.0.0.1:3000']);
    assert.match(await readFile(tailscaleMarker, 'utf8'), /^tailscale funnel --bg http:\/\/127\.0\.0\.1:3000$/);
    await rm(tailscaleMarker, { force: true });

    await defaultCliRunner('cloudflared', ['tunnel', 'run', '--token', 'sentinel']);
    assert.equal(fs.existsSync(cloudflaredMarker), true, 'positive control: the unguarded runner fires the Cloudflare sentinel');
    assert.match(await readFile(cloudflaredMarker, 'utf8'), /^cloudflared tunnel run --token sentinel$/);
    await defaultCliRunner('cloudflared', ['--version']);
    assert.match(await readFile(cloudflaredMarker, 'utf8'), /^cloudflared --version$/);
    await rm(cloudflaredMarker, { force: true });

    assert.deepEqual(
      spawnLog.map((entry) => cliName(entry.file)).sort(),
      ['cloudflared', 'cloudflared', 'tailscale', 'tailscale'],
      'both sentinels were invoked by the unguarded runner',
    );
    spawnLog.length = 0;

    const store = new Store(dataDir);
    await store.init();
    const started = await startServerV2(store, { port: 0, publicDir: path.join(projectRoot, 'public') });
    server = started.server;
    const baseUrl = `http://${started.host}:${started.port}`;
    const password = 'Remote-Guard-Owner-8841';
    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(setup.status, 200);
    const setCookie = typeof setup.headers.getSetCookie === 'function'
      ? setup.headers.getSetCookie()[0]
      : setup.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];

    const statusResponse = await fetch(`${baseUrl}/api/remote-access`, { headers: { cookie } });
    assert.equal(statusResponse.status, 200);
    const statusBody = await statusResponse.json() as any;
    assert.equal(statusBody.status.tailscale.installed, false, 'the fake provider reports Tailscale absent');
    assert.equal(statusBody.status.tailscale.installation, 'not-installed');
    assert.equal(statusBody.status.cloudflare.installed, false);
    assert.equal(statusBody.status.options.every((option: any) => option.mode === 'off' || option.available === false), true);
    assert.equal(spawnLog.length, 0, 'reading status on a non-live DATA_DIR must not attempt a CLI spawn');
    assert.equal(fs.existsSync(tailscaleMarker), false, 'tailscale marker stays absent after the status read');
    assert.equal(fs.existsSync(cloudflaredMarker), false, 'cloudflared marker stays absent after the status read');

    const switchResponse = await fetch(`${baseUrl}/api/remote-access/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ mode: 'tailscale-funnel', currentPassword: password }),
    });
    assert.equal(switchResponse.status, 400, 'the fake provider refuses to open a real public door');
    const switchBody = await switchResponse.json() as any;
    assert.equal(switchBody.status.mode, 'off');
    assert.equal(spawnLog.length, 0, 'POST /api/remote-access/mode must not attempt a CLI spawn (0 invocations of either binary)');
    assert.equal(fs.existsSync(tailscaleMarker), false, 'tailscale must never be spawned from a non-live DATA_DIR');
    assert.equal(fs.existsSync(cloudflaredMarker), false, 'cloudflared must never be spawned from a non-live DATA_DIR');
    const settings = await store.getSettings();
    assert.equal(settings.remoteAccess.mode, 'off', 'the saved mode is unchanged after the refused switch');
  } finally {
    childProcessModule.execFile = originalExecFile;
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('Notifications stays readable at the 195px mobile 200% viewport (R4)', () => {
  const english = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'notifications', query: '', notifications: { backupFailure: true, quotaStop: true } },
  });
  assert.match(english, /data-settings-category="notifications"[^>]*>Notifications</);
  assert.match(english, /<h2>Notifications<\/h2>/);
  // Single-column settings nav and normal (not anywhere) wrapping below 520px.
  const narrow = /@media \(max-width: 520px\) \{([\s\S]*?)\n\}/.exec(oabcCss);
  assert.ok(narrow, 'the 520px media query exists');
  const block = narrow![1];
  assert.match(block, /#oabcSurface \.oabc-settings-nav \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(block, /#oabcSurface \.oabc-settings-category,[\s\S]*?overflow-wrap: normal;[\s\S]*?word-break: normal;[\s\S]*?hyphens: none;/);
  assert.match(block, /#oabcSurface \.oabc-settings-heading h2/);
  // Global anywhere-wrapping stays available for prose, but not for these labels.
  assert.match(oabcCss, /#oabcSurface \{[\s\S]*?overflow-wrap: anywhere;/);
});

test('generic notification preview is allowlisted, localized, data-free and deduplicated by transition/resource', () => {
  const seen = new Set<string>();
  const backup = ui.emitGenericNotificationPreview('backupFailure', 'job-1', 'failed-1', seen, 'en');
  assert.deepEqual(backup, {
    title: 'Backup needs attention',
    body: 'A local backup event needs attention. Open OABC to review.',
  });
  assert.equal(ui.emitGenericNotificationPreview('backupFailure', 'job-1', 'failed-1', seen, 'en'), null);
  assert.deepEqual(ui.emitGenericNotificationPreview('backupFailure', 'job-1', 'failed-2', seen, 'en'), backup);
  assert.equal(ui.emitGenericNotificationPreview('quotaStop', '../private', 'stopped-1', seen, 'en'), null);
  const thai = ui.emitGenericNotificationPreview('quotaStop', 'provider-1', 'stopped-1', seen, 'th');
  assert.deepEqual(thai, {
    title: 'ถึงเกณฑ์ความปลอดภัยของโควตา',
    body: 'ยืนยันแล้วว่าโควตาถึงเกณฑ์ความปลอดภัย เปิด OABC เพื่อดูรายละเอียด.',
  });
  assert.doesNotMatch(JSON.stringify([backup, thai]), /job-1|provider-1|failed-1|stopped-1/);
  assert.equal(ui.emitGenericNotificationPreview('needsYou', 'item-1', 'transition-1', seen, 'en'), null);
});

test('template and scaffold previews are fixed, collision-aware and never apply writes', () => {
  const bot = ui.renderReadOnlyPage('bots', 'en', undefined, 'iris', 'identity', undefined, { templatePreview: 'bot-template' });
  assert.match(bot, /Review bot template/);
  assert.match(bot, /skills\/orca-review\/SKILL\.md · create-only/);
  assert.match(bot, /bot\.json \/ AGENTS\.md \/ CLAUDE\.md · protected, untouched/);
  assert.match(bot, /Verified transaction required/);
  assert.match(bot, /Apply · Coming soon/);
  assert.match(bot, /data-action="close-template-preview"/);
  const project = ui.renderReadOnlyPage('projects', 'en', 'atlas', undefined, undefined, undefined, { templatePreview: 'project-scaffold' });
  assert.match(project, /Review project scaffold/);
  assert.match(project, /Startup\.md · create only/);
  assert.match(project, /Existing files or tracked backup paths · block the plan/);
  assert.doesNotMatch(project, /data-action="apply-template"/);
  assert.doesNotMatch(bot, /data-action="apply-template"/);
  const unknown = ui.renderReadOnlyPage('projects', 'en', 'atlas', undefined, undefined, undefined, { templatePreview: 'unknown' });
  assert.doesNotMatch(unknown, /role="dialog"/);
});

test('Copy item number falls back to a selected textarea when the clipboard fails', async () => {
  assert.equal(ui.formatItemNumber(3104), '#3104');
  assert.equal(ui.formatItemNumber('#3104'), '#3104');
  assert.equal(ui.formatItemNumber('3104'), '#3104');
  assert.equal(ui.formatItemNumber(0), '');
  assert.equal(ui.formatItemNumber('abc'), '');
  assert.equal(ui.formatItemNumber(1000000), '');

  const fakeDocument = {
    createElement() {
      return { value: '', setAttribute() {}, style: {}, select() {} };
    },
    body: {
      appendChild() {},
      removeChild() {},
    },
    execCommand(command: string) {
      return command === 'copy';
    },
  };
  const rejectedClipboard = {
    navigator: { clipboard: { writeText: () => Promise.reject(new Error('denied')) } },
    document: fakeDocument,
  };
  const fallback = await ui.copyItemNumber(3104, rejectedClipboard);
  assert.deepEqual(fallback, { ok: true, method: 'textarea', text: '#3104' });

  const accepted = await ui.copyItemNumber(3104, {
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    document: fakeDocument,
  });
  assert.deepEqual(accepted, { ok: true, method: 'clipboard', text: '#3104' });

  const missing = await ui.copyItemNumber(3104, {});
  assert.deepEqual(missing, { ok: false, method: 'none', text: '#3104' });
});

test('Home data is synthetic, validated fail-closed and never read from live APIs', () => {
  const checked = ui.validateHomeFixture(fixture);
  assert.equal(checked.ok, true);
  assert.equal(fixture.synthetic, true);
  assert.equal(fixture.state, 'ready');
  assert.equal(fixture.needsYou.length, 2);
  assert.deepEqual(fixture.needsYou.map((item: any) => item.itemNumber), [3104, 3107]);
  assert.equal(ui.FIXTURE_URL, '/oabc-home-preview.json');

  const badState = clone(fixture);
  badState.state = 'live';
  assert.deepEqual(ui.validateHomeFixture(badState), { ok: false, reason: 'fixture-state' });

  const notSynthetic = clone(fixture);
  notSynthetic.synthetic = false;
  assert.equal(ui.validateHomeFixture(notSynthetic).ok, false);

  const email = clone(fixture);
  email.needsYou[0].title.en = 'Contact owner@example.test';
  assert.deepEqual(ui.validateHomeFixture(email), { ok: false, reason: 'item-title' });

  const url = clone(fixture);
  url.quota[0].detail.en = 'Read from https://example.test/live';
  assert.deepEqual(ui.validateHomeFixture(url), { ok: false, reason: 'quota-detail' });

  const badNumber = clone(fixture);
  badNumber.needsYou[0].itemNumber = 0;
  assert.deepEqual(ui.validateHomeFixture(badNumber), { ok: false, reason: 'item-number' });

  const badOptions = clone(fixture);
  badOptions.needsYou[0].options.th = ['ก่อนนำร่อง'];
  assert.deepEqual(ui.validateHomeFixture(badOptions), { ok: false, reason: 'item-options-length' });

  const badProgress = clone(fixture);
  badProgress.quota[2].progress.value = 120;
  assert.deepEqual(ui.validateHomeFixture(badProgress), { ok: false, reason: 'quota-progress' });

  const apiPaths = Array.from(new Set(Array.from(oabcJs.matchAll(/'(\/api\/[^']+)'/g), (match) => match[1])));
  assert.deepEqual(apiPaths.sort(), ['/api/oabc/events', '/api/oabc/snapshot', '/api/remote-access', '/api/remote-access/mode'], 'only authenticated read-only live routes and the existing remote-access routes are called');
  assert.equal(/new EventSource\s*\(/i.test(oabcJs), false, 'the constructor is resolved from the window for testability');
  assert.match(oabcJs, /new EventSourceCtor\(EVENTS_URL\)/, 'live refresh subscribes to the snapshot event stream');
  assert.match(oabcJs, /visibilitychange/, 'returning to the window refreshes the snapshot');
  assert.match(oabcJs, /beforeunload/, 'unload tears down the live subscription');
  const urlLiterals = oabcJs.match(/https?:\/\//g) || [];
  assert.equal(urlLiterals.length, 2, 'only the planned Help destination and its exact origin are present; active links come from server status');
  assert.equal(urlLiterals.every((literal) => literal === 'https://'), true, 'no plain http literal');
  assert.match(oabcJs, /https:\/\/github\.com\/4ek-1\/orca-agentic-bot-console\/issues\/new/);
});

test('Empty and offline fixture states stay honest and read-only', () => {
  const empty = clone(fixture);
  empty.state = 'empty';
  empty.needsYou = [];
  const emptyView = ui.createHomeView(empty, 'en');
  assert.equal(emptyView.ok, true);
  const emptyHtml = ui.renderHome(emptyView.model);
  assert.match(emptyHtml, /No items need a reply\./);
  assert.match(emptyHtml, /<div class="oabc-grid oabc-grid-home"><section class="oabc-panel"/);

  const offline = clone(fixture);
  offline.state = 'offline';
  offline.source.offline = true;
  const offlineView = ui.createHomeView(offline, 'en');
  assert.equal(offlineView.ok, true);
  assert.equal(offlineView.model.stale, true);
  const offlineHtml = ui.renderHome(offlineView.model);
  assert.match(offlineHtml, /Stale · 08:42 ICT/);
  assert.match(offlineHtml, /Showing the last available items\./);
  assert.equal(/Open in Orca/.test(offlineHtml), true);
  assert.equal(/disabled aria-disabled="true"/.test(offlineHtml), true);
});

test('Projects, Bots, Tools, Settings and Help pages expose the current safe surfaces', () => {
  const projects = ui.renderReadOnlyPage('projects', 'en');
  assert.match(projects, /Local projects/);
  assert.match(projects, /Atlas Index/);
  assert.match(projects, /Skills & Memory/);
  assert.match(projects, /Project skills/);
  assert.match(projects, /3 indexed/);
  assert.match(projects, /Preview scaffold/);
  assert.equal((projects.match(/data-action="select-project"/g) || []).length, 3);
  assert.equal(/href=/.test(projects), false);
  const cedar = ui.renderReadOnlyPage('projects', 'en', 'cedar');
  assert.match(cedar, /Cedar Archive/);
  assert.match(cedar, /Inherited · active profile/);
  assert.match(cedar, /aria-pressed="true"/);
  assert.doesNotMatch(cedar, /#3104/);
  assert.deepEqual(ui.filterProjectChoices('maple'), ['maple']);
  assert.deepEqual(ui.filterProjectChoices('เวิร์กสเปซ'), ['atlas', 'cedar', 'maple']);

  const bots = ui.renderReadOnlyPage('bots', 'th');
  assert.match(bots, /ข้อมูลตัวอย่าง/);
  assert.match(bots, /Celadon/);
  assert.match(bots, /ขอบเขตการกู้คืน · #3107/);
  assert.match(bots, /ซิงก์จาก Orca · เร็ว ๆ นี้/);
  assert.equal((bots.match(/data-action="view-bot"/g) || []).length, 3);
  const iris = ui.renderReadOnlyPage('bots', 'en', undefined, 'iris');
  assert.match(iris, /Local bot · demo-iris · Atlas review/);
  assert.match(iris, /Read-only source/);
  assert.match(iris, /Review template/);
  assert.match(iris, /aria-selected="true"/);
  assert.match(ui.renderReadOnlyPage('bots', 'th', undefined, 'celadon', 'skills'), /สกิลส่วนกลาง/);
  assert.match(ui.renderReadOnlyPage('bots', 'en', undefined, 'juniper', 'backup'), /No preview snapshot/);
  assert.equal(/href=/.test(iris), false);

  const tools = ui.renderReadOnlyPage('tools', 'en');
  assert.match(tools, /Live local workspaces on this PC/);
  assert.doesNotMatch(tools, /Actions are disabled in this chunk|Runtime transactions arrive in a later chunk/);
  assert.match(tools, /No files are read, written, or deleted/);
  assert.match(tools, /data-action="open-backup-workspace" data-legacy-focus="backup-settings" class="oabc-primary">Backup settings</);
  assert.match(tools, /data-action="open-backup-workspace" data-legacy-focus="restore">Restore preview</);
  assert.match(tools, /data-action="open-backup-workspace" data-legacy-focus="rules">Bot Rules</);
  assert.match(tools, /data-action="open-backup-workspace" data-legacy-focus="backup-status">Backup status &amp; cleanup</);
  assert.equal((tools.match(/<button/g) || []).length, 4, 'Tools exposes direct live workspace actions');
  assert.equal(/Confirm cleanup|<button[^>]*disabled|href=/.test(tools), false, 'Tools actions are real links to the live workspace, not disabled or external links');

  const settings = ui.renderReadOnlyPage('settings', 'th');
  assert.match(settings, /data-settings-category="advanced"/);
  assert.match(ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, { settings: { category: 'advanced' } }), /Advanced · Access/);
  assert.match(settings, /data-action="open-legacy" data-legacy-tab="settings"/);
  assert.match(settings, /ใช้ปุ่มส่วนหัวเพื่อเปลี่ยนภาษา EN\/TH และธีมสว่าง\/มืด\/ตามระบบ/);
  const help = ui.renderReadOnlyPage('help', 'en');
  assert.match(help, /Validated issue draft preview/);
  assert.match(help, /OABC issue report/);
  assert.match(help, /Open GitHub · Unavailable/);
  assert.doesNotMatch(help, /2\.1\.0-demo|\bP2\b/);
});

test('Bots backup tab presents restore as a disabled Coming soon card in both locales', () => {
  const cases = [
    { lang: 'en', title: 'Restore from backup', button: 'Restore · Coming soon', description: /Restore is unavailable in P2/ },
    { lang: 'th', title: 'กู้คืนจากข้อมูลสำรอง', button: 'กู้คืน · เร็ว ๆ นี้', description: /การกู้คืนยังใช้ไม่ได้ใน P2/ },
  ];
  for (const item of cases) {
    const html = ui.renderReadOnlyPage('bots', item.lang, undefined, 'juniper', 'backup');
    assert.match(html, /data-restore-coming-soon="disabled"/);
    assert.match(html, /aria-labelledby="oabcRestoreTitle"/);
    assert.match(html, new RegExp(`<h3 id="oabcRestoreTitle">${item.title}`));
    assert.match(html, item.description);
    assert.match(html, /id="oabcRestoreDescription"/);
    assert.match(html, />Coming soon<|>เร็ว ๆ นี้</);
    const card = html.match(/<section class="oabc-restore-coming-soon"[\s\S]*?<\/section>/);
    assert.ok(card, 'restore card must render in the backup tab');
    const markup = card[0];
    const button = markup.match(new RegExp(`<button[^>]*>${item.button.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</button>`));
    assert.ok(button, 'restore action must be a real button with a localized accessible name');
    assert.match(button[0], /type="button"/);
    assert.match(button[0], / disabled/);
    assert.match(button[0], /aria-disabled="true"/);
    assert.match(button[0], /aria-describedby="oabcRestoreDescription"/);
    assert.doesNotMatch(button[0], /data-action|href=|onclick|tabindex=/);
    assert.doesNotMatch(markup, /<a\b|tabindex=|data-action=|open-legacy/);
    assert.equal(/data-action="[^"]*restore[^"]*"/i.test(html), false);
  }
  assert.equal(OABC_FEATURE_FLAGS.backupRestore.defaultValue, false);
  assert.equal(defaultFeatureFlags().isEnabled('backupRestore'), false);
  assert.deepEqual(defaultFeatureFlags().enabledWriteFlags(), []);
});

test('Fixture strings are escaped in rendered HTML', () => {
  const injected = clone(fixture);
  injected.needsYou[0].title.en = '<img src=x onerror="alert(1)">';
  const view = ui.createHomeView(injected, 'en');
  assert.equal(view.ok, true);
  const html = ui.renderHome(view.model);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'), true);
});

test('The shell keeps the legacy console reachable and documented', () => {
  for (const marker of [
    'id="auth"',
    'id="pairForm"',
    'id="passwordForm"',
    'id="quotaStrip"',
    'id="view"',
    'id="bottomnav"',
    'data-tab="settings"',
    'id="logout"',
    'id="oabcBackHome"',
  ]) {
    assert.equal(indexHtml.includes(marker), true, marker);
  }
  assert.match(indexHtml, /id="legacySurface" class="hidden"/);
  assert.match(indexHtml, /<script src="\/oabc\.js"><\/script>/);
  assert.match(indexHtml, /<link rel="stylesheet" href="\/oabc\.css">/);
  assert.match(oabcJs, /function showLegacy/);
  assert.equal(/14B8A6/i.test(oabcCss + oabcJs), false, 'no retired teal accent');
});

test('P2 migration keeps a legacy owner login, skips setup, and serves the existing console on a temp DATA_DIR', async () => {
  const dataDir = await createSuiteTempDir('oabc-p2-migration-');
  const existingPassword = 'Legacy-Migration-Password-8841';
  const replacementPassword = 'Should-Not-Replace-8841';
  let server: import('node:http').Server | undefined;
  try {
    await mkdir(path.join(dataDir, 'profiles'), { recursive: true });
    const credentials = await hashPasswordAsync(existingPassword);
    const legacySettings = {
      schemaVersion: 1,
      optionsPath: path.join(dataDir, 'options.json'),
      coordinatorProvider: 'claude',
      passwordHash: credentials.hash,
      passwordSalt: credentials.salt,
      server: { port: 3100, tailscaleUrl: 'https://fixture.tailnet.invalid' },
      desktop: { autoStart: false, minimizeToTray: true, autoCheckUpdates: false },
      globalBlocked: [{ id: 'blk-legacy', provider: 'codex', model: '*', effort: 'ultra' }],
    };
    await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(legacySettings));

    const nativeStager = await createNativeStagerConfig();
    const store = new Store(dataDir, { nativeStager });
    await store.init();
    const migrated = await store.getSettings();
    assert.equal(migrated.schemaVersion, 2);
    assert.equal(migrated.passwordHash, credentials.hash);
    assert.equal(migrated.passwordSalt, credentials.salt);
    assert.equal(migrated.server.bindHost, '127.0.0.1');
    assert.equal(migrated.server.port, 3100);
    assert.equal(migrated.remoteAccess.mode, 'off');
    assert.equal(migrated.globalBlocked[0].id, 'blk-legacy');

    const backupName = (await readdir(path.join(dataDir, 'backups'))).find((name) => name.startsWith('pre-v2-'));
    assert.ok(backupName, 'migration should preserve a pre-change settings snapshot');
    assert.equal(JSON.parse(await readFile(path.join(dataDir, 'backups', backupName, 'settings.json'), 'utf8')).schemaVersion, 1);

    const started = await startServerV2(store, { port: 0, publicDir: path.join(projectRoot, 'public') });
    server = started.server;
    const baseUrl = `http://${started.host}:${started.port}`;
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json() as { ok: boolean }).ok, true);

    const beforeLogin = await fetch(`${baseUrl}/api/auth-state`);
    const beforeLoginState = await beforeLogin.json() as Record<string, unknown>;
    assert.equal(beforeLoginState.needsSetup, false);
    assert.equal(beforeLoginState.hasPassword, true);
    assert.equal(beforeLoginState.setupRequiredOnPc, undefined);

    const setupAgain = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: replacementPassword }),
    });
    assert.equal(setupAgain.status, 409, 'existing credentials must make setup skip rather than replace the password');

    const login = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: existingPassword }),
    });
    assert.equal(login.status, 200, 'legacy owner password should remain usable after migration');
    const setCookie = typeof login.headers.getSetCookie === 'function'
      ? login.headers.getSetCookie()[0]
      : login.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];
    assert.match(cookie, /^orca_session=/);

    const authenticatedState = await fetch(`${baseUrl}/api/auth-state`, { headers: { cookie } });
    const authenticated = await authenticatedState.json() as Record<string, unknown>;
    assert.equal(authenticated.authenticated, true);
    assert.equal(authenticated.needsSetup, false);
    const legacyPage = await fetch(`${baseUrl}/index.html`, { headers: { cookie } });
    const html = await legacyPage.text();
    assert.equal(legacyPage.status, 200);
    assert.match(html, /id="legacySurface"/);
    assert.match(html, /id="oabcSurface"/);
  } finally {
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('OABC Remote Access uses the existing authenticated PC-only routes with an injected fixture CLI runner', async () => {
  const dataDir = await createSuiteTempDir('oabc-remote-access-');
  const password = 'Remote-Access-Fixture-8841';
  const calls: string[] = [];
  let door: 'off' | 'funnel' | 'serve' = 'off';
  const serveConfig = (): string => {
    if (door === 'off') return '{}';
    return JSON.stringify({
      TCP: { '443': { HTTPS: true } },
      Web: { 'test-node.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
      ...(door === 'funnel' ? { AllowFunnel: { 'test-node.example.ts.net:443': true } } : {}),
    });
  };
  const cliRunner: CliRunner = async (file, args) => {
    const key = `${file} ${args.join(' ')}`;
    calls.push(key);
    if (file === 'tailscale') {
      const tailscaleKey = args.join(' ');
      if (tailscaleKey === 'version') return { stdout: '1.104.7\n', stderr: '' };
      if (tailscaleKey === 'status --json') {
        return { stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'test-node.example.ts.net.' } }), stderr: '' };
      }
      if (tailscaleKey === 'serve status --json' || tailscaleKey === 'funnel status --json') {
        return { stdout: serveConfig(), stderr: '' };
      }
      if (tailscaleKey === 'serve reset') {
        door = door === 'serve' ? 'off' : door;
        return { stdout: '', stderr: '' };
      }
      if (tailscaleKey === 'funnel reset') {
        door = door === 'funnel' ? 'off' : door;
        return { stdout: '', stderr: '' };
      }
      const openMatch = /^(serve|funnel) --bg http:\/\/127\.0\.0\.1:\d+$/.exec(tailscaleKey);
      if (openMatch) {
        door = openMatch[1] === 'funnel' ? 'funnel' : 'serve';
        return { stdout: '', stderr: '' };
      }
      throw new Error(`fixture: unexpected Tailscale call ${tailscaleKey}`);
    }
    if (file === 'cloudflared') {
      if (args.length === 1 && args[0] === '--version') throw new Error('fixture: cloudflared must not run');
      throw new Error(`fixture: unexpected cloudflared call ${key}`);
    }
    throw new Error(`fixture: unexpected CLI ${key}`);
  };
  let server: import('node:http').Server | undefined;
  try {
    const store = new Store(dataDir);
    await store.init();
    const started = await startServerV2(store, { port: 0, publicDir: path.join(projectRoot, 'public'), cliRunner });
    server = started.server;
    const base = `http://${started.host}:${started.port}`;

    const setup = await fetch(`${base}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(setup.status, 200);
    const setCookie = typeof setup.headers.getSetCookie === 'function'
      ? setup.headers.getSetCookie()[0]
      : setup.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];
    assert.match(cookie, /^orca_session=/);

    assert.equal((await fetch(`${base}/api/remote-access`)).status, 401, 'remote status requires the existing session');

    const statusResponse = await fetch(`${base}/api/remote-access`, { headers: { cookie } });
    assert.equal(statusResponse.status, 200);
    const statusBody = await statusResponse.json() as any;
    assert.equal(statusBody.status.mode, 'off');
    assert.equal(statusBody.canManageRemoteAccess, true);
    assert.deepEqual(statusBody.status.options.map((option: any) => option.mode), ['tailscale-funnel', 'tailscale-serve', 'cloudflare-tunnel', 'off']);
    assert.ok(calls.length > 0, 'the injected fixture runner must serve every probe');
    const exactTailscaleCalls = new Set([
      'version',
      'status --json',
      'serve status --json',
      'funnel status --json',
      'serve reset',
      'funnel reset',
    ]);
    const tailscaleCalls = calls.filter((call) => call.startsWith('tailscale '));
    assert.ok(tailscaleCalls.length > 0, 'the fixture must observe Tailscale through the injected runner');
    for (const call of tailscaleCalls) {
      const args = call.slice('tailscale '.length);
      assert.ok(
        exactTailscaleCalls.has(args) || /^(?:serve|funnel) --bg http:\/\/127\.0\.0\.1:\d+$/.test(args),
        `unexpected Tailscale call ${call}`,
      );
    }
    assert.deepEqual(
      calls.filter((call) => call.startsWith('cloudflared')),
      ['cloudflared --version'],
      'cloudflared is only probed and always rejected by this fixture',
    );

    const beforeProxy = calls.length;
    const fromPhone = await fetch(`${base}/api/remote-access/mode`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        'x-forwarded-host': 'test-node.example.ts.net',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '198.51.100.10',
      },
      body: JSON.stringify({ mode: 'tailscale-funnel' }),
    });
    assert.equal(fromPhone.status, 403, 'mode switches stay PC-only');
    assert.equal(calls.length, beforeProxy, 'a rejected remote switch must not reach the CLI runner');

    // The shipped UI builder refuses a public mode with no password before it
    // sends anything, and the server rejects that same body if it is replayed.
    const missingProof = ui.buildRemoteModeRequest('tailscale-funnel');
    assert.deepEqual(missingProof, { ok: false, reason: 'password-required' });
    const beforeMissingProof = calls.length;
    const missing = await fetch(`${base}/api/remote-access/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ mode: 'tailscale-funnel' }),
    });
    assert.equal(missing.status, 403);
    assert.equal((await missing.json() as any).code, 'OWNER_PASSWORD_REQUIRED');
    assert.equal(calls.length, beforeMissingProof, 'a rejected switch must not reach the CLI runner');
    assert.equal(JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8')).remoteAccess.mode, 'off');

    for (const mode of ['tailscale-serve', 'tailscale-funnel', 'off']) {
      const request = ui.buildRemoteModeRequest(mode, password);
      assert.equal(request.ok, true, `UI builder accepts ${mode}`);
      const switched = await fetch(`${base}/api/remote-access/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(request.body),
      });
      assert.equal(switched.status, 200, `fixture switch to ${mode}`);
      const body = await switched.json() as any;
      assert.equal(body.ok, true);
      assert.equal(body.status.mode, mode);
      assert.equal(JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8')).remoteAccess.mode, mode);
    }

    const beforeQuickTunnel = calls.length;
    const quickTunnel = await fetch(`${base}/api/remote-access/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        mode: 'cloudflare-tunnel',
        currentPassword: password,
        cloudflareTunnel: { configured: true, hostname: 'random.trycloudflare.com', tunnelName: 'x', accessConfigured: true },
      }),
    });
    assert.equal(quickTunnel.status, 400);
    assert.match((await quickTunnel.json() as any).error, /Quick Tunnel/);
    assert.equal(calls.length, beforeQuickTunnel, 'Quick Tunnel rejection must not reach the CLI runner');
    assert.equal(calls.some((call) => call.includes('cloudflared tunnel run')), false, 'no Cloudflare tunnel process is started');
  } finally {
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Real browser interaction coverage for the per-action owner re-auth.
//
// The two tests above verify the pure request builder and replay the HTTP
// contract. This test drives the shipped pages in headless Chrome against a
// real `server-v2` instance (injected CLI runner + temporary DATA_DIR), so a
// disconnected click handler or a UI that forgets to submit the typed
// password cannot pass. No tailnet or Cloudflare process is started.
// ---------------------------------------------------------------------------

interface CdpClient {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(method: string, handler: (params: any) => void): () => void;
  close(): void;
}

interface RecordedRequest {
  requestId: string;
  url: string;
  method: string;
  postData?: string;
  status?: number;
}

function findChromeExecutable(): string | null {
  const candidates = [
    process.env.OABC_CHROME_PATH,
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    process.env['PROGRAMFILES(X86)']
      ? path.join(process.env['PROGRAMFILES(X86)'] as string, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate !== '');
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

async function waitForValue<T>(
  label: string,
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${label}${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}

async function connectCdp(webSocketUrl: string): Promise<CdpClient> {
  const WebSocketCtor = (globalThis as unknown as { WebSocket?: new (url: string) => any }).WebSocket;
  assert.ok(WebSocketCtor, 'Node 22+ global WebSocket is required for the headless browser test');
  const socket = new WebSocketCtor(webSocketUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket failed to open')), { once: true });
  });
  let nextId = 0;
  let socketClosed = false;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const listeners = new Map<string, Set<(params: any) => void>>();
  const rejectPending = (message: string): void => {
    for (const waiter of pending.values()) waiter.reject(new Error(message));
    pending.clear();
  };
  const markClosed = (message: string): void => {
    if (socketClosed) return;
    socketClosed = true;
    rejectPending(message);
  };
  socket.addEventListener('message', (event: { data: unknown }) => {
    const message = JSON.parse(String(event.data));
    if (!message.id) {
      const handlers = listeners.get(message.method);
      if (handlers) for (const handler of handlers) handler(message.params || {});
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result || {});
  });
  // A closed socket must not leave callers waiting forever: reject every
  // in-flight command so a failed browser session fails the test promptly.
  socket.addEventListener('close', () => markClosed('CDP socket closed while a command was pending'));
  socket.addEventListener('error', () => markClosed('CDP socket failed while a command was pending'));
  return {
    send(method, params = {}) {
      if (socketClosed) return Promise.reject(new Error('CDP socket is closed'));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    on(method, handler) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method)!.add(handler);
      return () => listeners.get(method)?.delete(handler);
    },
    close() {
      markClosed('CDP client closed');
      try { socket.close(); } catch { /* already gone */ }
    },
  };
}

function escapeRegExpText(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redact machine-specific detail from Chrome's stderr before it reaches a test
 * failure message. This keeps user paths, user names, tokens, sessions and
 * e-mail addresses out of CI logs while preserving enough text to diagnose a
 * DevTools startup failure.
 */
function defaultChromeRedactionSecrets(): string[] {
  const secrets = [process.env.USERNAME, process.env.USER, process.env.LOGNAME, path.basename(os.homedir())];
  try {
    secrets.push(os.userInfo().username);
  } catch { /* userInfo can fail on stripped-down hosts */ }
  return secrets.filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length >= 3);
}

function redactChromeDiagnostics(
  value: string,
  extraPaths: readonly string[] = [],
  extraSecrets: readonly string[] = [],
): string {
  let text = String(value ?? '');
  // Credential values are matched on the original text, before any path is
  // replaced: a path substitution can consume the `\` of an escaped quote and
  // make a complete credential look terminated, exposing its tail. The quoted
  // alternatives consume escaped quotes (`\"`); the last alternatives redact an
  // unterminated quoted value to end of line.
  text = text.replace(
    /(Bearer\s+)(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[A-Za-z0-9._~+\/=-]+|"[^\r\n]*|'[^\r\n]*)/gi,
    '$1<token>',
  );
  text = text.replace(
    /((?:"?(?:orca_session|session|token|password|passwd|secret|api[_-]?key)"?\s*[=:]\s*))(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|(?:\\.|[^\s&;"'])+|"[^\r\n]*|'[^\r\n]*)/gi,
    '$1<redacted>',
  );
  const paths = [os.homedir(), os.tmpdir(), projectRoot, ...extraPaths]
    .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const candidate of paths) {
    // Cover the native spelling, the forward-slash spelling and the
    // JSON-escaped doubled-backslash spelling used inside quoted strings.
    const variants = new Set([
      candidate,
      candidate.replace(/\\/g, '/'),
      candidate.replace(/\\/g, '\\\\'),
    ]);
    for (const variant of variants) text = text.split(variant).join('<redacted-path>');
  }
  // Chrome can be installed anywhere through OABC_CHROME_PATH, so a spawn
  // error may name a path outside every known root. Redact absolute paths by
  // shape as well: intermediate segments may contain spaces, while the last
  // segment stops at whitespace so trailing ENOENT/exit details survive.
  text = text.replace(/(?<!\w)[A-Za-z]:[\\/]{1,2}(?:[^\\/\r\n"'<>|*?]+[\\/]{1,2})*[^\\/\s\r\n"'<>|*?]*/g, '<redacted-path>');
  text = text.replace(/(?<![\w:.\/])\/(?:[^\r\n"'<>|*?\/]+\/)+[^\s\r\n"'<>|*?\/]*/g, '<redacted-path>');
  // The user-name segment may contain spaces ("C:\Users\Alice Smith\...");
  // matching up to the next separator keeps the rest of the path but removes
  // the account name in both slash styles and JSON-escaped forms.
  text = text.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\r\n"'<>]+/gi, '<user-home>');
  text = text.replace(/[A-Za-z]:[\\/]+Documents and Settings[\\/]+[^\\/\r\n"'<>]+/gi, '<user-home>');
  text = text.replace(/\/(?:home|Users)\/[^/\r\n"'<>]+/g, '/<user-home>');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
  text = text.replace(/\b[A-Fa-f0-9]{32,}\b/g, '<token>');
  const secrets = [...defaultChromeRedactionSecrets(), ...extraSecrets]
    .filter((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length >= 3)
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    text = text.replace(new RegExp(escapeRegExpText(secret), 'gi'), '<user>');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 4_096 ? `${text.slice(0, 4_096)}…` : text;
}

interface ChromeRuntimeState {
  executablePath: string;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stderr: string;
}

function chromeStartupFailure(
  error: unknown,
  child: Pick<import('node:child_process').ChildProcess, 'exitCode' | 'signalCode'>,
  stderrText: string,
  profileDir: string,
  extraSecrets: readonly string[] = [],
  executablePath = '',
): string {
  const paths = executablePath ? [profileDir, executablePath] : [profileDir];
  const reason = redactChromeDiagnostics(
    error instanceof Error ? error.message : String(error),
    paths,
    extraSecrets,
  );
  const exit = child.exitCode !== null
    ? `exit code ${child.exitCode}`
    : child.signalCode !== null
      ? `signal ${child.signalCode}`
      : 'process still running';
  const stderr = stderrText.trim()
    ? redactChromeDiagnostics(stderrText, paths, extraSecrets)
    : '<empty>';
  return `${reason}; Chrome ${exit}; Chrome stderr (redacted): ${stderr}`;
}

/**
 * E-REAUTH: a mid-flow assertion failure is reported with the exact UI step,
 * Chrome's exit state and redacted stderr, so Tuesday's repeated runs can tell
 * a product failure from a browser/startup failure without leaking paths,
 * account names or the synthetic owner password.
 */
function chromeRuntimeSummary(
  runtime: ChromeRuntimeState,
  profileDir: string,
  extraSecrets: readonly string[] = [],
): string {
  const paths = runtime.executablePath ? [profileDir, runtime.executablePath] : [profileDir];
  const exit = runtime.exitCode !== null
    ? `exit code ${runtime.exitCode}`
    : runtime.signalCode !== null
      ? `signal ${runtime.signalCode}`
      : 'process still running';
  const stderr = runtime.stderr.trim()
    ? redactChromeDiagnostics(runtime.stderr, paths, extraSecrets)
    : '<empty>';
  return `Chrome ${exit}; Chrome stderr (redacted): ${stderr}`;
}

function browserFlowFailure(
  step: string,
  error: unknown,
  runtime: ChromeRuntimeState,
  profileDir: string,
  extraSecrets: readonly string[] = [],
): string {
  const paths = runtime.executablePath ? [profileDir, runtime.executablePath] : [profileDir];
  const reason = redactChromeDiagnostics(
    error instanceof Error ? error.message : String(error),
    paths,
    extraSecrets,
  );
  return `step "${step}" failed: ${reason}; ${chromeRuntimeSummary(runtime, profileDir, extraSecrets)}`;
}

/**
 * M2: a cleanup failure must never replace the flow failure it followed. The
 * flow failure keeps its step, exit state and redacted stderr; cleanup failures
 * are appended. A cleanup-only failure still names the last completed step and
 * the same runtime detail.
 */
function mergeFlowAndCleanupFailure(
  flowFailure: string | null,
  cleanupFailures: readonly string[],
  step: string,
  runtime: ChromeRuntimeState,
  profileDir: string,
  extraSecrets: readonly string[] = [],
): string | null {
  if (cleanupFailures.length === 0) return flowFailure;
  const cleanup = cleanupFailures.join('; ');
  if (flowFailure) {
    return `${flowFailure}; cleanup failed after step "${step}": ${cleanup}`;
  }
  return `cleanup failed after step "${step}": ${cleanup}; ${chromeRuntimeSummary(runtime, profileDir, extraSecrets)}`;
}

async function launchHeadlessChrome(
  profileDir: string,
): Promise<{ cdp: CdpClient; child: ChildProcess; close: () => Promise<TestChildStopResult>; diagnostics: () => ChromeRuntimeState }> {
  const executable = findChromeExecutable();
  assert.ok(executable, 'Chrome executable was not found');
  const child = spawn(
    executable,
    [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
  );
  // The original ChildProcess handle is all the stop helper uses; register it
  // immediately so every cleanup path shares one memoized stop.
  trackTestChild(child);
  let stderrText = '';
  let spawnError: Error | null = null;
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrText.length < 16_384) stderrText += chunk;
  });
  child.once('error', (error) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  });
  // Record the handle before the DevTools wait can time out, so the file-level
  // timeout hook can always stop Chrome.
  activeFlowChromeChild = child;
  let cdpClient: CdpClient | undefined;
  const close = async (): Promise<TestChildStopResult> => {
    // The CDP WebSocket is another handle in this file process: close it even
    // when Chrome itself cannot be stopped.
    try { cdpClient?.close(); } catch { /* already closed */ }
    cdpClient = undefined;
    const result = await stopTestChild(child);
    if (activeFlowChromeChild === child && result.stopped) activeFlowChromeChild = undefined;
    return result;
  };
  try {
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    const port = await waitForValue('headless Chrome DevTools port', async () => {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('headless Chrome exited before DevTools became ready');
      }
      if (!fs.existsSync(activePortFile)) return null;
      const [firstLine] = (await readFile(activePortFile, 'utf8')).split(/\r?\n/);
      return /^\d+$/.test(firstLine || '') ? Number(firstLine) : null;
    });
    const target = await waitForValue('headless Chrome page target', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (!response.ok) return null;
      const list = await response.json() as Array<{ type: string; webSocketDebuggerUrl?: string }>;
      return list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl) ?? null;
    });
    const cdp = await connectCdp(target.webSocketDebuggerUrl!);
    cdpClient = cdp;
    return {
      cdp,
      child,
      close,
      diagnostics: () => ({
        executablePath: executable,
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        stderr: stderrText,
      }),
    };
  } catch (error) {
    const failure = chromeStartupFailure(spawnError ?? error, child, stderrText, profileDir, [], executable);
    try { cdpClient?.close(); } catch { /* already closed */ }
    cdpClient = undefined;
    const result = await close().catch(() => ({ stopped: false, exited: false }));
    if (!result.stopped) throw new Error(`${failure}; headless Chrome did not exit`);
    throw new Error(failure);
  }
}

test('headless Chrome failure diagnostics redact user paths, account names, quoted values, tokens and e-mail', () => {
  const longHex = 'f'.repeat(64);
  const syntheticUser = 'review-account-8841';
  const syntheticPath = 'C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\oabc-flow';
  const stderr = [
    'Headless startup failed',
    syntheticPath,
    '/home/Bob Jones/.config/google-chrome/Crash Reports',
    `account=${syntheticUser}`,
    `account: ${syntheticUser}`,
    'contact alice.smith@example.com',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature',
    'token=supersecret-value',
    'password="hunter two"',
    '{"session":"quoted session value"}',
    'orca_session=abcdef0123456789',
    longHex,
  ].join('\n');
  const reason = `Timed out for ${syntheticPath} with token=reason-secret for ${syntheticUser}`;
  const redacted = redactChromeDiagnostics(stderr, [syntheticPath], [syntheticUser]);
  assert.match(redacted, /Headless startup failed/);
  assert.doesNotMatch(redacted, /alice smith|bob jones|review-account-8841/i);
  assert.doesNotMatch(redacted, /alice\.smith@example\.com/i);
  assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1NiJ9|supersecret-value|abcdef0123456789|reason-secret/i);
  assert.doesNotMatch(redacted, /hunter two|quoted session value/i);
  assert.doesNotMatch(redacted, new RegExp(longHex));
  assert.match(redacted, /<redacted-path>|<user-home>/);
  assert.match(redacted, /<email>/);
  assert.match(redacted, /<token>/);
  assert.match(redacted, /<redacted>/);
  assert.doesNotMatch(redacted, new RegExp(escapeRegExpText(os.homedir()), 'i'));

  const failure = chromeStartupFailure(
    new Error(reason),
    { exitCode: 13, signalCode: null } as unknown as import('node:child_process').ChildProcess,
    stderr,
    syntheticPath,
    [syntheticUser],
  );
  assert.match(failure, /Timed out for/);
  assert.match(failure, /exit code 13/);
  assert.match(failure, /Chrome stderr \(redacted\):/);
  assert.doesNotMatch(failure, /alice smith|bob jones|review-account-8841|reason-secret/i);
  assert.doesNotMatch(failure, /alice\.smith@example\.com|supersecret-value|eyJhbGciOiJIUzI1NiJ9|hunter two/i);
  assert.doesNotMatch(failure, new RegExp(escapeRegExpText(os.homedir()), 'i'));
});

test('Chrome failure diagnostics redact escaped quoted values and an out-of-root executable path in reason and stderr', () => {
  const escapedSecret = 'escaped-secret-7319';
  const escapedTail = 'tail-4421';
  const drivePath = 'D:\\Portable Tools\\Chrome\\chrome.exe';
  // The actual text contains a JSON password with an escaped double quote.
  const stderr = [
    `{"password":"${escapedSecret}\\"${escapedTail}"}`,
    `spawn failed for ${drivePath}`,
  ].join('\n');
  // A UNC executable is outside the drive-letter and POSIX path shapes, so the
  // executable-specific redaction is what removes it from the reason.
  const executable = '\\\\PortableHost\\Tools\\chrome.exe';
  const forwardExecutable = executable.replace(/\\/g, '/');
  const reason = `spawn ${drivePath} ENOENT for password="${escapedSecret}\\"${escapedTail}"`;
  const forwardReason = `spawn ${forwardExecutable} ENOENT for password="${escapedSecret}\\"${escapedTail}"`;

  const redactedReason = redactChromeDiagnostics(reason, [], []);
  assert.doesNotMatch(redactedReason, new RegExp(`${escapedSecret}|${escapedTail}`));
  assert.doesNotMatch(redactedReason, /Portable Tools|chrome\.exe/i);
  assert.match(redactedReason, /<redacted-path>/);
  assert.match(redactedReason, /<redacted>/);

  const redactedStderr = redactChromeDiagnostics(stderr, [], []);
  assert.doesNotMatch(redactedStderr, new RegExp(`${escapedSecret}|${escapedTail}`));
  assert.doesNotMatch(redactedStderr, /Portable Tools|chrome\.exe/i);
  assert.match(redactedStderr, /<redacted-path>/);
  assert.match(redactedStderr, /<redacted>/);

  const failure = chromeStartupFailure(
    new Error(forwardReason),
    { exitCode: 21, signalCode: null } as unknown as import('node:child_process').ChildProcess,
    stderr,
    'C:\\Temp\\oabc-profile',
    [],
    executable,
  );
  assert.match(failure, /exit code 21/);
  assert.match(failure, /Chrome stderr \(redacted\):/);
  assert.doesNotMatch(failure, new RegExp(`${escapedSecret}|${escapedTail}`));
  assert.doesNotMatch(failure, /PortableHost|chrome\.exe/i);
});

test('Chrome failure diagnostics redact credentials before paths, including escaped, truncated and quoted Bearer values', () => {
  const embeddedPath = 'D:\\Portable Tools\\Chrome\\Cache';
  const combinedTail = 'combined-tail-3741';
  const quotedBearerTail = 'bearer-tail-9955';
  const truncatedDouble = 'truncated-double-5521';
  const truncatedSingle = 'truncated-single-6632';
  const truncatedBearer = 'bearer-quoted-truncated-7743';
  const outOfRootPath = 'D:\\Portable Tools\\Chrome\\chrome.exe';
  // The credential value embeds a drive path that ends in a backslash-quote
  // escape: the path pass used to consume that backslash, making the value look
  // closed and exposing its tail.
  const combined = `{"password":"${embeddedPath}\\"${combinedTail}"}`;
  const quotedBearer = `Authorization: Bearer "bearer-secret-8814\\"${quotedBearerTail}"`;
  const secretText = [
    `spawn ${outOfRootPath} ENOENT`,
    combined,
    `password="${truncatedDouble}`,
    `password='${truncatedSingle}`,
    `Authorization: Bearer "${truncatedBearer}`,
    quotedBearer,
  ].join('\n');
  const secrets = [combinedTail, quotedBearerTail, truncatedDouble, truncatedSingle, truncatedBearer, 'Portable Tools'];
  const assertClean = (label: string, text: string): void => {
    for (const secret of secrets) {
      assert.equal(text.includes(secret), false, `${label} must not expose ${secret}`);
    }
  };

  const redactedReason = redactChromeDiagnostics(secretText);
  assertClean('reason', redactedReason);
  assert.match(redactedReason, /<redacted>/);
  assert.match(redactedReason, /<token>/);
  assert.match(redactedReason, /<redacted-path>/);
  assert.match(redactedReason, /ENOENT/);

  const redactedStderr = redactChromeDiagnostics(secretText, ['C:\\Temp\\oabc-profile']);
  assertClean('stderr', redactedStderr);

  // The shipped failure formatter applies the same redaction to the real
  // reason and stderr fields.
  const failure = chromeStartupFailure(
    new Error(secretText),
    { exitCode: 22, signalCode: null } as unknown as import('node:child_process').ChildProcess,
    secretText,
    'C:\\Temp\\oabc-profile',
  );
  assertClean('startup failure', failure);
  assert.match(failure, /Chrome stderr \(redacted\):/);
});

test('E-REAUTH: a Chrome flow failure keeps the failing step, exit code and redacted stderr', () => {
  const syntheticProfile = 'C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\oabc-flow-profile';
  const ownerSecret = 'Ui-Flow-Owner-Pass-8841';
  const stderr = [
    `DevToolsActivePort was not written under ${syntheticProfile}`,
    `password=${ownerSecret}`,
  ].join('\n');
  const failure = browserFlowFailure(
    'OABC funnel with owner password',
    new Error(`click failed for password=${ownerSecret} under ${syntheticProfile}`),
    {
      executablePath: 'D:\\Portable Tools\\Chrome\\chrome.exe',
      exitCode: 17,
      signalCode: null,
      stderr,
    },
    syntheticProfile,
    [ownerSecret],
  );
  assert.match(failure, /step "OABC funnel with owner password"/);
  assert.match(failure, /exit code 17/);
  assert.match(failure, /Chrome stderr \(redacted\):/);
  assert.match(failure, /<redacted>/);
  assert.doesNotMatch(failure, /Alice Smith|Ui-Flow-Owner-Pass-8841|Portable Tools/i);

  // L4: pass the test's real session cookie value as an extra secret, including
  // the JSON shape Chrome can print when it dumps a cookie.
  const sessionValue = 'synthetic-session-cookie-value-601510a';
  const cookieFailure = redactChromeDiagnostics(
    `{"name":"orca_session","value":"${sessionValue}"}`,
    [],
    [sessionValue],
  );
  assert.doesNotMatch(cookieFailure, new RegExp(sessionValue));
  assert.match(cookieFailure, /<user>/);
});

test('E-REAUTH: cleanup failures are appended and never replace the flow failure', () => {
  const syntheticProfile = 'C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\oabc-flow-profile';
  const ownerSecret = 'Ui-Flow-Owner-Pass-8841';
  const stderr = [
    `DevToolsActivePort was not written under ${syntheticProfile}`,
    `password=${ownerSecret}`,
  ].join('\n');
  const runtime: ChromeRuntimeState = {
    executablePath: 'D:\\Portable Tools\\Chrome\\chrome.exe',
    exitCode: 17,
    signalCode: null,
    stderr,
  };
  const flow = browserFlowFailure(
    'OABC funnel with owner password',
    new Error(`click failed for password=${ownerSecret} under ${syntheticProfile}`),
    runtime,
    syntheticProfile,
    [ownerSecret],
  );

  // The combined case: Chrome stops normally but the fixture cleanup fails.
  const combined = mergeFlowAndCleanupFailure(
    flow,
    ['headless Chrome profile removal failed: EPERM', 'fixture DATA_DIR removal failed: EBUSY'],
    'Legacy Cloudflare back to off',
    runtime,
    syntheticProfile,
    [ownerSecret],
  );
  assert.ok(combined);
  assert.match(combined, /step "OABC funnel with owner password" failed/);
  assert.match(combined, /exit code 17/);
  assert.match(combined, /Chrome stderr \(redacted\):/);
  assert.match(combined, /cleanup failed after step "Legacy Cloudflare back to off"/);
  assert.match(combined, /fixture DATA_DIR removal failed: EBUSY/);
  assert.doesNotMatch(combined, /Alice Smith|Ui-Flow-Owner-Pass-8841|Portable Tools/i);

  // A cleanup-only failure still names the last step and the runtime state.
  const cleanupOnly = mergeFlowAndCleanupFailure(
    null,
    ['fixture DATA_DIR removal failed: EBUSY'],
    'Legacy Cloudflare back to off',
    runtime,
    syntheticProfile,
    [ownerSecret],
  );
  assert.ok(cleanupOnly);
  assert.match(cleanupOnly, /cleanup failed after step "Legacy Cloudflare back to off"/);
  assert.match(cleanupOnly, /fixture DATA_DIR removal failed: EBUSY/);
  assert.match(cleanupOnly, /exit code 17/);
  assert.match(cleanupOnly, /Chrome stderr \(redacted\):/);
  assert.match(cleanupOnly, /<redacted>/);
  assert.doesNotMatch(cleanupOnly, /Alice Smith|Ui-Flow-Owner-Pass-8841|Portable Tools/i);

  // No cleanup failure: the flow failure (or nothing) passes through unchanged.
  assert.equal(mergeFlowAndCleanupFailure(flow, [], 'x', runtime, syntheticProfile, []), flow);
  assert.equal(mergeFlowAndCleanupFailure(null, [], 'x', runtime, syntheticProfile, []), null);
});

async function evaluateInPage<T>(cdp: CdpClient, expression: string): Promise<T> {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Browser evaluation failed');
  return result.result?.value as T;
}

async function waitForExpression(cdp: CdpClient, expression: string, label: string, timeoutMs = 20_000): Promise<void> {
  await waitForValue(label, async () => (await evaluateInPage<boolean>(cdp, expression)) === true, timeoutMs);
}

function recordNetwork(cdp: CdpClient): RecordedRequest[] {
  const entries: RecordedRequest[] = [];
  const byId = new Map<string, RecordedRequest>();
  cdp.on('Network.requestWillBeSent', (params) => {
    const request = params?.request ?? {};
    const entry: RecordedRequest = {
      requestId: String(params?.requestId ?? ''),
      url: String(request.url ?? ''),
      method: String(request.method ?? ''),
      postData: typeof request.postData === 'string' ? request.postData : undefined,
    };
    entries.push(entry);
    byId.set(entry.requestId, entry);
  });
  cdp.on('Network.responseReceived', (params) => {
    const entry = byId.get(String(params?.requestId ?? ''));
    if (entry) entry.status = params?.response?.status;
  });
  return entries;
}

async function clickPoint(cdp: CdpClient, point: { x: number; y: number }): Promise<void> {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
}

async function clickSelector(cdp: CdpClient, selector: string): Promise<void> {
  const point = await evaluateInPage<{ x: number; y: number } | null>(cdp, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `element ${selector} must be visible for a real pointer click`);
  await clickPoint(cdp, point);
}

async function clickModalButton(cdp: CdpClient, label: string): Promise<void> {
  const point = await evaluateInPage<{ x: number; y: number } | null>(cdp, `(() => {
    const buttons = Array.from(document.querySelectorAll('#modalRoot .modal-actions button'));
    const button = buttons.find((item) => (item.textContent || '').trim() === ${JSON.stringify(label)});
    if (!button) return null;
    button.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = button.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `modal button ${label} must be visible for a real pointer click`);
  await clickPoint(cdp, point);
}

async function typeInto(cdp: CdpClient, selector: string, text: string): Promise<void> {
  const focused = await evaluateInPage<boolean>(cdp, `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return false;
    element.focus();
    return document.activeElement === element;
  })()`);
  assert.equal(focused, true, `input ${selector} must accept focus before typing`);
  await cdp.send('Input.insertText', { text });
  const value = await evaluateInPage<string>(cdp, `document.querySelector(${JSON.stringify(selector)}).value`);
  assert.equal(value, text, `the typed value must land in the real ${selector} control`);
}

function modeRequests(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter((entry) => entry.url.endsWith('/api/remote-access/mode'));
}

async function waitForModeRequest(requests: RecordedRequest[], previousCount: number): Promise<RecordedRequest> {
  const entry = await waitForValue('a /api/remote-access/mode request', async () => {
    const list = modeRequests(requests);
    if (list.length <= previousCount) return null;
    return list[list.length - 1];
  });
  await waitForValue('the /api/remote-access/mode response status', async () => entry.status !== undefined);
  return entry;
}

function passwordLeakScan(): string {
  return `(() => {
    const values = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      values.push(String(key) + '=' + String(localStorage.getItem(key)));
    }
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      values.push(String(key) + '=' + String(sessionStorage.getItem(key)));
    }
    document.querySelectorAll('input[type="password"]').forEach((input) => values.push(String(input.value)));
    return values.join('\\n');
  })()`;
}

test('real browser interaction enforces per-action owner re-auth for public modes in both shipped UIs', { timeout: 180_000 }, async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome is required for the real UI interaction test; set OABC_CHROME_PATH to a local Chrome executable');
    return;
  }

  const dataDir = await createSuiteTempDir('oabc-ui-flow-data-');
  const profileDir = await createSuiteTempDir('oabc-ui-flow-chrome-');
  const ownerPassword = 'Ui-Flow-Owner-Pass-8841';
  // L4: the real session value is passed to redaction as an extra secret.
  let sessionCookieValue = '';
  let flowFailure: string | null = null;
  // E-REAUTH: every phase updates `step`; a failure reports that step with the
  // browser's exit state and redacted stderr instead of a bare assertion.
  let step = 'fixture setup';
  let runtime = (): ChromeRuntimeState => ({
    executablePath: chromePath,
    exitCode: null,
    signalCode: null,
    stderr: '',
  });
  const at = (label: string): void => { step = label; };
  const calls: string[] = [];
  let door: 'off' | 'funnel' | 'serve' = 'off';
  let cloudflareStop: (() => void) | null = null;
  const serveConfig = (): string => {
    if (door === 'off') return '{}';
    return JSON.stringify({
      TCP: { '443': { HTTPS: true } },
      Web: { 'ui-flow-node.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } },
      ...(door === 'funnel' ? { AllowFunnel: { 'ui-flow-node.example.ts.net:443': true } } : {}),
    });
  };
  const cliRunner: CliRunner = async (file, args) => {
    const key = `${file} ${args.join(' ')}`;
    calls.push(key);
    if (file === 'tailscale') {
      const argsKey = args.join(' ');
      if (argsKey === 'version') return { stdout: '1.104.7\n', stderr: '' };
      if (argsKey === 'status --json') {
        return {
          stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'ui-flow-node.example.ts.net.' } }),
          stderr: '',
        };
      }
      if (argsKey === 'serve status --json' || argsKey === 'funnel status --json') {
        return { stdout: serveConfig(), stderr: '' };
      }
      if (argsKey === 'serve reset') {
        if (door === 'serve') door = 'off';
        return { stdout: '', stderr: '' };
      }
      if (argsKey === 'funnel reset') {
        if (door === 'funnel') door = 'off';
        return { stdout: '', stderr: '' };
      }
      const openMatch = /^(serve|funnel) --bg http:\/\/127\.0\.0\.1:\d+$/.exec(argsKey);
      if (openMatch) {
        door = openMatch[1] === 'funnel' ? 'funnel' : 'serve';
        return { stdout: '', stderr: '' };
      }
      throw new Error(`fixture: unexpected Tailscale call ${argsKey}`);
    }
    if (file === 'cloudflared') {
      if (args.length === 1 && args[0] === '--version') {
        return { stdout: 'cloudflared version 2024.1.0 (fixture)\n', stderr: '' };
      }
      if (args[0] === 'tunnel' && args[1] === 'run' && typeof args[2] === 'string') {
        let running = true;
        let resolveExit: () => void = () => undefined;
        const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
        cloudflareStop = () => {
          if (!running) return;
          running = false;
          resolveExit();
        };
        return {
          stdout: 'Registered tunnel connection (fixture)\n',
          stderr: '',
          ready: true,
          stop: () => cloudflareStop?.(),
          waitExit: () => exitPromise,
        };
      }
      throw new Error(`fixture: unexpected cloudflared call ${key}`);
    }
    throw new Error(`fixture: unexpected CLI ${key}`);
  };

  let server: import('node:http').Server | undefined;
  let browser: { cdp: CdpClient; child: ChildProcess; close: () => Promise<TestChildStopResult>; diagnostics: () => ChromeRuntimeState } | undefined;
  try {
    at('fixture setup');
    const store = new Store(dataDir);
    await store.init();
    const base = await store.getSettings();
    await store.saveSettings({
      remoteAccess: {
        ...base.remoteAccess,
        cloudflareTunnel: {
          ...base.remoteAccess.cloudflareTunnel,
          configured: true,
          hostname: 'ui-flow.example.test',
          tunnelName: 'oabc-ui-flow',
          accessConfigured: true,
        },
      },
    });
    const started = await startServerV2(store, {
      port: 0,
      publicDir: path.join(projectRoot, 'public'),
      cliRunner,
    });
    server = started.server;
    activeFlowServer = started.server;
    const baseUrl = `http://${started.host}:${started.port}`;
    const settingsFile = path.join(dataDir, 'settings.json');
    const savedMode = async (): Promise<string> => JSON.parse(await readFile(settingsFile, 'utf8')).remoteAccess.mode;

    const setup = await fetch(`${baseUrl}/api/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(setup.status, 200);
    const setCookie = typeof setup.headers.getSetCookie === 'function'
      ? setup.headers.getSetCookie()[0]
      : setup.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];
    assert.match(cookie, /^orca_session=/);
    const separator = cookie.indexOf('=');
    assert.ok(separator > 0);
    sessionCookieValue = cookie.slice(separator + 1);

    const statusResponse = await fetch(`${baseUrl}/api/remote-access`, { headers: { cookie } });
    assert.equal(statusResponse.status, 200);
    const statusBody = await statusResponse.json() as any;
    assert.equal(statusBody.status.mode, 'off');
    assert.equal(statusBody.canManageRemoteAccess, true);
    for (const mode of ['tailscale-funnel', 'cloudflare-tunnel']) {
      const option = statusBody.status.options.find((item: any) => item.mode === mode);
      assert.equal(option?.available, true, `${mode} must be available in the fixture`);
    }

    at('browser launch');
    browser = await launchHeadlessChrome(profileDir);
    activeFlowBrowser = browser;
    runtime = browser.diagnostics;
    at('OABC shell load');
    const cdp = browser.cdp;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    await cdp.send('Network.setCookie', {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseUrl,
      path: '/',
      sameSite: 'Lax',
    });
    const requests = recordNetwork(cdp);

    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'authenticated OABC shell',
    );
    await evaluateInPage(cdp, "localStorage.setItem('oabc-lang', 'en'); localStorage.setItem('oabc-theme', 'light'); location.reload()");
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'reloaded OABC shell',
    );

    // ----- OABC UI (public/oabc.js): local-only view defers online/remote -----
    at('OABC settings open');
    await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#oabcComing [data-settings-category=\"advanced\"]')",
      'OABC Settings categories',
    );
    await clickSelector(cdp, '#oabcComing [data-settings-category="advanced"]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#oabcComing [data-remote-access-deferred]') && !!document.querySelector('#oabcComing [data-remote-access-deferred-panel]')?.hidden",
      'OABC remote access is deferred and hidden in the local-only view',
    );
    const oabcDeferredText = await evaluateInPage<string>(
      cdp,
      "document.querySelector('#oabcComing [data-remote-access-deferred]').textContent",
    );
    assert.match(oabcDeferredText, /Remote access is deferred to item 411/);
    assert.equal(
      await evaluateInPage<boolean>(cdp, "!!document.querySelector('#oabcComing [data-remote-access]')"),
      true,
      'backend-compatible remote markup stays present in hidden state for item 411',
    );
    assert.equal(
      requests.filter((entry) => entry.url.endsWith('/api/remote-access')).length,
      0,
      'the local-only OABC main view does not request remote status',
    );
    assert.equal(modeRequests(requests).length, 0, 'the local-only OABC main view sends no remote mode request');

    // The existing route contract still rejects a missing owner proof directly.
    at('remote missing-proof replay');
    const cloudflareReplay = await evaluateInPage<{ status: number; code: string }>(cdp, `(async () => {
      const response = await fetch('/api/remote-access/mode', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'cloudflare-tunnel' })
      });
      const data = await response.json().catch(() => ({}));
      return { status: response.status, code: data && data.code ? data.code : '' };
    })()`);
    assert.equal(cloudflareReplay.status, 403);
    assert.equal(cloudflareReplay.code, 'OWNER_PASSWORD_REQUIRED');
    assert.equal(await savedMode(), 'off', 'the server must reject the unproven Cloudflare switch without saving');

    // ----- Legacy UI (public/app.js): per-action password modal ---------------
    at('Legacy settings open');
    await evaluateInPage(cdp, 'window.OrcaSettingsPanel.phoneOnHold = false'); // phone use is on hold in the UI
    await clickSelector(cdp, '#oabcComing [data-action="open-legacy"][data-legacy-tab="settings"]');
    await waitForExpression(
      cdp,
      "!document.getElementById('legacySurface').classList.contains('hidden') && !!document.querySelector('#legacySurface [data-save-mode]')",
      'the legacy Settings panel',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#legacySurface input[data-mode][value=\"tailscale-funnel\"]').disabled"),
      false,
      'the legacy UI must offer the configured public modes',
    );
    assert.equal(
      await evaluateInPage<boolean>(cdp, "document.querySelector('#legacySurface input[data-mode][value=\"off\"]').checked"),
      true,
    );

    // 1. Cancel the per-action modal: no mutation and no request.
    at('Legacy funnel modal cancel');
    const beforeCancel = modeRequests(requests).length;
    await clickSelector(cdp, '#legacySurface input[data-mode][value="tailscale-funnel"]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-save-mode]:not(:disabled)')",
      'legacy Save control after selecting funnel',
    );
    await clickSelector(cdp, '#legacySurface [data-save-mode]:not(:disabled)');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input[type=\"password\"]')", 'legacy owner-password modal');
    await clickModalButton(cdp, 'Cancel');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'modal close after cancel');
    assert.equal(modeRequests(requests).length, beforeCancel, 'cancelling the legacy modal must not send a request');
    assert.equal(await savedMode(), 'off');

    // 2. Confirm with an empty password: the modal stays open and shows its
    //    inline error; nothing is submitted.
    at('Legacy funnel empty password');
    await clickSelector(cdp, '#legacySurface [data-save-mode]:not(:disabled)');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input[type=\"password\"]')", 'legacy owner-password modal');
    await clickModalButton(cdp, 'Confirm');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#modalRoot .modal .form-error:not(.hidden)')",
      'legacy inline password error',
    );
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#modalRoot .modal .form-error').textContent"),
      /Please enter the current password/,
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal')"), true, 'the modal must stay open');
    assert.equal(modeRequests(requests).length, beforeCancel, 'an empty modal submit must not reach the server');
    assert.equal(await savedMode(), 'off');

    // 3. Type the owner password in the modal and confirm: the request must
    //    include `currentPassword` and succeed for funnel.
    at('Legacy funnel owner password');
    await clickSelector(cdp, '#modalRoot .modal input[type="password"]');
    await typeInto(cdp, '#modalRoot .modal input[type="password"]', ownerPassword);
    const beforeLegacyFunnel = modeRequests(requests).length;
    await clickModalButton(cdp, 'Confirm');
    const legacyFunnelSave = await waitForModeRequest(requests, beforeLegacyFunnel);
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal')"), false, 'a valid submit must close the modal');
    const legacyFunnelBody = JSON.parse(legacyFunnelSave.postData || '{}');
    assert.equal(legacyFunnelBody.mode, 'tailscale-funnel');
    assert.equal(legacyFunnelBody.currentPassword, ownerPassword, 'the modal password must be submitted for this action');
    assert.equal(legacyFunnelSave.status, 200);
    assert.equal(await savedMode(), 'tailscale-funnel');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the modal password must not be cached');

    // 4. Return to off through the legacy UI (private mode, no modal) so the
    //    Cloudflare coverage also starts from an off baseline.
    at('Legacy funnel back to off');
    await clickSelector(cdp, '#legacySurface input[data-mode][value="off"]');
    await waitForExpression(
      cdp,
      "document.querySelector('#legacySurface input[data-mode][value=\"off\"]').checked && !!document.querySelector('#legacySurface [data-save-mode]:not(:disabled)')",
      'legacy off selection after funnel',
    );
    const beforeLegacyOffAfterFunnel = modeRequests(requests).length;
    await clickSelector(cdp, '#legacySurface [data-save-mode]:not(:disabled)');
    const legacyOffAfterFunnel = await waitForModeRequest(requests, beforeLegacyOffAfterFunnel);
    assert.equal(JSON.parse(legacyOffAfterFunnel.postData || '{}').mode, 'off');
    assert.equal(legacyOffAfterFunnel.status, 200);
    assert.equal(await savedMode(), 'off');

    // 5. cloudflare-tunnel from off, part one: cancelling the real modal must
    //    mutate nothing and leave the mode off.
    at('Legacy Cloudflare modal cancel');
    await clickSelector(cdp, '#legacySurface input[data-mode][value="cloudflare-tunnel"]');
    await waitForExpression(
      cdp,
      "document.querySelector('#legacySurface input[data-mode][value=\"cloudflare-tunnel\"]').checked && !!document.querySelector('#legacySurface [data-save-mode]:not(:disabled)')",
      'legacy Save control after selecting Cloudflare',
    );
    const beforeLegacyCloudflareCancel = modeRequests(requests).length;
    await clickSelector(cdp, '#legacySurface [data-save-mode]:not(:disabled)');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input[type=\"password\"]')", 'legacy owner-password modal');
    await clickModalButton(cdp, 'Cancel');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'modal close after Cloudflare cancel');
    assert.equal(modeRequests(requests).length, beforeLegacyCloudflareCancel, 'cancelling the Cloudflare modal must not send a request');
    assert.equal(await savedMode(), 'off', 'cancelling the Cloudflare modal must leave the mode off');

    // 6. cloudflare-tunnel from off, part two: an empty modal submit keeps the
    //    modal open with its inline error and sends nothing.
    at('Legacy Cloudflare empty password');
    await clickSelector(cdp, '#legacySurface [data-save-mode]:not(:disabled)');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input[type=\"password\"]')", 'legacy owner-password modal');
    await clickModalButton(cdp, 'Confirm');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#modalRoot .modal .form-error:not(.hidden)')",
      'legacy Cloudflare inline password error',
    );
    assert.match(
      await evaluateInPage<string>(cdp, "document.querySelector('#modalRoot .modal .form-error').textContent"),
      /Please enter the current password/,
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal')"), true, 'the modal must stay open');
    assert.equal(modeRequests(requests).length, beforeLegacyCloudflareCancel, 'an empty Cloudflare modal submit must not reach the server');
    assert.equal(await savedMode(), 'off', 'an unproven Cloudflare modal submit must leave the mode off');

    // 7. cloudflare-tunnel from off, part three: the owner password is accepted
    //    with 200, the mode becomes cloudflare-tunnel and nothing is cached.
    at('Legacy Cloudflare owner password');
    await clickSelector(cdp, '#modalRoot .modal input[type="password"]');
    await typeInto(cdp, '#modalRoot .modal input[type="password"]', ownerPassword);
    const beforeLegacyCloudflare = modeRequests(requests).length;
    await clickModalButton(cdp, 'Confirm');
    const legacyCloudflareSave = await waitForModeRequest(requests, beforeLegacyCloudflare);
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#modalRoot .modal')"), false, 'a valid Cloudflare submit must close the modal');
    const legacyCloudflareBody = JSON.parse(legacyCloudflareSave.postData || '{}');
    assert.equal(legacyCloudflareBody.mode, 'cloudflare-tunnel');
    assert.equal(legacyCloudflareBody.currentPassword, ownerPassword);
    assert.equal(legacyCloudflareSave.status, 200);
    assert.equal(await savedMode(), 'cloudflare-tunnel');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword));

    // Leave the fixture clean: off through the legacy UI (no modal, no password).
    at('Legacy Cloudflare back to off');
    await clickSelector(cdp, '#legacySurface input[data-mode][value="off"]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-save-mode]:not(:disabled)')",
      'legacy Save control after selecting Off',
    );
    const beforeLegacyOff = modeRequests(requests).length;
    await clickSelector(cdp, '#legacySurface [data-save-mode]:not(:disabled)');
    const legacyOffSave = await waitForModeRequest(requests, beforeLegacyOff);
    assert.equal(JSON.parse(legacyOffSave.postData || '{}').mode, 'off');
    assert.equal(legacyOffSave.status, 200);
    assert.equal(await savedMode(), 'off');

    // The injected runner proves no live tunnel process was started: every
    // tunnel-related invocation is either a read-only probe/reset or the
    // fixture's in-process "tunnel run" handler. Orca bot discovery may reuse
    // the same runner but never touches a tunnel.
    assert.ok(calls.includes('cloudflared --version'));
    assert.ok(calls.includes('cloudflared tunnel run oabc-ui-flow'));
    for (const call of calls.filter((entry) => /^(?:tailscale|cloudflared) /.test(entry))) {
      assert.match(
        call,
        /^(?:tailscale (?:version|status --json|serve status --json|funnel status --json|serve reset|funnel reset|(?:serve|funnel) --bg http:\/\/127\.0\.0\.1:\d+)|cloudflared (?:--version|tunnel run oabc-ui-flow))$/,
        `unexpected CLI call ${call}`,
      );
    }
  } catch (error) {
    // L2: record the exit state before stopping Chrome, so a healthy browser
    // that cleanup later kills is not reported as a crash.
    const runtimeState = runtime();
    flowFailure = browserFlowFailure(step, error, runtimeState, profileDir, [ownerPassword, sessionCookieValue]);
    if (browser) {
      try {
        await browser.close();
      } catch {
        // The finally below still performs the full resource cleanup.
      }
    }
  } finally {
    // Close the browser, its CDP clients and the fixture server on every
    // outcome, even when Chrome resists the stop: a surviving server or socket
    // would keep this file process alive and the runner would never print its
    // summary. Each directory removal is attempted once, even when exit is
    // still pending; removal failures only warn.
    const { failures } = await closeFixtureResources({
      browser: browser ?? null,
      chromeChild: activeFlowChromeChild ?? null,
      server: server ?? null,
    });
    activeFlowBrowser = undefined;
    activeFlowChromeChild = undefined;
    activeFlowServer = undefined;
    await cleanupSuiteTempDir(profileDir);
    await cleanupSuiteTempDir(dataDir);
    // M2: the flow failure survives a cleanup failure; cleanup failures are
    // appended to it instead of replacing it.
    const merged = mergeFlowAndCleanupFailure(
      flowFailure,
      failures,
      step,
      runtime(),
      profileDir,
      [ownerPassword, sessionCookieValue],
    );
    if (merged) throw new Error(merged);
  }
});

test('Thai mode localizes app-authored labels across every OABC surface', () => {
  // Assert on rendered text (entities decoded, tags stripped) so checks for `&`
  // match what the user actually sees instead of the escaped HTML source.
  const textOf = (html: string): string => html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

  const tools = ui.renderReadOnlyPage('tools', 'th');
  const toolsText = textOf(tools);
  for (const label of ['Model & quota', 'Resolve effective profile', 'Backup & restore', 'Cleanup']) {
    assert.equal(toolsText.includes(label), false, `tools card title "${label}" must be Thai`);
  }
  for (const label of ['โมเดลและโควตา', 'เลือกโปรไฟล์ที่ใช้งานจริง', 'สำรองและกู้คืน', 'ล้างข้อมูล']) {
    assert.ok(toolsText.includes(label), `Thai tools title "${label}" must render`);
  }
  assert.equal(toolsText.includes('manifest'), false, 'Thai Tools card detail must translate "manifest"');
  assert.ok(
    toolsText.includes('สร้างข้อมูลสำรอง · ตรวจรายการกำกับชุดสำรอง'),
    'Thai Tools backup detail must render its translated manifest wording',
  );
  const toolsEnglish = ui.renderReadOnlyPage('tools', 'en');
  for (const label of ['Model &amp; quota', 'Resolve effective profile', 'Backup &amp; restore', 'Cleanup']) {
    assert.ok(toolsEnglish.includes(label), `English tools title "${label}" must stay escaped/rendered`);
  }
  assert.ok(toolsEnglish.includes('Validate manifest'), 'English Tools backup detail must keep "Validate manifest"');

  // Bot Detail: every tab, not just Identity.
  const botTabs: Record<string, string[]> = {
    identity: ['แหล่งข้อมูลอ่านอย่างเดียว', 'การใช้แม่แบบ', 'การแก้ไขอัตลักษณ์'],
    skills: ['สกิลส่วนกลาง', 'สกิลเฉพาะบอท', 'การแก้ไขและนำไปใช้งาน'],
    memory: ['หน่วยความจำบอท', 'ใช้ร่วมกัน', 'แก้ไข'],
    models: ['โปรไฟล์ที่ใช้', 'การตั้งค่ามาจากโปรไฟล์และการเชื่อมโยงโปรเจกต์'],
    backup: ['ข้อมูลสำรองล่าสุด', 'กู้คืนจากข้อมูลสำรอง', 'กู้คืน · เร็ว ๆ นี้'],
  };
  const botEnglish = /Apply Template|Bot override|Global skills|Bot skills|Bot memory|Effective profile|Settings resolve|Latest backup|Create \/ verify|Editing and deploy|Identity editor integration/;
  for (const [tab, labels] of Object.entries(botTabs)) {
    const botText = textOf(ui.renderReadOnlyPage('bots', 'th', undefined, 'iris', tab));
    for (const label of labels) {
      assert.ok(botText.includes(label), `Thai bot "${tab}" tab must render "${label}"`);
    }
    assert.equal(botEnglish.test(botText), false, `Thai bot "${tab}" tab must not keep English app labels`);
    assert.equal(botText.includes('deploy'), false, `Thai bot "${tab}" tab must translate "deploy"`);
  }
  const identity = textOf(ui.renderReadOnlyPage('bots', 'th', undefined, 'iris', 'identity'));
  assert.ok(identity.includes('SOUL.md'), 'bot-written content must stay untranslated');
  const skillsEnglish = ui.renderReadOnlyPage('bots', 'en', undefined, 'iris', 'skills');
  assert.ok(skillsEnglish.includes('Editing and deploy'), 'English Skills tab copy must stay');

  // Every read-only surface and the template preview modal.
  const projects = textOf(ui.renderReadOnlyPage('projects', 'th', 'atlas'));
  for (const label of ['Project override', 'Inherited · active profile', 'PR & Checks', 'Pull request', 'Worktree']) {
    assert.equal(projects.includes(label), false, `projects must not keep "${label}"`);
  }
  for (const label of ['แทนที่ระดับโปรเจกต์', 'PR และการตรวจสอบ', 'เวิร์กทรี']) {
    assert.ok(projects.includes(label), `Thai projects label "${label}" must render`);
  }
  assert.ok(projects.includes('PR #48 · Search index'), 'bot-written content must stay untranslated');
  assert.equal(projects.includes('rev 3'), false, 'Thai projects profile line must translate "rev 3"');
  assert.ok(projects.includes('ฉบับที่ 3'), 'Thai projects profile line must render its revision in Thai');
  assert.ok(projects.includes('project-bindings.json'), 'file names must stay untranslated');

  const projectsEnglish = ui.renderReadOnlyPage('projects', 'en', 'atlas');
  assert.ok(projectsEnglish.includes('PR &amp; Checks'), 'English heading keeps its escaped ampersand');
  assert.ok(projectsEnglish.includes('rev 3'), 'English projects profile line must keep "rev 3"');

  const templatePreview = textOf(ui.renderReadOnlyPage(
    'projects', 'th', 'atlas', undefined, undefined, undefined, { templatePreview: 'project-scaffold' },
  ));
  assert.ok(templatePreview.includes('นำไปใช้ · เร็ว ๆ นี้'), 'template preview must translate "Apply"');
  for (const label of ['Apply ·', 'revision', 'diff/collision', 'ignore rule', 'tracked backup']) {
    assert.equal(templatePreview.includes(label), false, `template preview must not keep "${label}"`);
  }

  const botsList = textOf(ui.renderReadOnlyPage('bots', 'th'));
  assert.ok(botsList.includes('บอท'), 'Bots surface heading must be Thai');
  assert.equal(botsList.includes('View bot'), false, 'Bots list must translate "View bot"');
  assert.equal(botsList.includes('Sync from Orca'), false, 'Bots list must translate "Sync from Orca"');

  const settingsText = textOf(ui.renderReadOnlyPage('settings', 'th'));
  assert.ok(settingsText.includes('ตั้งค่า'), 'Settings heading must be Thai');
  assert.equal(settingsText.includes('Save is disabled'), false, 'Settings must translate save copy');

  const history = ui.renderReadOnlyPage('history', 'th');
  const historyText = textOf(history);
  assert.ok(historyText.includes('ธันวาคม 2026'));
  assert.equal(historyText.includes('December 2026'), false);
  for (const label of ['ครั้งที่ 12', 'โครงการนำร่อง Atlas', 'ครั้งที่ 4']) {
    assert.ok(historyText.includes(label), `Thai history title must render "${label}"`);
  }

  const helpText = textOf(ui.renderReadOnlyPage('help', 'th'));
  for (const label of ['รายงานปัญหา', 'เปิดคู่มือ', 'คัดลอกตัวอย่างที่ตรวจแล้ว']) {
    assert.ok(helpText.includes(label), `Thai Help label "${label}" must render`);
  }
  assert.equal(helpText.includes('Report an issue'), false, 'Help must translate its app-authored headings');

  const homeView = ui.createHomeView(clone(fixture), 'th');
  assert.equal(homeView.ok, true);
  const homeText = textOf(ui.renderHome(homeView.model));
  assert.ok(homeText.includes('หน้าหลัก'), 'Home heading must be Thai');
  assert.equal(homeText.includes('Active · ไม่ทราบโควตา'), false, 'Home quota label must not keep "Active" in Thai');
  assert.ok(homeText.includes('ใช้งานอยู่'), 'Home quota label must be Thai');

  assert.equal(fixture.quota[0].label.th.includes('Active'), false, 'Home quota label must not keep "Active" in Thai');
  assert.match(fixture.quota[0].label.th, /ใช้งานอยู่/);
  assert.equal(fixture.quota[1].detail.th.includes('Worker'), false, 'Home quota detail must not keep "Worker" in Thai');
  assert.match(fixture.quota[1].detail.th, /เวิร์กเกอร์/);
});

// Latin phrases, fixture names and third-party product names that may stay in
// Latin script inside Thai output. Each entry is masked as an exact whole
// phrase before tokenising, so its individual words ("Named", "Quick",
// "Protect", "with", "Archive", "Notes") are not allowed to appear on their
// own anywhere else on the page.
const THAI_ALLOWED_LATIN_PHRASES = [
  // Fixture, demo and bot-written profile names.
  'Cedar Archive',
  'Maple Notes',
  'Atlas Index',
  'Atlas review',
  'PR #48 · Search index',
  // Third-party product and feature names the owner must find verbatim.
  'Cloudflare Named Tunnel + Access',
  'Cloudflare Named Tunnel',
  'Named Tunnel',
  'Quick Tunnel',
  'Protect with Access',
  'Cloudflare Access',
  'Tailscale Serve',
  'Tailscale Funnel',
  'ACL (nodeAttrs)',
];

// Product/provider names, technical labels, file names and fixture identifiers
// that legitimately stand alone in Latin script. Ordinary English words are
// deliberately absent: a bare "Quick", "Notes", "with", "Named", "Protect" or
// "Archive" is an untranslated app-authored label and must fail the audit.
const THAI_ALLOWED_STANDALONE_TOKENS = new Set([
  'Orca', 'OABC', 'Atlas', 'Iris', 'Celadon', 'Juniper', 'Balanced',
  'OpenAI', 'Anthropic', 'Gemini', 'Tailscale', 'Cloudflare', 'GitHub', 'Windows',
  'P2', 'ICT', 'HTTPS', 'URL', 'UTF-8', 'EN', 'TH', 'EN/TH', 'PR',
  'Access', 'Funnel', 'MagicDNS', 'Certificates', 'cloudflared',
  'SOUL.md', 'Context.md', 'Startup.md', 'Project/Context.md', 'Project/Decisions.md', 'AGENTS.md',
  'CLAUDE.md', 'bot.json', 'skills/orca-review/SKILL.md', 'backups/', 'project-bindings.json',
  'quota-policy.json', 'profiles/atlas-review.json', 'profiles/balanced.json', 'highFiveHour',
  'demo-atlas', 'demo-cedar', 'demo-maple', 'demo-iris', 'review/fixture',
  'demo', 'ek-1/orca-agentic-bot-console',
]);

// Copyable English fixtures (the GitHub issue draft and its URL) are excluded:
// they are data the owner hands to GitHub, not UI labels. Bot-written content
// and profile names are masked as exact phrases so only app-authored labels are
// audited, and any residual Latin token not explicitly allowed fails.
function thaiAuditText(html: string): string {
  let text = html
    .replace(/<pre[^>]*data-help-[^>]*>[\s\S]*?<\/pre>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
  for (const phrase of THAI_ALLOWED_LATIN_PHRASES) text = text.split(phrase).join(' ');
  return text.replace(/\s+/g, ' ').trim();
}

function thaiAuditResidualTokens(html: string): string[] {
  const tokens = thaiAuditText(html).match(/[A-Za-z][A-Za-z0-9_.\/#@+-]*/g) || [];
  return [...new Set(tokens)].filter((token) => !THAI_ALLOWED_STANDALONE_TOKENS.has(token));
}

test('Thai mode leaves no untranslated app-authored English label on any surface or tab', () => {
  const pages: Array<{ name: string; html: string }> = [
    { name: 'home', html: ui.renderReadOnlyPage('home', 'th') },
    { name: 'projects', html: ui.renderReadOnlyPage('projects', 'th') },
    { name: 'bots', html: ui.renderReadOnlyPage('bots', 'th') },
    { name: 'tools', html: ui.renderReadOnlyPage('tools', 'th') },
    { name: 'settings', html: ui.renderReadOnlyPage('settings', 'th') },
    { name: 'history', html: ui.renderReadOnlyPage('history', 'th') },
    { name: 'help', html: ui.renderReadOnlyPage('help', 'th') },
  ];
  const homeModel = ui.createHomeView(clone(fixture), 'th');
  assert.equal(homeModel.ok, true);
  pages.push({ name: 'home model', html: ui.renderHome(homeModel.model) });

  for (const tab of ['identity', 'skills', 'memory', 'models', 'backup']) {
    pages.push({ name: `bots/${tab}`, html: ui.renderReadOnlyPage('bots', 'th', undefined, 'iris', tab) });
  }
  for (const project of ['atlas', 'cedar', 'maple', 'iris']) {
    pages.push({ name: `projects/${project}`, html: ui.renderReadOnlyPage('projects', 'th', project) });
  }
  pages.push({
    name: 'projects template preview',
    html: ui.renderReadOnlyPage('projects', 'th', 'atlas', undefined, undefined, undefined, { templatePreview: 'project-scaffold' }),
  });
  pages.push({
    name: 'bots template preview',
    html: ui.renderReadOnlyPage('bots', 'th', undefined, 'iris', 'identity', undefined, { templatePreview: 'bot-template' }),
  });
  for (const category of ['general', 'models', 'backup', 'notifications', 'advanced']) {
    pages.push({
      name: `settings/${category}`,
      html: ui.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, { settings: { category } }),
    });
  }
  pages.push({
    name: 'settings/remote access',
    html: ui.renderReadOnlyPage(
      'settings', 'th', undefined, undefined, undefined, undefined,
      remoteSettings(remoteStatusFixture({ mode: 'cloudflare-tunnel', activeUrl: null })),
    ),
  });
  for (const view of ['history', 'report']) {
    pages.push({
      name: `history/${view}`,
      html: ui.renderReadOnlyPage('history', 'th', undefined, undefined, undefined, undefined, { view }),
    });
  }

  for (const { name, html } of pages) {
    const unexpected = thaiAuditResidualTokens(html);
    assert.deepEqual(
      unexpected,
      [],
      `${name} must not render untranslated app-authored English labels (allowed only for products, technical labels, file names and fixtures)`,
    );
    assert.doesNotMatch(thaiAuditText(html), /\bmanifest\b|\brev \d+\b|\bdeploy\b/, `${name} must translate manifest, rev and deploy`);
  }
});

test('Thai label audit rejects an ordinary English constituent outside its exact allowed phrase', () => {
  // Exact multi-word product names and fixture names are allowed as whole units.
  for (const phrase of ['Named Tunnel', 'Quick Tunnel', 'Protect with Access', 'Tailscale Serve', 'Cedar Archive', 'Maple Notes']) {
    assert.deepEqual(
      thaiAuditResidualTokens(`<p>ตั้งค่า ${phrase}</p>`),
      [],
      `"${phrase}" must stay allowed as an exact phrase`,
    );
  }
  // A bare constituent is an untranslated app-authored label even on a page
  // that legitimately contains the full phrase elsewhere.
  const projectsThai = ui.renderReadOnlyPage('projects', 'th');
  const remoteThai = ui.renderReadOnlyPage(
    'settings', 'th', undefined, undefined, undefined, undefined,
    remoteSettings(remoteStatusFixture({ mode: 'cloudflare-tunnel', activeUrl: null })),
  );
  for (const [page, phrase] of [
    [projectsThai, 'Cedar Archive'],
    [projectsThai, 'Maple Notes'],
    [remoteThai, 'Quick Tunnel'],
    [remoteThai, 'Named Tunnel'],
    [remoteThai, 'Protect with Access'],
  ] as const) {
    assert.ok(page.includes(phrase), `fixture page must contain "${phrase}" for this regression to be meaningful`);
    assert.deepEqual(thaiAuditResidualTokens(page), [], 'the unmodified Thai page must stay clean');
  }
  for (const stray of ['Quick', 'Named', 'Protect', 'with', 'Serve', 'Tunnel']) {
    assert.ok(
      thaiAuditResidualTokens(`${remoteThai}<p>${stray}</p>`).includes(stray),
      `a bare "${stray}" outside its exact allowed phrase must be rejected`,
    );
  }
  for (const stray of ['Notes', 'Archive']) {
    assert.ok(
      thaiAuditResidualTokens(`${projectsThai}<p>${stray}</p>`).includes(stray),
      `a bare "${stray}" outside its exact allowed phrase must be rejected`,
    );
  }
});

test('Mobile access badge distinguishes signed-in Tailscale from active remote sharing', () => {
  const offMode = remoteStatusFixture({ mode: 'off', activeUrl: null });
  const offEnglish = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(offMode));
  assert.match(offEnglish, /Ready · local only/);
  assert.doesNotMatch(offEnglish, />Connected</, 'off mode must not show the green Connected badge');
  const offBadge = offEnglish.match(/<div class="oabc-access-status">[\s\S]*?<span class="oabc-tag ([^"]+)">Ready · local only<\/span>/);
  assert.ok(offBadge, 'off mode badge must render');
  assert.notEqual(offBadge?.[1], 'oabc-tag-success', 'off mode badge must not use the success colour');

  const offThai = ui.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, remoteSettings(offMode));
  assert.match(offThai, /พร้อม · เฉพาะในเครื่อง/);
  assert.doesNotMatch(offThai, />เชื่อมต่อแล้ว</);

  const activeEnglish = ui.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, remoteSettings(remoteStatusFixture()));
  assert.match(activeEnglish, />Connected</, 'an active non-off mode keeps the Connected badge');
  const activeBadge = activeEnglish.match(/<div class="oabc-access-status">[\s\S]*?<span class="oabc-tag ([^"]+)">Connected<\/span>/);
  assert.equal(activeBadge?.[1], 'oabc-tag-success', 'active remote sharing keeps the success colour');
});

test('page navigation keeps the top heading clear of the sticky header', () => {
  assert.match(oabcJs, /main\.focus\(\{ preventScroll: true \}\)/, 'page navigation must not scroll the focused main element');
  assert.match(oabcJs, /win\.scrollTo\(0, 0\)/, 'page navigation must reset the page scroll to the top');
  assert.match(oabcCss, /\.oabc-main \{[^}]*scroll-margin-top: 64px;/, 'main must reserve space under the sticky header');
});

// ---------------------------------------------------------------- live refresh
class FakeClassList {
  private values = new Set<string>();
  add(...names: string[]) { names.forEach((name) => this.values.add(name)); }
  remove(...names: string[]) { names.forEach((name) => this.values.delete(name)); }
  toggle(name: string, force?: boolean) {
    const next = force === undefined ? !this.values.has(name) : force;
    if (next) this.values.add(name); else this.values.delete(name);
    return next;
  }
  contains(name: string) { return this.values.has(name); }
}

class FakeElement {
  id: string;
  hidden = false;
  innerHTML = '';
  textContent = '';
  value = '';
  style: Record<string, string> = {};
  classList = new FakeClassList();
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(event: any) => void>>();
  constructor(id = '') { this.id = id; }
  setAttribute(name: string, value: unknown) { this.attrs.set(name, String(value)); }
  getAttribute(name: string) { return this.attrs.has(name) ? this.attrs.get(name)! : null; }
  removeAttribute(name: string) { this.attrs.delete(name); }
  hasAttribute(name: string) { return this.attrs.has(name); }
  addEventListener(type: string, handler: (event: any) => void) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, handler: (event: any) => void) {
    const list = this.listeners.get(type) || [];
    const index = list.indexOf(handler);
    if (index !== -1) list.splice(index, 1);
  }
  trigger(type: string) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {} };
    (this.listeners.get(type) || []).forEach((handler) => handler(event));
  }
  focus() { fakeActiveElement = this; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest(selector: string) {
    if (selector.indexOf('data-action') !== -1 && this.getAttribute('data-action') !== null) return this;
    if (selector.indexOf('data-history-filter') !== -1) {
      const value = this.getAttribute('data-history-filter');
      if (value !== null && !(selector.indexOf(':not') !== -1 && value === 'query')) return this;
    }
    return null;
  }
  matches() { return false; }
  appendChild() {}
  removeChild() {}
}

let fakeActiveElement: any = null;

function liveSnapshotFixture(revision: number, label: string): any {
  return {
    schemaVersion: 1,
    revision,
    observedAt: `2026-12-08T10:0${Math.min(revision, 9)}:00+07:00`,
    source: 'live-read-only',
    home: {
      state: 'ready',
      checkedAt: `10:0${Math.min(revision, 9)} ICT`,
      needsYou: [{
        itemNumber: 4000 + revision,
        project: 'Atlas',
        status: 'needs-you',
        title: { en: `Live item ${label}`, th: `รายการสด ${label}` },
        question: { en: `Question ${label}`, th: `คำถาม ${label}` },
        options: { en: ['Yes', 'No'], th: ['ใช่', 'ไม่ใช่'] },
      }],
      quota: [{ provider: 'OpenAI', status: 'ready', label: { en: 'Ready', th: 'พร้อม' }, detail: { en: 'Live quota', th: 'โควตาสด' }, progress: { value: 10, max: 100 } }],
      bots: [{ name: `Celadon ${label}`, status: 'working', label: { en: 'Working', th: 'กำลังทำงาน' } }],
      backup: null,
    },
    projects: [{
      id: 'atlas',
      title: `Atlas Live ${label}`,
      detail: { en: `Live project ${label}`, th: `โปรเจกต์สด ${label}` },
      effectiveProfile: 'Live Profile',
      skillCount: 3,
      context: 'Shared',
      openItems: [{ itemNumber: 4000 + revision, title: { en: `Open ${label}`, th: `เปิด ${label}` }, status: 'needs-you' }],
      workspaces: [{ name: 'live-worktree', kind: 'worktree' }],
    }],
    bots: [{
      id: 'celadon',
      localId: 'local-celadon',
      name: `Celadon ${label}`,
      status: 'working',
      label: { en: 'Working', th: 'กำลังทำงาน' },
      profile: 'Live Profile',
      detail: `Live bot ${label}`,
    }],
    history: [{
      id: `live-${revision}`,
      kind: 'history',
      revision,
      title: { en: `Live history ${label}`, th: `ประวัติสด ${label}` },
      resource: 'quota-policy.json',
      month: '2026-12',
      project: 'atlas',
      bot: 'all',
      at: { en: `10:0${Math.min(revision, 9)} ICT`, th: `10:0${Math.min(revision, 9)} ICT` },
      before: 'highFiveHour: 50',
      after: 'highFiveHour: 55',
    }],
    remoteAccessSummary: { mode: 'off' },
  };
}

function createFakeOabcRuntime(initialSnapshot: any) {
  const elements = new Map<string, FakeElement>();
  [
    'oabcSurface', 'oabcHome', 'oabcComing', 'oabcStatus', 'oabcRail', 'oabcMenu', 'oabcScrim',
    'oabcPalette', 'oabcPaletteInput', 'oabcPaletteResults', 'oabcPaletteEmpty', 'oabcTheme',
    'oabcLang', 'shell', 'legacySurface', 'oabcBackHome', 'oabcSearchButton', 'logout',
    'oabcMain', 'oabcPageHome', 'oabcPageComing', 'oabcModeBadge', 'view',
  ].forEach((id) => elements.set(id, new FakeElement(id)));
  const pageLinks = ['home', 'projects', 'bots', 'tools', 'history', 'settings', 'help'].map((id) => {
    const link = new FakeElement('page-' + id);
    link.setAttribute('data-page', id);
    return link;
  });
  const docListeners = new Map<string, Array<(event: any) => void>>();
  const winListeners = new Map<string, Array<(event: any) => void>>();
  const fakeLocation = { hash: '' };
  const fakeHistory = {
    replaceState(_state: unknown, _title: string, url: string) {
      if (typeof url === 'string' && url.charAt(0) === '#') fakeLocation.hash = url;
    },
  };
  let mutationCallback: (() => void) | null = null;
  const doc: any = {
    visibilityState: 'visible',
    activeElement: null,
    documentElement: new FakeElement('html'),
    addEventListener(type: string, handler: (event: any) => void) {
      const list = docListeners.get(type) || [];
      list.push(handler);
      docListeners.set(type, list);
    },
    removeEventListener() {},
    getElementById(id: string) { return elements.get(id) || null; },
    querySelectorAll(selector: string) { return selector === '[data-page]' ? pageLinks : []; },
    querySelector() { return null; },
    createElement() { return new FakeElement(); },
    execCommand() { return false; },
    body: new FakeElement('body'),
  };
  const state = {
    snapshot: clone(initialSnapshot),
    fail: false,
    failStatus: 503,
    deferred: null as null | { snapshot: any; resolve: () => void; promise: Promise<void> },
  };
  const fetchCalls: string[] = [];
  const unauthorizedCalls: string[] = [];
  const queuedSnapshots: any[] = [];
  const fetchStub = (url: string) => {
    fetchCalls.push(String(url));
    if (url === ui.SNAPSHOT_URL) {
      if (state.deferred) {
        const deferred = state.deferred;
        state.deferred = null;
        return deferred.promise.then(() => ({ ok: true, json: () => Promise.resolve(clone(deferred.snapshot)) }));
      }
      if (state.fail) return Promise.resolve({ ok: false, status: state.failStatus, json: () => Promise.resolve({}) });
      if (queuedSnapshots.length) {
        const queued = queuedSnapshots.shift();
        return Promise.resolve({ ok: true, json: () => Promise.resolve(clone(queued)) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve(clone(state.snapshot)) });
    }
    if (url === ui.FIXTURE_URL) return Promise.resolve({ ok: true, json: () => Promise.resolve(clone(fixture)) });
    return Promise.reject(new Error('unexpected fetch ' + url));
  };
  const eventSources: any[] = [];
  class FakeEventSource {
    url: string;
    readyState = 1;
    onmessage: ((event: any) => void) | null = null;
    onerror: (() => void) | null = null;
    private listeners = new Map<string, Array<(event: any) => void>>();
    constructor(url: string) {
      this.url = url;
      eventSources.push(this);
    }
    addEventListener(type: string, handler: (event: any) => void) {
      const list = this.listeners.get(type) || [];
      list.push(handler);
      this.listeners.set(type, list);
    }
    close() { this.readyState = 2; }
    emit(type: string, payload: unknown) {
      const event = { type, data: JSON.stringify(payload) };
      (this.listeners.get(type) || []).forEach((handler) => handler(event));
      if (type === 'message' && this.onmessage) this.onmessage(event);
    }
  }
  const timers: Array<{ id: number; delay: number; callback: () => void; cleared: boolean }> = [];
  let timerSequence = 0;
  const win: any = {
    localStorage: {
      values: new Map<string, string>([['oabc-lang', 'en']]),
      getItem(key: string) { return this.values.has(key) ? this.values.get(key) : null; },
      setItem(key: string, value: string) { this.values.set(key, String(value)); },
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    setTimeout(callback: () => void, delay?: number) {
      timerSequence += 1;
      timers.push({ id: timerSequence, delay: Number(delay) || 0, callback, cleared: false });
      return timerSequence;
    },
    clearTimeout(handle: number) {
      const timer = timers.filter((entry) => entry.id === handle)[0];
      if (timer) timer.cleared = true;
    },
    MutationObserver: class {
      constructor(callback: () => void) { mutationCallback = callback; }
      observe() {}
      disconnect() {}
    },
    location: fakeLocation,
    history: fakeHistory,
    addEventListener(type: string, handler: (event: any) => void) {
      const list = winListeners.get(type) || [];
      list.push(handler);
      winListeners.set(type, list);
    },
    removeEventListener() {},
    fetch: fetchStub,
    EventSource: FakeEventSource,
    navigator: {},
    scrollTo() {},
    document: doc,
    OrcaApp: {
      handleUnauthorized(message: string) { unauthorizedCalls.push(String(message)); },
    },
  };
  return {
    doc,
    win,
    fetchCalls,
    eventSources,
    unauthorizedCalls,
    setSnapshot(snapshot: any) { state.snapshot = clone(snapshot); },
    setFailure(fail: boolean, status = 503) { state.fail = fail; state.failStatus = status; },
    queueSnapshots(snapshots: any[]) { snapshots.forEach((snapshot) => queuedSnapshots.push(clone(snapshot))); },
    runTimers(delay?: number) {
      const due = timers.filter((timer) => !timer.cleared && (delay === undefined || timer.delay === delay));
      due.forEach((timer) => { timer.cleared = true; timer.callback(); });
    },
    pendingTimers(delay?: number) {
      return timers.filter((timer) => !timer.cleared && (delay === undefined || timer.delay === delay)).length;
    },
    deferNextSnapshot(snapshot: any) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      state.deferred = { snapshot: clone(snapshot), resolve, promise };
      return () => resolve();
    },
    element(id: string) { return elements.get(id)!; },
    page(id: string) { pageLinks.find((link) => link.getAttribute('data-page') === id)!.trigger('click'); },
    setVisibility(value: string) { doc.visibilityState = value; },
    dispatchDoc(type: string) { (docListeners.get(type) || []).forEach((handler) => handler({ type })); },
    notifyShellMutation() { if (mutationCallback) mutationCallback(); },
    emit(type: string, payload: unknown) { eventSources[eventSources.length - 1].emit(type, payload); },
    dispatch(type: string) { (winListeners.get(type) || []).forEach((handler) => handler({ type })); },
    dispose() {
      (winListeners.get('beforeunload') || []).forEach((handler) => handler({ type: 'beforeunload' }));
    },
  };
}

async function flushLiveRefresh() {
  for (let index = 0; index < 30; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('live snapshot revision advances update Home, Projects and Bots automatically and keep last-good when a read fails', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();

    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/, 'initial authenticated snapshot populates Home');
    assert.deepEqual(runtime.fetchCalls, [ui.SNAPSHOT_URL], 'the live snapshot route is preferred over the fixture');
    assert.equal(runtime.eventSources.length, 1, 'one snapshot event stream is opened');
    assert.equal(runtime.eventSources[0].url, ui.EVENTS_URL);

    runtime.setSnapshot(liveSnapshotFixture(2, 'Two'));
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Live item Two/, 'Home re-renders when revision advances');
    assert.doesNotMatch(runtime.element('oabcHome').innerHTML, /Live item One/);

    runtime.page('projects');
    await flushLiveRefresh();
    assert.match(runtime.element('oabcComing').innerHTML, /Atlas Live Two/, 'Projects renders the live snapshot');

    runtime.setSnapshot(liveSnapshotFixture(3, 'Three'));
    runtime.emit('snapshot-changed', { revision: 3, observedAt: '2026-12-08T10:03:00+07:00' });
    await flushLiveRefresh();
    assert.match(runtime.element('oabcComing').innerHTML, /Atlas Live Three/, 'the current Projects view refreshes in place');
    assert.doesNotMatch(runtime.element('oabcComing').innerHTML, /Atlas Live Two/);

    runtime.page('bots');
    await flushLiveRefresh();
    assert.match(runtime.element('oabcComing').innerHTML, /Celadon Three/, 'Bots renders the live snapshot');
    assert.match(runtime.element('oabcComing').innerHTML, /Live bot Three/);

    runtime.setFailure(true);
    runtime.emit('snapshot-changed', { revision: 4, observedAt: '2026-12-08T10:04:00+07:00' });
    await flushLiveRefresh();
    const staleBots = runtime.element('oabcComing').innerHTML;
    assert.match(staleBots, /Stale/, 'a failed read shows the stale indicator');
    assert.match(staleBots, /Celadon Three/, 'the last-good Bots view stays visible');
  } finally {
    runtime.dispose();
  }
  assert.equal(runtime.eventSources[0].readyState, 2, 'unload closes the event stream');
});

test('switching back to Home after an SSE update on another view re-renders the latest Bot status', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Celadon One/);

    runtime.page('bots');
    await flushLiveRefresh();
    runtime.setSnapshot(liveSnapshotFixture(2, 'Two'));
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();
    assert.match(runtime.element('oabcComing').innerHTML, /Celadon Two/, 'the other view received the update');

    runtime.page('home');
    await flushLiveRefresh();
    const home = runtime.element('oabcHome').innerHTML;
    assert.match(home, /Live item Two/, 'Home shows the latest snapshot after switching back');
    assert.match(home, /Celadon Two/, 'Home Bot status reflects the SSE update received on another view');
    assert.doesNotMatch(home, /Celadon One/);
  } finally {
    runtime.dispose();
  }
});

test('a 401/403 snapshot response clears the live view and returns to the login state', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/);
    assert.equal(runtime.eventSources.length, 1);

    runtime.setFailure(true, 403);
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();

    const home = runtime.element('oabcHome').innerHTML;
    assert.doesNotMatch(home, /Live item One/, 'revoked snapshot data must not stay rendered');
    assert.match(home, /Session ended/, 'the UI reports the ended session instead of stale data');
    assert.equal(runtime.eventSources[0].readyState, 2, 'the revoked event stream is closed');
    assert.equal(runtime.unauthorizedCalls.length, 1, 'the legacy auth controller is asked to show login');
    assert.equal(runtime.element('oabcModeBadge').getAttribute('data-mode'), 'signed-out', 'the badge no longer claims live data');
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS), 0, 'a 401/403 stops SSE reconnection');
  } finally {
    runtime.dispose();
  }
});

test('live mode renders genuine empty Projects and Bots states instead of synthetic fixtures', async () => {
  const snapshot = liveSnapshotFixture(1, 'One');
  snapshot.projects = [];
  snapshot.bots = [];
  const runtime = createFakeOabcRuntime(snapshot);
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();

    runtime.page('projects');
    await flushLiveRefresh();
    const projects = runtime.element('oabcComing').innerHTML;
    assert.match(projects, /data-live-empty="projects"/, 'live Projects keeps an explicit empty state');
    assert.match(projects, /No local projects yet/);
    assert.doesNotMatch(projects, /Atlas Index|Cedar Archive|Maple Notes/, 'live empty mode never falls back to fixture projects');

    runtime.page('bots');
    await flushLiveRefresh();
    const bots = runtime.element('oabcComing').innerHTML;
    assert.match(bots, /data-live-empty="bots"/, 'live Bots keeps an explicit empty state');
    assert.match(bots, /No local bots yet/);
    assert.doesNotMatch(bots, /Celadon|Juniper|Iris/, 'live empty mode never falls back to fixture bots');
  } finally {
    runtime.dispose();
  }
});

test('View bot opens a real live bot id that is absent from the preview fixture', async () => {
  const snapshot = liveSnapshotFixture(1, 'One');
  snapshot.bots[0].id = 'real-live-bot-9';
  snapshot.bots[0].localId = 'real-live-bot-9';
  snapshot.bots[0].name = 'Real Live Bot';
  const runtime = createFakeOabcRuntime(snapshot);
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    runtime.page('bots');
    await flushLiveRefresh();
    const host = runtime.element('oabcComing');
    assert.match(host.innerHTML, /Real Live Bot/);

    host.setAttribute('data-action', 'view-bot');
    host.setAttribute('data-bot-id', 'real-live-bot-9');
    host.trigger('click');
    assert.match(host.innerHTML, /Real Live Bot/, 'the live bot detail renders');
    assert.match(host.innerHTML, /Local bot · real-live-bot-9/);
    assert.doesNotMatch(host.innerHTML, /data-action="view-bot"/, 'the list is replaced by the selected bot detail');
  } finally {
    runtime.dispose();
  }
});

test('opaque snapshot IDs render and select cleanly while raw internal IDs never appear', async () => {
  const snapshot = liveSnapshotFixture(1, 'Opaque');
  snapshot.projects[0] = {
    ...snapshot.projects[0],
    id: 'mach_0a1b2c3d--proj_4e5f6a7b',
    machineId: 'internal-machine-123',
    projectId: 'proj_4e5f6a7b',
    title: 'Project proj_4e5f6a7b',
  };
  snapshot.bots[0] = {
    ...snapshot.bots[0],
    id: 'bot_1a2b3c4d',
    localId: 'bot_1a2b3c4d',
    name: 'Opaque Bot',
    agent: 'private-agent',
  };
  const runtime = createFakeOabcRuntime(snapshot);
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();

    runtime.page('bots');
    await flushLiveRefresh();
    const botHost = runtime.element('oabcComing');
    assert.match(botHost.innerHTML, /Opaque Bot/);
    assert.match(botHost.innerHTML, /data-bot-id="bot_1a2b3c4d"/, 'the opaque bot ID is the selection key');
    assert.doesNotMatch(
      botHost.innerHTML,
      /internal-bot-123|private-agent|customer-project|internal-machine-123/,
      'raw internal IDs and agents never reach rendered markup',
    );

    botHost.setAttribute('data-action', 'view-bot');
    botHost.setAttribute('data-bot-id', 'bot_1a2b3c4d');
    botHost.trigger('click');
    assert.match(botHost.innerHTML, /Local bot · bot_1a2b3c4d/, 'View bot selects the opaque ID');

    runtime.page('projects');
    await flushLiveRefresh();
    const projectHost = runtime.element('oabcComing');
    assert.match(projectHost.innerHTML, /Project proj_4e5f6a7b/);
    assert.match(
      projectHost.innerHTML,
      /data-project-id="mach_0a1b2c3d--proj_4e5f6a7b"/,
      'the composite opaque ID is the project selection key',
    );
    assert.doesNotMatch(
      projectHost.innerHTML,
      /internal-bot-123|private-agent|customer-project|internal-machine-123/,
      'raw internal IDs never reach the Projects view',
    );

    projectHost.setAttribute('data-action', 'select-project');
    projectHost.setAttribute('data-project-id', 'mach_0a1b2c3d--proj_4e5f6a7b');
    projectHost.trigger('click');
    assert.match(projectHost.innerHTML, /Project proj_4e5f6a7b/, 'Projects selection renders the opaque project');
  } finally {
    runtime.dispose();
  }
});

test('a 401/403 also clears hidden Projects/Bots DOM and stops focus/visibility/poll reads', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    runtime.page('projects');
    await flushLiveRefresh();
    assert.match(runtime.element('oabcComing').innerHTML, /Atlas Live One/, 'Projects rendered before the revocation');

    runtime.setFailure(true, 403);
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();

    assert.equal(runtime.element('oabcComing').innerHTML, '', 'hidden Projects/Bots markup is cleared, not only Home');
    const snapshotReads = () => runtime.fetchCalls.filter((url) => url === ui.SNAPSHOT_URL).length;
    const afterFailure = snapshotReads();

    runtime.setVisibility('visible');
    runtime.dispatchDoc('visibilitychange');
    runtime.dispatchDoc('focus');
    runtime.dispatch('focus');
    await flushLiveRefresh();
    assert.equal(snapshotReads(), afterFailure, 'focus/visibility handlers stop issuing snapshot GETs after 401/403');

    runtime.runTimers(ui.LIVE_POLL_INTERVAL_MS);
    await flushLiveRefresh();
    assert.equal(snapshotReads(), afterFailure, 'fallback polling is stopped after 401/403');
    assert.equal(runtime.pendingTimers(ui.LIVE_POLL_INTERVAL_MS), 0, 'no poll timer is left armed');
  } finally {
    runtime.dispose();
  }
});

test('SSE backoff is not reset on open, only after a stream stays healthy', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.equal(runtime.eventSources.length, 1);

    runtime.emit('open', {});
    runtime.eventSources[0].onerror!();
    await flushLiveRefresh();
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS), 1, 'an open-then-drop still backs off from the base delay');
    runtime.runTimers(ui.SSE_RECONNECT_BASE_MS);
    await flushLiveRefresh();
    assert.equal(runtime.eventSources.length, 2);

    runtime.emit('open', {});
    runtime.eventSources[1].onerror!();
    await flushLiveRefresh();
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS * 2), 1, 'opening again does not reset the doubled delay');
    runtime.runTimers(ui.SSE_RECONNECT_BASE_MS * 2);
    await flushLiveRefresh();
    assert.equal(runtime.eventSources.length, 3);

    runtime.emit('open', {});
    runtime.runTimers(ui.SSE_RECONNECT_STABILITY_MS);
    await flushLiveRefresh();
    runtime.eventSources[2].onerror!();
    await flushLiveRefresh();
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS), 1, 'a stream that stayed healthy resets the backoff to base');
  } finally {
    runtime.dispose();
  }
});

test('SSE onerror reconnects with bounded exponential backoff and stops on auth failure', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.equal(runtime.eventSources.length, 1);
    assert.equal(runtime.element('oabcModeBadge').getAttribute('data-mode'), 'live');

    runtime.eventSources[0].onerror!();
    await flushLiveRefresh();
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS), 1, 'first reconnect waits for the base delay');
    runtime.runTimers(ui.SSE_RECONNECT_BASE_MS);
    await flushLiveRefresh();
    assert.equal(runtime.eventSources.length, 2, 'the stream reconnects after the base delay');

    runtime.eventSources[1].onerror!();
    await flushLiveRefresh();
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS * 2), 1, 'the next delay doubles');
    runtime.runTimers(ui.SSE_RECONNECT_BASE_MS * 2);
    await flushLiveRefresh();
    assert.equal(runtime.eventSources.length, 3);

    runtime.setFailure(true, 403);
    runtime.eventSources[2].onerror!();
    await flushLiveRefresh();
    assert.equal(runtime.pendingTimers(ui.SSE_RECONNECT_BASE_MS), 0, 'auth failure cancels reconnection');
    assert.equal(runtime.element('oabcModeBadge').getAttribute('data-mode'), 'signed-out');
  } finally {
    runtime.dispose();
  }
});

test('the mode badge and index tooltip describe preview versus live read-only state', () => {
  assert.match(indexHtml, /id="oabcModeBadge"/);
  assert.match(indexHtml, /data-mode="preview"/);
  assert.match(indexHtml, /data-mode-label-en>Preview data</);
  assert.doesNotMatch(indexHtml, /No live Orca reads in this chunk/);
  assert.match(oabcJs, /Live read-only/);
  assert.match(oabcJs, /data-mode-label-en/);
});

test('live history escapes hostile record IDs in rendered attributes and text', () => {
  const snapshot = liveSnapshotFixture(1, 'One');
  snapshot.history[0].id = 'live"><img src=x onerror="alert(1)"><script>bad()</script>';
  const view = ui.createLiveSnapshotView(snapshot, 'en');
  assert.equal(view.ok, true, 'the hostile ID must survive normalization for the render test to be meaningful');
  const html = ui.renderReadOnlyPage('history', 'en', undefined, undefined, undefined, undefined, {
    live: { history: view.history },
  });
  assert.doesNotMatch(html, /<img\b/i, 'live IDs must never inject elements through innerHTML');
  assert.doesNotMatch(html, /<script\b/i, 'live IDs must never inject scripts through innerHTML');
  assert.match(html, /data-history-id="live&quot;&gt;&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;&lt;script&gt;bad\(\)&lt;\/script&gt;"/,
    'the live ID is escaped for the quoted attribute context');
  assert.match(html, /Live history One/, 'the record still renders normally after escaping');
});

test('an authoritative empty live history renders an explicit empty state instead of fixtures', () => {
  const snapshot = liveSnapshotFixture(1, 'One');
  snapshot.history = [];
  const view = ui.createLiveSnapshotView(snapshot, 'en');
  assert.equal(view.ok, true);
  const html = ui.renderReadOnlyPage('history', 'en', undefined, undefined, undefined, undefined, {
    live: { history: view.history },
  });
  assert.doesNotMatch(html, /Quota policy saved/, 'empty live history must not fall back to synthetic fixtures');
  assert.doesNotMatch(html, /Atlas pilot/, 'empty live history must not fall back to synthetic fixtures');
  assert.match(html, /data-history-empty/, 'the empty state is explicit');
  assert.match(html, /No history has been recorded yet/);
  assert.match(html, /Live read-only/, 'live filter bar is still shown for an authoritative empty list');
});

test('live History selects any live record, switches tabs and clears filters against live data, and refreshes in place', async () => {
  const initial = liveSnapshotFixture(1, 'One');
  initial.history.push({
    id: 'live-report-1',
    kind: 'report',
    title: { en: 'Live report One', th: 'รายงานสด One' },
    resource: 'archive/report',
    month: '2026-12',
    project: 'atlas',
    bot: 'all',
    at: { en: '08 Dec 2026, 10:01 ICT', th: '8 ธ.ค. 2026, 10:01 ICT' },
    item: 77,
    body: { en: 'Live report body', th: 'เนื้อหารายงานสด' },
  });
  const runtime = createFakeOabcRuntime(initial);
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    const host = runtime.element('oabcComing');

    runtime.page('history');
    assert.match(host.innerHTML, /Live history One/, 'live history list renders');
    assert.match(host.innerHTML, /Live report One/, 'live reports render in the same live list');

    host.setAttribute('data-action', 'select-history-entry');
    host.setAttribute('data-history-id', 'live-report-1');
    host.trigger('click');
    assert.match(host.innerHTML, /Live report body/, 'selecting a non-first live record shows its detail');
    assert.match(host.innerHTML, /Item · #77/);
    host.removeAttribute('data-history-id');

    host.setAttribute('data-action', 'switch-history-view');
    host.setAttribute('data-history-view', 'report');
    host.trigger('click');
    assert.match(host.innerHTML, /Live report One/, 'switching to Reports keeps live report data');
    assert.doesNotMatch(host.innerHTML, /Live history One/, 'switching to Reports filters out live history records');

    host.removeAttribute('data-action');
    host.setAttribute('data-history-view', 'report');
    host.setAttribute('data-history-filter', 'month');
    host.value = '2099-01';
    host.trigger('change');
    assert.match(host.innerHTML, /No history in this filter/, 'a live filter can legitimately produce no records');

    host.setAttribute('data-action', 'clear-history-filters');
    host.removeAttribute('data-history-filter');
    host.trigger('click');
    assert.match(host.innerHTML, /Live history One/, 'clearing filters returns to the live history list');
    assert.doesNotMatch(host.innerHTML, /Quota policy saved/, 'clearing filters never selects a fixture record');

    const next = liveSnapshotFixture(2, 'Two');
    runtime.setSnapshot(next);
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();
    assert.match(host.innerHTML, /Live history Two/, 'an open History view refreshes automatically when the revision advances');
    assert.doesNotMatch(host.innerHTML, /Live history One/);
  } finally {
    runtime.dispose();
  }
});

test('a revision event arriving during an older in-flight request triggers a follow-up refetch', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/);

    runtime.setSnapshot(liveSnapshotFixture(3, 'Three'));
    const resolveOlder = runtime.deferNextSnapshot(liveSnapshotFixture(2, 'Two'));
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();
    runtime.emit('snapshot-changed', { revision: 3, observedAt: '2026-12-08T10:03:00+07:00' });
    await flushLiveRefresh();
    assert.doesNotMatch(runtime.element('oabcHome').innerHTML, /Live item Two/, 'the older request is still in flight');

    resolveOlder();
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Live item Three/,
      'the newer revision is not dropped when the older response resolves first');
    const snapshotCalls = runtime.fetchCalls.filter((url) => url === ui.SNAPSHOT_URL);
    assert.equal(snapshotCalls.length, 3, 'initial read, in-flight read and the follow-up refetch');
  } finally {
    runtime.dispose();
  }
});

test('an unresolved pending revision survives the exhausted fallback budget and normal polling catches up', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/);
    const snapshotReads = () => runtime.fetchCalls.filter((url) => url === ui.SNAPSHOT_URL).length;
    assert.equal(snapshotReads(), 1, 'the initial live read');

    // Every read after the revision 5 notification answers with revision 2: the
    // event read, its three immediate follow-ups, and four reads in each of the
    // five bounded fallback cycles.
    const older = liveSnapshotFixture(2, 'Two');
    runtime.setSnapshot(liveSnapshotFixture(5, 'Five'));
    runtime.queueSnapshots(new Array(4 + (4 * ui.LIVE_FALLBACK_RETRY_LIMIT)).fill(null).map(() => older));
    runtime.emit('snapshot-changed', { revision: 5, observedAt: '2026-12-08T10:05:00+07:00' });
    await flushLiveRefresh();

    assert.match(runtime.element('oabcHome').innerHTML, /Live item Two/,
      'the older snapshot is applied while the newer revision stays pending');
    assert.equal(snapshotReads(), 5, 'initial read, event read and three immediate follow-ups');
    assert.equal(runtime.pendingTimers(ui.LIVE_FALLBACK_RETRY_MS), 1,
      'the first bounded fallback retry is scheduled');

    for (let cycle = 1; cycle <= ui.LIVE_FALLBACK_RETRY_LIMIT; cycle += 1) {
      assert.equal(runtime.pendingTimers(ui.LIVE_FALLBACK_RETRY_MS), 1,
        `fallback cycle ${cycle} is scheduled within the budget`);
      runtime.runTimers(ui.LIVE_FALLBACK_RETRY_MS);
      await flushLiveRefresh();
      assert.match(runtime.element('oabcHome').innerHTML, /Live item Two/,
        `fallback cycle ${cycle} still answers with the older snapshot`);
    }
    assert.equal(snapshotReads(), 5 + (4 * ui.LIVE_FALLBACK_RETRY_LIMIT),
      'each fallback cycle read once plus its three immediate follow-ups');
    assert.equal(runtime.pendingTimers(ui.LIVE_FALLBACK_RETRY_MS), 0,
      'the fast fallback budget ends without scheduling another timer');
    assert.doesNotMatch(runtime.element('oabcHome').innerHTML, /Live item Five/);

    // The unresolved revision is retained, so the healthy event stream no
    // longer suppresses the normal poll and it reads again.
    assert.equal(runtime.pendingTimers(ui.LIVE_POLL_INTERVAL_MS), 1, 'normal polling stays scheduled');
    runtime.runTimers(ui.LIVE_POLL_INTERVAL_MS);
    await flushLiveRefresh();
    assert.equal(snapshotReads(), 5 + (4 * ui.LIVE_FALLBACK_RETRY_LIMIT) + 1,
      'normal polling reads even while the stream is healthy because the revision is pending');
    assert.match(runtime.element('oabcHome').innerHTML, /Live item Five/,
      'normal polling catches up to the newer snapshot');
    assert.doesNotMatch(runtime.element('oabcHome').innerHTML, /Live item Two/);

    runtime.runTimers(ui.LIVE_POLL_INTERVAL_MS);
    await flushLiveRefresh();
    assert.equal(snapshotReads(), 5 + (4 * ui.LIVE_FALLBACK_RETRY_LIMIT) + 1,
      'once caught up the healthy stream suppresses polling again');
  } finally {
    runtime.dispose();
  }
});

test('an already open Bots view updates in place when a successful newer snapshot arrives', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    runtime.page('bots');
    await flushLiveRefresh();
    const host = runtime.element('oabcComing');
    assert.match(host.innerHTML, /Celadon One/, 'Bots renders the first live snapshot');
    assert.match(host.innerHTML, /Live bot One/);
    assert.match(host.innerHTML, /<li>Live Profile<\/li>/, 'Bots renders the first live profile');
    assert.match(host.innerHTML, /1 local bots/);

    const next = liveSnapshotFixture(2, 'Two');
    next.bots[0].name = 'Celadon Two Renamed';
    next.bots[0].detail = 'Live bot Two updated';
    next.bots[0].profile = 'Live Profile Two';
    next.bots.push({
      id: 'iris-two',
      localId: 'local-iris-two',
      name: 'Iris Two',
      status: 'waiting',
      label: { en: 'Waiting', th: 'กำลังรอ' },
      profile: 'Live Profile Two',
      detail: 'Live bot Iris Two',
    });
    runtime.setSnapshot(next);
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();

    assert.match(host.innerHTML, /Celadon Two Renamed/, 'the open Bots view re-renders the changed bot name');
    assert.doesNotMatch(host.innerHTML, /Celadon One/, 'the previous bot content is replaced');
    assert.match(host.innerHTML, /Live bot Two updated/, 'changed bot detail is visible without navigation');
    assert.match(host.innerHTML, /<li>Live Profile Two<\/li>/, 'the changed bot profile is displayed in the already open view');
    assert.doesNotMatch(host.innerHTML, /<li>Live Profile<\/li>/, 'the previous bot profile is replaced');
    assert.match(host.innerHTML, /Iris Two/, 'a new bot appears in the already open view');
    assert.match(host.innerHTML, /2 local bots/, 'the live inventory count updates in place');
    assert.doesNotMatch(host.innerHTML, /Stale/, 'a successful newer snapshot is not marked stale');
  } finally {
    runtime.dispose();
  }
});

test('malformed or invalid 200 snapshot responses mark last-good data stale', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/);

    const invalidRevision = liveSnapshotFixture(2, 'Two');
    invalidRevision.revision = '2';
    runtime.setSnapshot(invalidRevision);
    runtime.emit('snapshot-changed', { revision: 2, observedAt: '2026-12-08T10:02:00+07:00' });
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Stale/, 'an invalid revision on a 200 marks last-good data stale');
    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/, 'last-good data stays visible');

    const rejectedShape = liveSnapshotFixture(3, 'Three');
    rejectedShape.schemaVersion = 99;
    runtime.setSnapshot(rejectedShape);
    runtime.emit('snapshot-changed', { revision: 3, observedAt: '2026-12-08T10:03:00+07:00' });
    await flushLiveRefresh();
    assert.match(runtime.element('oabcHome').innerHTML, /Stale/, 'a rejected snapshot shape on a 200 marks last-good data stale');
    assert.match(runtime.element('oabcHome').innerHTML, /Live item One/);
    assert.doesNotMatch(runtime.element('oabcHome').innerHTML, /Live item Three/);
  } finally {
    runtime.dispose();
  }
});

test('quotaGuard copy in department cards states the Swarm-only rule in EN and TH', () => {
  const departmentCardPath = path.join(projectRoot, 'public', 'components', 'department-card.js');
  (globalThis as any).OrcaChoiceList = { render: () => '<div data-choice-list></div>', efforts: () => [] };
  localRequire(departmentCardPath);
  const departmentCard = (globalThis as any).OrcaDepartmentCard;

  const en = departmentCard.SWARM_POLICY.en;
  const th = departmentCard.SWARM_POLICY.th;
  assert.match(en.quotaGuardHelp, /The launcher skips a provider below this threshold for new parallel chunks\./);
  assert.match(en.quotaGuardHelp, /Single workers and reviewers still follow reserve and stop gates\./);
  assert.match(en.quotaGuardHelp, /Set 0 to turn off this guard\./);
  assert.match(th.quotaGuardHelp, /ตัวเปิด worker ข้ามค่ายที่โควตาเหลือต่ำกว่าค่านี้เมื่อเริ่มชิ้นงานขนานใหม่/);
  assert.match(th.quotaGuardHelp, /คนทำเดี่ยวและคนตรวจยังใช้เกณฑ์สำรองและหยุด/);
  assert.doesNotMatch(en.quotaGuardHelp, /pause only new parallel Swarm chunks|stop all work|stop everything/i);
  assert.doesNotMatch(th.quotaGuardHelp, /หยุดเฉพาะชิ้นงาน Swarm ขนานใหม่|หยุดงานทั้งหมด/);

  const dept = {
    escalation: { failThreshold: 2, strategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
    coordinatorFallback: false,
    swarm: { enabled: true, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
    autoPick: { enabled: false },
    blocked: [],
    workers: [],
    reviewers: [],
    reviewersEnabled: true,
  };
  const summaryEn = departmentCard.summaryText(dept, 'en');
  const summaryTh = departmentCard.summaryText(dept, 'th');
  assert.match(summaryEn, /Swarm: On \(live limit 3, parallel quota guard 30%\)/);
  assert.doesNotMatch(summaryEn, /only new parallel Swarm chunks/);
  assert.match(summaryTh, /Swarm: เปิด \(เพดานงาน 3, กันโควตางานขนาน 30%\)/);

  const makeApp = (lang: 'en' | 'th') => ({
    lang,
    options: [],
    profile: { departments: { development: JSON.parse(JSON.stringify(dept)) } },
    ui: { collapsedDepts: {}, advancedDepts: {} },
    emptyDepartment: () => JSON.parse(JSON.stringify(dept)),
    departmentDefinition: () => ({ label: 'Development', bot: 'tuesday' }),
    warningsForDept: () => [],
    touch: () => {},
    renderDepartmentCard: () => {},
  });
  const renderedEn = departmentCard.render(makeApp('en'), 'development');
  const renderedTh = departmentCard.render(makeApp('th'), 'development');
  assert.match(renderedEn, /Quota guard \(%\): pause only new parallel Swarm chunks/);
  assert.match(renderedEn, /The launcher skips a provider below this threshold for new parallel chunks\./);
  assert.match(renderedTh, /หยุดเฉพาะชิ้นงาน Swarm ขนานใหม่/);
  assert.match(renderedTh, /ตัวเปิด worker ข้ามค่ายที่โควตาเหลือต่ำกว่าค่านี้เมื่อเริ่มชิ้นงานขนานใหม่/);
});

test('settings panel exposes live coordinators, quota thresholds and Grill Me 2.1-2.4 controls', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'settings-panel.js'), 'utf8');
  assert.match(source, /data-live-coordinators/);
  assert.match(source, /name="coordinatorProvider"/);
  assert.match(source, /ผู้ประสานหลัก/);
  assert.match(source, /quotaMode/);
  assert.match(source, /value="main"/);
  assert.match(source, /value="allCoordinators"/);
  assert.match(source, /value="custom"/);
  assert.match(source, /reserveFiveHour/);
  assert.match(source, /reserveWeekly/);
  assert.match(source, /stopFiveHour/);
  assert.match(source, /stopWeekly/);
  assert.match(source, /stopMonthly/);
  assert.match(source, /highFiveHour/);
  assert.match(source, /maxCacheAgeMinutes/);
  assert.match(source, /name="allowActive"/);
  assert.match(source, /name="allowMismatch"/);
  assert.match(source, /name="allowCoordinatorForWorkers"/);
  assert.match(source, /data-quota-stale/);
  assert.match(source, /saveQuotaPolicy/);
  assert.match(source, /relationRevision/);
  const appSource = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(appSource, /expectedRelationRevision/);
  assert.match(appSource, /relationRevision: response\.relationRevision/);
  assert.match(appSource, /\/api\/oabc\/owner-reauth/);
  assert.match(appSource, /x-oabc-reauth/);
});

test('Low2 legacy settings form collects owner re-auth for protected fields', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'settings-panel.js'), 'utf8');
  assert.match(source, /name="currentPassword"/, 'the legacy settings form has an owner password field');
  assert.match(source, /data-settings-form/);
  assert.match(source, /patch\.currentPassword/, 'the protected-field save sends currentPassword');
  assert.match(source, /ownerPassword\.value = ''/, 'the password is cleared from the DOM after saving');
  assert.match(source, /Protected fields are read-only from a remote device/i);
  assert.match(source, /ฟิลด์ที่ป้องกันแก้ไขได้เฉพาะบนเครื่องคอมหลักเท่านั้น/);
});

test('blocked panel copy scopes globalBlocked to workers/reviewers and Auto-pick in EN and TH', () => {
  const source = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'blocked-panel.js'), 'utf8');
  assert.match(source, /workers\/reviewers/);
  assert.match(source, /Auto-pick/);
  assert.match(source, /launch-worker\.py/);
  assert.match(source, /Coordinator bots are not launched via launch-worker\.py/);
  assert.doesNotMatch(source, /มีผลกับทุกแผนกและบอทผู้ประสาน/);
});

test('Low3 legacy UI clears the #view DOM on 401 / auth loss', () => {
  const appJs = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(appJs, /function clearView\(\)\s*\{[\s\S]*?view\.innerHTML = ''/, 'a clearView helper empties #view');
  assert.match(
    appJs,
    /function handleUnauthorized\(message, requestSessionNumber\)[\s\S]{0,1000}clearView\(\)/,
    'handleUnauthorized clears stale settings/quota DOM (and any typed password input) before showing login',
  );
});

// ---------------------------------------------------------------------------
// P3 security fix 4 addendum (Saturday UI findings)
// ---------------------------------------------------------------------------

test('Addendum 4: OABC Models & Quota reserve recipients read the live quota-policy mode', () => {
  const render = (mode: string | null) => ui.renderReadOnlyPage(
    'settings', 'en', undefined, undefined, undefined, undefined,
    {
      settings: { category: 'models', query: '' },
      live: mode === null ? null : { quotaPolicy: { reserveForMode: mode } },
    },
  );
  assert.match(render('main'), /Reserve recipients<\/strong><small>Main coordinator only/);
  assert.doesNotMatch(render('main'), /All coordinators/);
  assert.match(render('allCoordinators'), /All coordinators/);
  assert.match(render('custom'), /Custom bot list/);
  // No live policy -> documented default `main`, never the stale allCoordinators copy.
  assert.match(render(null), /Main coordinator only/);
});

test('Addendum 3: the legacy surface has an EN/TH toggle and its own language key', () => {
  const indexHtml = fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(indexHtml, /id="legacySurface"[^>]*data-lang="th"/);
  assert.match(indexHtml, /id="legacyLang"/);
  assert.match(appJs, /orca-legacy-lang/);
  assert.match(appJs, /App\.setLegacyLanguage\s*=/);
  assert.match(appJs, /function localizeLegacyChrome\(/);
  assert.match(appJs, /getElementById\('legacyLang'\)|\$\('legacyLang'\)/);
});

test('Addendum 1: the legacy quota toast localizes and names the invalid field', () => {
  const appJs = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'settings-panel.js'), 'utf8');
  assert.match(appJs, /function quotaPolicyErrorMessage\(/);
  assert.match(appJs, /Quota policy is invalid/);
  assert.match(appJs, /นโยบายโควตาไม่ถูกต้อง/);
  assert.match(appJs, /policy\.defaults\.reserve\.fiveHour/);
  assert.match(appJs, /data\.field/);
  assert.match(settingsJs, /function panelLang\(/);
  assert.match(settingsJs, /function panelT\(/);
});

test('Addendum N2: legacy Settings/Departments/Blocked copy routes through EN/TH i18n', () => {
  const settingsJs = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'settings-panel.js'), 'utf8');
  const departmentsJs = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'departments-panel.js'), 'utf8');
  const blockedJs = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'blocked-panel.js'), 'utf8');
  for (const source of [settingsJs, departmentsJs, blockedJs]) {
    assert.match(source, /function panelLang\(/);
    assert.match(source, /function panelT\(/);
  }
  assert.match(settingsJs, /panelT\(app, 'Settings', 'การตั้งค่า'\)/);
  assert.match(settingsJs, /Quota policy \(quota-policy\.json\)/);
  assert.match(settingsJs, /Save quota policy/);
  assert.match(settingsJs, /Reserve · 5 hours \(%\)/);
  assert.match(settingsJs, /Stop · monthly \(%\)/);
  assert.match(departmentsJs, /Manage departments/);
  assert.match(departmentsJs, /Sync from Orca/);
  assert.match(blockedJs, /Global blocked rules/);
  assert.match(blockedJs, /Department-specific blocked rules/);
  assert.doesNotMatch(blockedJs, /lang="en"/, 'the old static EN-only subtitle is gone');
  const appJs = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(appJs, /legacyT\('Quota policy saved', 'บันทึกนโยบายโควตาแล้ว'\)/);
});

test('Addendum N3: opening the legacy console syncs orca-legacy-lang to the OABC language', () => {
  const oabcJs = fs.readFileSync(path.join(projectRoot, 'public', 'oabc.js'), 'utf8');
  const showLegacy = oabcJs.match(/function showLegacy\(tab(?:, options)?\)[\s\S]*?\n    \}/)?.[0] || '';
  assert.match(showLegacy, /orca-legacy-lang/);
  assert.match(showLegacy, /normalizeLang\(state\.lang\)/);
  assert.match(showLegacy, /setLegacyLanguage/);
  assert.match(showLegacy, /localStorage\.setItem/);
  assert.ok(
    showLegacy.indexOf('orca-legacy-lang') < showLegacy.indexOf('state.legacyOpen = true'),
    'the language key is synced before the legacy surface is shown',
  );
});

test('P3-9 F1: reopening Legacy from OABC re-renders the quota strip and remote badge in the OABC language', () => {
  const thai = /[\u0E00-\u0E7F]/;
  const oabcJs = fs.readFileSync(path.join(projectRoot, 'public', 'oabc.js'), 'utf8');
  const showLegacy = oabcJs.match(/function showLegacy\(tab(?:, options)?\)[\s\S]*?\n    \}/)?.[0] || '';
  // The regression: `{ render: false }` skipped renderQuota/renderRemoteBadge,
  // so both kept the previous language after switching in OABC and reopening.
  assert.match(
    showLegacy,
    /setLegacyLanguage\(legacyLang\)/,
    'showLegacy must call the default render so the quota strip and remote badge follow the OABC language',
  );
  assert.doesNotMatch(
    showLegacy,
    /setLegacyLanguage\([^)]*render:\s*false/,
    'render:false leaves the quota strip and remote badge in the previous language',
  );

  const { App, elements } = createLegacySandbox({ lang: 'th' });
  App.state = {
    settings: { remoteAccess: { mode: 'off', preferredMode: 'off' } },
    quota: null,
    profile: null,
  };
  // What the fixed showLegacy call does: no options object, so the badge and
  // strip are rendered in the incoming language immediately.
  App.setLegacyLanguage('en');
  assert.equal(elements.remoteBadge.textContent, 'This PC only');
  assert.match(elements.quotaStrip.innerHTML, /No quota data yet/);
  assert.equal(thai.test(elements.quotaStrip.innerHTML), false, 'the EN quota strip must be Thai-free');

  // Old behaviour for contrast: render:false leaves both pieces untouched.
  App.setLegacyLanguage('th');
  assert.equal(elements.remoteBadge.textContent, 'เฉพาะเครื่องนี้');
  assert.match(elements.quotaStrip.innerHTML, /[\u0E00-\u0E7F]/);
  App.setLegacyLanguage('en', { render: false });
  assert.equal(elements.remoteBadge.textContent, 'เฉพาะเครื่องนี้', 'render:false is the previous-language bug');
  assert.match(elements.quotaStrip.innerHTML, /[\u0E00-\u0E7F]/, 'render:false leaves the quota strip in Thai');
});

test('Addendum N4: OABC Models & Quota threshold rows read the live quota-policy', () => {
  const render = (quotaPolicy: any) => ui.renderReadOnlyPage(
    'settings', 'en', undefined, undefined, undefined, undefined,
    { settings: { category: 'models', query: '' }, live: { quotaPolicy } },
  );
  const live = render({
    reserveForMode: 'main',
    reserve: { fiveHour: 60, weekly: 70 },
    stop: { fiveHour: 91, weekly: 92, monthly: 93 },
    highFiveHour: 50,
  });
  assert.match(live, /Quota reserve<\/strong><small>60% in 5 hours · 70% weekly/);
  assert.match(live, /Stop thresholds<\/strong><small>91% in 5 hours · 92% weekly · 93% monthly/);
  // No live thresholds -> keep the static documented preview values.
  const fallback = render({ reserveForMode: 'main' });
  assert.match(fallback, /65% in 5 hours · 75% weekly/);
  assert.match(fallback, /90% in 5 hours · 95% weekly · 98% monthly/);
});

// ---------------------------------------------------------------------------
// P3 fix round 6 (E): complete EN localization sweep
// ---------------------------------------------------------------------------

test('E: every legacy panel renders without Thai characters in EN mode', () => {
  const thai = /[\u0E00-\u0E7F]/;
  // Load the real components onto globalThis (they use window when present).
  for (const name of ['choice-list.js', 'department-card.js', 'quota-strip.js', 'departments-panel.js', 'blocked-panel.js', 'settings-panel.js', 'profile-editor-state.js']) {
    localRequire(path.join(projectRoot, 'public', 'components', name));
  }

  const storage = {
    store: {} as Record<string, string>,
    getItem(key: string) { return this.store[key] ?? null; },
    setItem(key: string, value: string) { this.store[key] = String(value); },
    removeItem(key: string) { delete this.store[key]; }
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
    fetch: async () => ({ ok: true, text: async () => '{}' }),
    localStorage: storage,
    navigator: { userAgent: 'test' },
    location: { reload() {} },
    document: documentStub,
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    OrcaChoiceList: (globalThis as any).OrcaChoiceList,
    OrcaDepartmentCard: (globalThis as any).OrcaDepartmentCard,
    OrcaQuotaStrip: (globalThis as any).OrcaQuotaStrip,
    OrcaDepartmentsPanel: (globalThis as any).OrcaDepartmentsPanel,
    OrcaBlockedPanel: (globalThis as any).OrcaBlockedPanel,
    OrcaSettingsPanel: (globalThis as any).OrcaSettingsPanel,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'profile-editor-state.js'), 'utf8'), sandbox, { filename: 'profile-editor-state.js' });
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'render-gate.js'), 'utf8'), sandbox, { filename: 'render-gate.js' });
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  const App = sandbox.OrcaApp;
  assert.ok(App, 'public/app.js must expose OrcaApp');

  App.lang = 'en';
  App.authenticated = true;
  App.isLoopbackDirect = true;
  App.ui = { collapsedDepts: {}, advancedDepts: { 'dept_aaaaaaaa': true }, selectedMode: null };
  App.auth = { hasPassword: true, isLoopbackDirect: true };
  App.health = {};
  App.warnings = [];
  App.unsavedIds = new Set();
  App.options = {
    optionsByProvider: {
      claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] }
    },
    departments: {}
  };
  const department = {
    workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
    reviewersEnabled: true,
    reviewers: [],
    escalation: { enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
    coordinatorFallback: false,
    swarm: { enabled: true, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
    autoPick: { enabled: false },
    blocked: []
  };
  App.profile = { id: 'p1', name: 'Work profile', departments: { 'dept_aaaaaaaa': JSON.parse(JSON.stringify(department)) }, blocked: [] };
  App.state = {
    settings: { coordinatorProvider: 'claude', globalBlocked: [], optionsPath: 'x', sundayThresholdsPath: 'y', sundayLatestReadingPath: 'z', auth: { requirePasswordOnPc: true } },
    profiles: [App.profile],
    activeId: 'p1',
    optionsError: '',
    options: App.options,
    quotaPolicy: {
      revision: 1,
      corrupt: false,
      policy: {
        schemaVersion: 1,
        defaults: { reserve: { fiveHour: 65, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } },
        overrides: {},
        reserveFor: { mode: 'main', bots: [] },
        unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: false },
        maxCacheAgeMinutes: 15,
        zeroPercentWithoutResetIsUnknown: true,
        highFiveHour: 50
      }
    },
    quota: { source: 'orca-cli', fetchedAt: new Date().toISOString(), stale: false, thresholdsLoaded: true, units: [{ provider: 'claude', status: 'ready', fiveHour: { usedPercent: 12 }, weekly: { usedPercent: 30 } }] },
    coordinatorProviders: [{ id: 'bot_x', name: 'Coordinator', provider: 'claude', main: true }],
    devices: [],
    dataDir: 'data'
  };
  App.config = { version: 1, hidden: [], overrides: {}, custom: [] };
  App.deptRecords = [{ key: 'dept_aaaaaaaa', label: 'Development', bot: '', source: 'sunday', hidden: false, available: true }];
  App.quota = () => App.state.quota;
  App.devices = () => [{ id: 'd1', name: 'Phone', isCurrent: false, lastUsedAt: new Date(Date.now() - 3600_000).toISOString() }];
  App.canManage = () => true;
  App.isDesktop = () => false;
  App.warningsForDept = () => [];
  App.remoteStatus = () => ({
    mode: 'off',
    preferredMode: 'tailscale-funnel',
    bindHost: '127.0.0.1',
    port: 3000,
    activeUrl: null,
    unverifiedDoors: [],
    tailscale: { installed: false, installation: 'not-installed', version: null, loggedIn: false, funnelEnabled: false, serveEnabled: false, funnelState: 'closed', serveState: 'closed', dnsName: null },
    cloudflare: { installed: true, configured: false, hostname: '', tunnelName: '', accessConfigured: false, running: false },
    options: [
      { mode: 'tailscale-funnel', available: false, active: false, url: null, reason: 'reason th', reasonEn: 'Install Tailscale and sign in', reasonTh: 'reason th', setupStepsEn: ['Install Tailscale', 'Sign in'], setupStepsTh: ['ติดตั้ง Tailscale', 'ล็อกอิน'] },
      { mode: 'tailscale-serve', available: true, active: false, url: null },
      { mode: 'cloudflare-tunnel', available: true, active: false, url: null },
      { mode: 'off', available: true, active: true, url: null }
    ]
  });

  const panels: Array<[string, string]> = [
    ['settings', (globalThis as any).OrcaSettingsPanel.render(App)],
    ['departments', (globalThis as any).OrcaDepartmentsPanel.render(App)],
    ['blocked', (globalThis as any).OrcaBlockedPanel.render(App)],
    ['quota-strip', (globalThis as any).OrcaQuotaStrip.render(App)],
    ['profile+department-card', App.renderProfileView()],
  ];
  for (const [name, html] of panels) {
    assert.equal(typeof html, 'string', `${name} must render`);
    const match = html.match(/[\u0E00-\u0E7F].{0,40}/);
    assert.equal(thai.test(html), false, `${name} must not contain Thai characters in EN mode (saw: ${match ? match[0] : ''})`);
  }
  // Sanity: the same panels do render Thai in TH mode.
  App.lang = 'th';
  assert.equal(thai.test((globalThis as any).OrcaSettingsPanel.render(App)), true);
  assert.equal(thai.test(App.renderProfileView()), true);
  App.lang = 'en';

  // Owner-password server errors are localized by code, never the raw Thai text.
  assert.match(App.localizedApiError({ message: 'รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง', data: { code: 'OWNER_REAUTH_INVALID' } }), /Owner password is incorrect/);
  assert.equal(thai.test(App.localizedApiError({ message: 'x', data: { code: 'OWNER_REAUTH_INVALID' } })), false);
  // Every server error code in routes.ts / server-v2.ts has an EN message and
  // never falls back to the raw Thai text, whatever the code.
  const routesSource = fs.readFileSync(path.join(projectRoot, 'src', 'routes.ts'), 'utf8')
    + fs.readFileSync(path.join(projectRoot, 'src', 'server-v2.ts'), 'utf8');
  const serverCodes = new Set<string>(
    Array.from(routesSource.matchAll(/code:\s*'([A-Z0-9_]+)'/g)).map((match) => match[1]),
  );
  for (const code of [
    'INVALID_CURRENT_PASSWORD', 'INVALID_NEW_PASSWORD', 'SETTINGS_INVALID_PATH',
    'SESSIONS_REVOKE_FAILED', 'PAIRING_REVOKE_FAILED', 'DEVICES_REVOKE_FAILED',
    'SETTINGS_WRITE_FAILED', 'ROLLBACK_FAILED', 'ROLLBACK_PARTIAL', 'AUDIT_WRITE_FAILED',
    'AUDIT_UNAVAILABLE', 'RESET_LOCK_TIMEOUT', 'RESET_RATE_LIMITED', 'BINDINGS_CORRUPT',
    'INVALID_BINDING', 'REVISION_CONFLICT', 'REVISION_OVERFLOW', 'WRITE_FAILED', 'NOT_OWNER_PC',
    'INVALID_POLICY', 'CORRUPT_STORE',
  ]) serverCodes.add(code);
  assert.ok(serverCodes.size >= 30, `expected many server error codes, saw ${serverCodes.size}`);
  for (const code of serverCodes) {
    assert.ok(App.apiErrorCodes.includes(code), `server error code ${code} needs an EN/TH message`);
    const text = App.localizedApiError({ message: 'ข้อผิดพลาดภาษาไทย', data: { code } });
    assert.ok(text && text.length > 0, `${code} must produce a message`);
    assert.equal(thai.test(text), false, `${code} must not render Thai in EN mode (saw: ${text})`);
  }
  // No handler may display a raw API message directly in EN mode.
  const appSource = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.doesNotMatch(appSource, /App\.toast\(\s*error\.message/);
  assert.doesNotMatch(appSource, /setFormError\([^)]*error\.message/);
  assert.doesNotMatch(appSource, /remoteError\s*=\s*\{[^}]*error\.message/);
  // Relative time follows the language toggle.
  assert.equal(thai.test(App.formatRelative(new Date(Date.now() - 5 * 60_000).toISOString())), false);
  assert.match(App.formatRelative(new Date(Date.now() - 5 * 60_000).toISOString()), /min ago/);
});

// ---------------------------------------------------------------------------
// P3 M2 (chunk 2 fix round 2): the three new UI strings name the right file in
// both languages. The quota lock text must never send the owner to the saved
// policy file and must not claim another writer as a fact.
// ---------------------------------------------------------------------------
test('P3 M2: the three new UI strings name the right files in EN and TH', () => {
  for (const lang of ['en', 'th'] as const) {
    const { App } = createLegacySandbox({ lang });
    const quota = App.localizedApiError({ message: 'server text', data: { code: 'QUOTA_POLICY_LOCK_UNAVAILABLE' } });
    assert.match(quota, /quota-policy\.lock/, `${lang}: the quota text must name quota-policy.lock`);
    assert.doesNotMatch(quota, /quota-policy\.json/, `${lang}: the quota text must never name the saved policy file`);
    assert.doesNotMatch(quota, /another writer|ผู้เขียนรายอื่น/,
      `${lang}: the quota text must not state "locked by another writer" as fact`);

    const refused = App.localizedApiError({ message: 'server text', data: { code: 'PROFILE_DELETE_REFUSED' } });
    const failed = App.localizedApiError({ message: 'server text', data: { code: 'PROFILE_DELETE_FAILED' } });
    const partial = App.localizedApiError({ message: 'server text', data: { code: 'PROFILE_DELETE_PARTIAL' } });
    assert.match(refused, lang === 'en' ? /was not deleted/ : /ยังไม่ได้ลบโปรไฟล์/);
    assert.equal(failed, refused, `${lang}: PROFILE_DELETE_FAILED has the same definite copy as REFUSED`);
    assert.match(partial, lang === 'en' ? /only partly deleted/ : /เพียงบางส่วน/);
    for (const [code, text] of [['PROFILE_DELETE_REFUSED', refused], ['PROFILE_DELETE_PARTIAL', partial]] as const) {
      assert.doesNotMatch(text, /quota-policy\./, `${lang} ${code}: must not name a quota policy or lock file`);
      assert.doesNotMatch(text, /another writer|ผู้เขียนรายอื่น/, `${lang} ${code}: must not blame another writer`);
    }
  }
});

// ---------------------------------------------------------------------------
// Item 295: the quota-policy lock recovery stays until keyboard dismissal, a
// later toast, leaving Settings or session loss; ordinary toasts still time out.
// ---------------------------------------------------------------------------
test('Item 295: the lock recovery toast has keyboard dismissal and clears on settings exit', async () => {
  const { App, elements, element, sandbox } = createLegacySandbox({
    lang: 'en',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      headers: { get() { return null; } },
      text: async () => JSON.stringify({ error: 'lock text', code: 'QUOTA_POLICY_LOCK_UNAVAILABLE' }),
    }),
  });
  const timers: Array<{ fn: () => void; ms: number }> = [];
  sandbox.setTimeout = (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; };
  sandbox.clearTimeout = () => undefined;
  App.state = { quotaPolicy: {} };

  assert.equal(await App.saveQuotaPolicy({}, '', 1), false);
  const el = elements['toast'];
  assert.equal(el.classList.contains('hidden'), false, 'the lock recovery is visible');
  assert.equal(el.classList.contains('sticky'), true, 'the lock recovery is sticky');
  assert.equal(timers.length, 0, 'the lock recovery must not schedule its three-second hide');
  assert.match(el.children[0].textContent, /quota-policy\.lock/);
  const dismiss = el.children.find((child: any) => child && child.className === 'toast-dismiss');
  assert.ok(dismiss, 'the owner gets a focusable Dismiss button');
  assert.equal(dismiss.type, 'button');
  dismiss.listeners.click();
  assert.equal(el.classList.contains('hidden'), true, 'dismiss hides the recovery');

  App.tab = 'settings';
  await App.saveQuotaPolicy({}, '', 1);
  assert.equal(el.classList.contains('hidden'), false, 'the next recovery is visible');
  App.setTab('profile');
  assert.equal(el.classList.contains('hidden'), true, 'leaving Settings clears the recovery');

  App.tab = 'settings';
  await App.saveQuotaPolicy({}, '', 1);
  element('shell').classList.remove('hidden');
  App.authenticated = true;
  App.handleUnauthorized('session expired', App.getAuthSessionNumber());
  assert.equal(el.classList.contains('hidden'), true, 'session loss clears the recovery');

  timers.length = 0;
  App.toast('Settings saved', 'ok');
  App.clearStickyToast();
  assert.equal(el.classList.contains('hidden'), false, 'clearing a sticky message leaves an ordinary toast visible');
  assert.equal(el.textContent, 'Settings saved', 'clearing a sticky message does not erase an ordinary toast');
  assert.equal(timers.length, 1, 'an ordinary toast still schedules a timer');
  assert.equal(timers[0].ms, 3000, 'ordinary toasts still last three seconds');
  timers[0].fn();
  assert.equal(el.classList.contains('hidden'), true);

  const signOut = createLegacySandbox({ lang: 'en' });
  signOut.App.authenticated = true;
  signOut.App.toast('Recovery', 'danger', { sticky: true });
  await signOut.App.logout();
  assert.equal(signOut.App.authenticated, false, 'signing out all devices leaves the page unauthenticated');
  assert.equal(signOut.elements['toast'].classList.contains('hidden'), true, 'sign-out clears the sticky recovery');

  const appSource = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
  assert.match(appSource, /backHome\.addEventListener\('click', App\.clearStickyToast\)/,
    'returning to OABC Home clears a stale Settings recovery');
});

// ---------------------------------------------------------------------------
// Item 283 G2 round 2 (finding 6): the conflict comparison renders the values
// of the reviewed snapshot, not a count summary; the blocklist is complete with
// rule reasons; selection names come from the inspected snapshot; and the Thai
// comparison localizes workers, reviewers, maximum effort and swarm.
// ---------------------------------------------------------------------------
test('G2 round 2: the conflict comparison shows every changed value, names and Thai labels', () => {
  const thai = /[\u0E00-\u0E7F]/;
  const { App, sandbox } = createLegacySandbox({ lang: 'en' });

  const department = (overrides: any) => ({
    workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
    reviewersEnabled: true,
    reviewers: [{ provider: 'claude', agent: 'claude', model: 'haiku', effort: 'low' }],
    escalation: {
      enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort',
      maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [],
    },
    coordinatorFallback: false,
    swarm: { enabled: true, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
    autoPick: { enabled: false },
    blocked: [],
    ...overrides,
  });
  const rules = (side: string, count: number) => Array.from({ length: count }, (_, index) => ({
    id: `${side}-rule-${index}`,
    provider: 'claude',
    model: `${side}-model-${index}`,
    effort: 'high',
    reason: `${side}-reason-${index}`,
  }));

  App.lang = 'en';
  App.authenticated = true;
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.warnings = [];
  App.unsavedIds = new Set();
  App.deptRecords = [{ key: 'dept_review_01', label: 'Development', bot: '', source: 'sunday', hidden: false, available: true }];
  App.config = { version: 1, hidden: [], overrides: {}, custom: [] };
  App.options = {
    optionsByProvider: { claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] } },
    departments: {},
  };
  App.warningsForDept = () => [];
  App.state = {
    settings: {}, quota: null, options: App.options, devices: [],
    activeId: 'acted-profile', activeRevision: 'selection-acted',
    profiles: [{ id: 'p1', name: 'Draft profile', revision: 'rev-draft' }],
  };
  App.profile = {
    id: 'p1',
    name: 'Draft profile',
    revision: 'rev-draft',
    departments: {
      dept_review_01: department({}),
    },
    blocked: rules('draft', 6),
  };
  const latest = {
    id: 'p1',
    name: 'Draft profile',
    revision: 'rev-latest',
    savedAt: new Date().toISOString(),
    departments: {
      dept_review_01: department({
        workers: [{ provider: 'claude', agent: 'claude', model: 'sonnet', effort: 'medium' }],
        reviewers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
        escalation: {
          enabled: true, failThreshold: 4, strategy: 'increase_effort', effectiveStrategy: 'increase_effort',
          maxEffort: 'medium', returnToDesignOnFailure: true, escalationWorkers: [],
        },
        swarm: { enabled: false, maxWorkers: 5, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 10 },
      }),
    },
    blocked: rules('latest', 7),
  };
  const conflict = (kind: string, reviewed: any) => ({
    kind,
    profileId: 'p1',
    editor: { id: 'p1', seq: 3, rev: 1 },
    action: {
      kind, profileId: 'p1', editor: { id: 'p1', seq: 3, rev: 1 },
      profileRevision: 'rev-draft', activeRevision: 'selection-acted', activeId: 'acted-profile',
      names: { 'acted-profile': 'Review A' }, activeName: 'Review A',
    },
    currentRevision: 'rev-latest',
    loading: false,
    latest: reviewed.profile,
    latestActiveRevision: 'selection-latest',
    latestActiveId: 'new-profile',
    reviewed,
    inspectFailed: false,
    keepDraftOpen: false,
    sending: false,
  });
  const reviewed = {
    profile: latest,
    activeRevision: 'selection-latest',
    activeId: 'new-profile',
    // The inspected snapshot knows the new selection's name; the picker cache
    // does not, so a bare id here would be a regression.
    names: { p1: 'Draft profile', 'acted-profile': 'Review A', 'new-profile': 'Review D' },
    readAt: Date.now(),
  };
  App.profileConflict = null;
  seedEditorConflict(sandbox, App, {
    profile: App.profile,
    selection: { known: true, activeId: 'acted-profile', activeLabel: 'Review A', revision: 'selection-acted' },
    operation: 'Activate',
    latest: latest,
    readSelection: { known: true, activeId: 'new-profile', activeLabel: 'Review D', revision: 'selection-latest' },
  });

  const comparisonOf = (html: string): string => {
    const start = html.indexOf('<div class="profile-conflict-details">');
    assert.ok(start >= 0, 'the conflict notice must render its details');
    const end = html.indexOf('<p class="profile-conflict-hint">', start);
    return html.slice(start, end > start ? end : undefined);
  };

  const en = comparisonOf(App.renderProfileView());
  assert.equal(thai.test(en), false, 'the EN comparison must not contain Thai characters');
  for (const label of ['Workers', 'Reviewers', 'Maximum effort', 'Swarm', 'Development']) {
    assert.ok(en.includes(label), `the EN comparison must name "${label}"`);
  }
  for (const value of ['<dd>opus</dd>', '<dd>sonnet</dd>', '<dd>medium</dd>', '<dd>haiku</dd>', '<dd>low</dd>', 'Maximum effort: your draft high · latest medium']) {
    assert.ok(en.includes(value), `the EN comparison must show the reviewed value ${value}`);
  }
  assert.equal(en.includes('claude/opus/high'), false, 'the comparison has no slash-joined choice or rule line');
  for (let index = 0; index < 6; index += 1) {
    assert.ok(en.includes(`draft-model-${index}`), `draft blocklist rule ${index} must be shown`);
    assert.ok(en.includes(`draft-reason-${index}`), `draft blocklist reason ${index} must be shown`);
  }
  for (let index = 0; index < 7; index += 1) {
    assert.ok(en.includes(`latest-model-${index}`), `latest blocklist rule ${index} must be shown`);
    assert.ok(en.includes(`latest-reason-${index}`), `latest blocklist reason ${index} must be shown`);
  }
  assert.doesNotMatch(en, /\+\d+\b/, 'the blocklist is never truncated with a +N marker');
  assert.ok(en.includes('Review D'), 'the latest selection name comes from the inspected snapshot');
  assert.equal(en.includes('new-profile'), false, 'a known selection name never renders as a bare id');
  assert.ok(en.includes('Review A'), 'the acted selection keeps the name the user saw');

  App.lang = 'th';
  const th = comparisonOf(App.renderProfileView());
  for (const label of ['คนทำ', 'คนตรวจ', 'effort สูงสุด', 'สวอม']) {
    assert.ok(th.includes(label), `the Thai comparison must render "${label}"`);
  }
  for (const leak of ['Workers', 'Reviewers', 'Maximum effort', 'Swarm']) {
    assert.equal(th.includes(leak), false, `the Thai comparison must not keep the English label "${leak}"`);
  }
  assert.ok(th.includes('Review D'), 'the Thai comparison also keeps the inspected selection name');

  // Two different departments must never read as identical: only the
  // escalation threshold differs here, and the notice names that value.
  App.lang = 'en';
  const sameName = { ...latest, name: App.profile.name, blocked: JSON.parse(JSON.stringify(App.profile.blocked)) };
  App.profile.departments.dept_review_01 = department({});
  sameName.departments = { dept_review_01: department({ escalation: { ...department({}).escalation, failThreshold: 5 } }) };
  seedEditorConflict(sandbox, App, {
    profile: App.profile,
    selection: { known: true, activeId: 'profile-1', activeLabel: 'Draft profile', revision: 'selection-acted' },
    operation: 'Save',
    latest: sameName,
    readSelection: { known: true, activeId: 'profile-1', activeLabel: 'Draft profile', revision: 'selection-latest' },
  });
  const thresholdOnly = comparisonOf(App.renderProfileView());
  assert.ok(thresholdOnly.includes('Rounds before escalating'), 'the escalation threshold difference must be named');
  assert.match(thresholdOnly, /Rounds before escalating: your draft 2 · latest 5/, 'both threshold values must be shown');
  assert.equal(
    thresholdOnly.includes('The latest profile values match your draft.'),
    false,
    'a different threshold must never render as an identical profile',
  );
});

test('Amendment 5 section 4: the profile and selection sentences are independent and never false (EN and TH)', () => {
  const { App, sandbox } = createLegacySandbox({ lang: 'en' });
  App.authenticated = true;
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.warnings = [];
  App.options = { optionsByProvider: {}, departments: {} };
  App.deptRecords = [];

  const saved = (id: string, name: string, revision: string, extra?: any) => Object.assign({
    schemaVersion: 2,
    id,
    name,
    departments: {},
    blocked: [{ id: id + '-rule', provider: 'claude', model: 'opus', effort: 'high', reason: 'shared reason' }],
    revision,
  }, extra || {});

  const render = (options: any): string => {
    seedEditorConflict(sandbox, App, options);
    const html = App.renderProfileView();
    const start = html.indexOf('<div class="profile-conflict-details">');
    assert.ok(start >= 0, 'the comparison details render');
    const end = html.indexOf('<p class="profile-conflict-hint">', start);
    return html.slice(start, end > start ? end : undefined);
  };

  // A profile-only version change plus an Alpha -> Beta selection change: each
  // side has its own sentence, and the removed general sentence never appears.
  const base = saved('p1', 'Alpha', 'rev-1');
  const newer = saved('p1', 'Alpha', 'rev-2');
  const alpha = { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 'sel-1' };
  const beta = { known: true, activeId: 'p2', activeLabel: 'Beta', revision: 'sel-2' };
  let en = render({
    profile: base,
    selection: alpha,
    operation: 'Activate',
    latest: newer,
    readSelection: beta,
  });
  assert.match(en, /The active profile selection changed\./);
  assert.match(en, /<dt>Selection when you acted<\/dt><dd>“Alpha”<\/dd>/);
  assert.match(en, /<dt>Latest selection<\/dt><dd>“Beta”<\/dd>/);
  assert.match(en, /The saved profile has a new version, but its saved values are unchanged\./);
  assert.equal(en.includes('The version changed. The values shown are the same.'), false,
    'the removed general sentence never appears');
  assert.equal(en.includes('The active profile selection is unchanged.'), false,
    'a different selection is never called unchanged');

  App.lang = 'th';
  let th = App.renderProfileView();
  assert.match(th, /การเลือกโปรไฟล์ที่ใช้งานเปลี่ยนไป/);
  assert.match(th, /<dt>การเลือกเมื่อตอนทำรายการ<\/dt><dd>“Alpha”<\/dd>/);
  assert.match(th, /<dt>การเลือกล่าสุด<\/dt><dd>“Beta”<\/dd>/);
  assert.match(th, /โปรไฟล์ที่บันทึกไว้เป็นรุ่นใหม่ แต่ค่าที่บันทึกไว้ไม่เปลี่ยน/);
  assert.equal(th.includes('รุ่นข้อมูลเปลี่ยน แต่ค่าที่แสดงยังเหมือนเดิม'), false);

  // A dirty draft never hides the profile sentence (previous finding 5).
  App.lang = 'en';
  en = render({
    profile: base,
    draft: saved('p1', 'Alpha edited', 'rev-1'),
    dirty: true,
    selection: alpha,
    operation: 'Save',
    latest: newer,
    readSelection: alpha,
  });
  assert.match(en, /The saved profile has a new version, but its saved values are unchanged\./,
    'a dirty draft does not hide the profile sentence');
  assert.match(en, /The name is different\./, 'the draft differences stay separate');

  // A changed profile value removes only its own sentence.
  const changed = saved('p1', 'Renamed on the server', 'rev-2');
  en = render({
    profile: base,
    selection: alpha,
    operation: 'Activate',
    latest: changed,
    readSelection: beta,
  });
  assert.equal(en.includes('The saved profile has a new version, but its saved values are unchanged.'), false,
    'a real value change is never called unchanged');
  assert.match(en, /The active profile selection changed\./);

  // A selection-only version change names the still-active profile.
  en = render({
    profile: base,
    selection: alpha,
    operation: 'Activate',
    latest: newer,
    readSelection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 'sel-2' },
  });
  assert.match(en, /The active selection has a new version, but the active profile is still “Alpha”\./);
  assert.equal(en.includes('The active profile selection is unchanged.'), false,
    'a new selection version alone is not called unchanged');

  // None active in both, and only the selection version changed.
  en = render({
    profile: base,
    selection: { known: true, activeId: null, activeLabel: null, revision: 'sel-1' },
    operation: 'Activate',
    latest: newer,
    readSelection: { known: true, activeId: null, activeLabel: null, revision: 'sel-2' },
  });
  assert.match(en, /The active selection has a new version, but there is still no active profile\./);

  // Unknown selection is shown only as unknown: not none, changed or unchanged.
  en = render({
    profile: base,
    selection: alpha,
    operation: 'Activate',
    latest: newer,
    readSelection: { known: false, activeId: null, activeLabel: null, revision: null },
  });
  assert.match(en, /Active profile unknown/);
  assert.equal(en.includes('No active profile'), false, 'Unknown is never shown as none');
  assert.equal(en.includes('The active profile selection changed.'), false);
  assert.equal(en.includes('The active profile selection is unchanged.'), false);
  assert.equal(en.includes('The active selection has a new version'), false);
});

test('section 4: department rule split renders each side as a separate list', () => {
  const { App, sandbox } = createLegacySandbox({ lang: 'en' });
  App.authenticated = true;
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.warnings = [];
  App.options = { optionsByProvider: {}, departments: {} };
  App.deptRecords = [{ key: 'dev', label: 'Development', bot: '', source: 'sunday', hidden: false, available: true }];
  const department = (blocked: any[]) => ({
    workers: [], reviewersEnabled: false, reviewers: [],
    escalation: { enabled: false, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: false, escalationWorkers: [] },
    coordinatorFallback: false,
    swarm: { enabled: false, maxWorkers: 1, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 0 },
    autoPick: { enabled: false }, blocked,
  });
  const profile = (revision: string, blocked: any[]) => ({
    schemaVersion: 2, id: 'p1', name: 'Alpha', revision, blocked: [],
    departments: { dev: department(blocked) },
  });
  const draft = profile('rev-1', [{ id: 'rule-one', provider: 'claude', model: 'opus', effort: 'high', reason: 'first; claude/opus/high — second' }]);
  const latest = profile('rev-2', [
    { id: 'rule-a', provider: 'claude', model: 'opus', effort: 'high', reason: 'first' },
    { id: 'rule-b', provider: 'claude', model: 'opus', effort: 'high', reason: 'second' },
  ]);
  seedEditorConflict(sandbox, App, {
    profile: draft, selection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 'sel-1' },
    operation: 'Activate', latest,
    readSelection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 'sel-1' },
  });
  const html = App.renderProfileView();
  assert.match(html, /<p class="profile-conflict-subhead">Your draft<\/p><ul class="profile-conflict-rules"><li><dl class="profile-conflict-fields">.*<dt>Reason<\/dt><dd>first; claude\/opus\/high — second<\/dd><\/div><\/dl><\/li><\/ul>/,
    'draft department rules are one list item with labelled fields');
  assert.match(html, /<p class="profile-conflict-subhead">Latest<\/p><ul class="profile-conflict-rules"><li><dl class="profile-conflict-fields">.*<dd>first<\/dd><\/div><\/dl><\/li><li><dl class="profile-conflict-fields">.*<dd>second<\/dd><\/div><\/dl><\/li><\/ul>/,
    'latest department rules are two list items with labelled fields');
});

test('section 4: Gone notices compare attempted and inspected selection independently', () => {
  const { App, sandbox } = createLegacySandbox({ lang: 'en' });
  App.authenticated = true;
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.warnings = [];
  App.options = { optionsByProvider: {}, departments: {} };
  App.deptRecords = [];
  const profile = { schemaVersion: 2, id: 'gone-target', name: 'Alpha', departments: {}, blocked: [], revision: 'profile-r1' };
  const renderGone = (operation: 'Activate' | 'Delete', attempted: any, inspected: any) => {
    seedEditorRecord(sandbox, App, { profile, selection: attempted });
    let state = sandbox.OrcaProfileEditorState.transition(App.editor, { type: operation === 'Activate' ? 'activate' : 'delete' }).state;
    if (operation === 'Delete') {
      state = sandbox.OrcaProfileEditorState.transition(state, { type: 'deleteConfirm', dialogId: state.dialog.id }).state;
    }
    const pending = state.pendingWrite;
    state = sandbox.OrcaProfileEditorState.transition(state, {
      type: operation === 'Activate' ? 'activateConflict' : 'deleteConflict',
      requestId: pending.requestId, targetKey: pending.recordKey,
    }).state;
    const read = state.pendingReads[state.currentKey];
    state = sandbox.OrcaProfileEditorState.transition(state, {
      type: 'compareSuccess', requestId: read.requestId, targetKey: state.currentKey,
      profiles: [], selection: inspected,
    }).state;
    App.editor = state;
    return App.renderProfileView();
  };
  const alpha = { known: true, activeId: 'gone-target', activeLabel: 'Alpha', revision: 'sel-1' };
  const beta = { known: true, activeId: 'beta', activeLabel: 'Beta', revision: 'sel-2' };
  for (const operation of ['Activate', 'Delete'] as const) {
    const changed = renderGone(operation, alpha, beta);
    assert.match(changed, /<dt>Selection when you acted<\/dt><dd>“Alpha”<\/dd>/,
      `${operation} Gone compares different selection ids`);
    assert.doesNotMatch(changed, /selection is unchanged|selection has a new version/,
      `${operation} Gone does not claim equality for a different selection`);

    const versionOnly = renderGone(operation, alpha, { ...alpha, revision: 'sel-2' });
    assert.match(versionOnly, /The active selection has a new version, but the active profile is still “Alpha”\./,
      `${operation} Gone reports a selection-only version change`);
    assert.doesNotMatch(versionOnly, /selection is unchanged\./, `${operation} Gone does not call a new proof unchanged`);

    const noneVersion = renderGone(operation,
      { known: true, activeId: null, activeLabel: null, revision: 'none-1' },
      { known: true, activeId: null, activeLabel: null, revision: 'none-2' });
    assert.match(noneVersion, /The active selection has a new version, but there is still no active profile\./,
      `${operation} Gone distinguishes version-only known-none selection`);

    const unknown = renderGone(operation, alpha, { known: false, activeId: null, activeLabel: null, revision: null });
    assert.match(unknown, /Active profile unknown/iu, `${operation} Gone labels unknown selection`);
    assert.doesNotMatch(unknown, /The active profile selection changed|selection is unchanged|VERSION_CHANGED/,
      `${operation} Gone makes no comparison claim when inspected selection is unknown`);
  }
});

// ---------------------------------------------------------------------------
// Item 283 G2 fix4: equality and displayed differences share field-based values.
test('G2 fix4 Low 3: department rule ids are not reported as value differences', () => {
  const { App, sandbox } = createLegacySandbox({ lang: 'en' });
  App.authenticated = true;
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.warnings = [];
  App.options = { optionsByProvider: {}, departments: {} };
  App.deptRecords = [{ key: 'dept_review_01', label: 'Review', bot: '', source: 'sunday', hidden: false, available: true }];
  const profile: any = {
    schemaVersion: 2, id: 'p1', name: 'Alpha', revision: 'r1', blocked: [],
    departments: { dept_review_01: {
      workers: [], reviewersEnabled: false, reviewers: [],
      escalation: { enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
      coordinatorFallback: false, swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
      autoPick: { enabled: false }, blocked: [{ id: 'old-id', provider: 'claude', model: 'opus', effort: 'high', reason: 'same' }],
    } },
  };
  const latest = JSON.parse(JSON.stringify(profile));
  latest.revision = 'r2';
  latest.departments.dept_review_01.blocked[0].id = 'new-id';
  seedEditorConflict(sandbox, App, {
    profile, selection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's1' }, operation: 'Save', latest,
    readSelection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's2' },
  });
  const html = App.renderProfileView();
  assert.equal(html.includes('This department differs:'), false, 'changing only the generated rule id creates no content difference');
  assert.ok(html.includes('The latest profile values match your draft.'), 'the equal editable values still match the draft');
});
test('G2 fix4 section 4: profile values compare structurally and rule ids are ignored', () => {
  const { App, sandbox } = createLegacySandbox({ lang: 'en' });
  App.authenticated = true;
  App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
  App.warnings = [];
  App.options = { optionsByProvider: {}, departments: {} };
  App.deptRecords = [{ key: 'dept_review_01', label: 'Review', bot: '', source: 'sunday', hidden: false, available: true }];
  const base: any = {
    schemaVersion: 2, id: 'p1', name: 'Alpha', revision: 'r1',
    departments: { dept_review_01: {
      workers: [{ provider: 'claude', agent: 'agent/model', model: 'opus', effort: 'high' }], reviewersEnabled: false, reviewers: [],
      escalation: { enabled: true, failThreshold: 2, strategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
      coordinatorFallback: false, swarm: { enabled: false, maxWorkers: 3, quotaGuardMinRemainingPercent: 30 }, autoPick: { enabled: false },
      blocked: [{ id: 'dept-rule', provider: 'claude', model: 'opus', effort: 'high', reason: 'department reason' }],
    } }, blocked: [
      { id: 'rule-a', provider: 'claude', model: 'opus', effort: 'high', reason: 'first' },
      { id: 'rule-b', provider: 'claude', model: 'sonnet', effort: 'low', reason: 'second' },
    ],
  };
  const render = (latest: any) => {
    seedEditorConflict(sandbox, App, {
      profile: JSON.parse(JSON.stringify(base)), selection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's1' },
      operation: 'Save', latest, readSelection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's2' },
    });
    const html = App.renderProfileView();
    return html.slice(html.indexOf('<div class="profile-conflict-details">'));
  };
  const changed = (latest: any, label: string, evidence: string) => {
    const text = render(latest);
    assert.ok(text.includes(evidence), `${label} renders its difference`);
    assert.equal(text.includes('The latest profile values match your draft.'), false, `${label} does not claim draft equality`);
    assert.equal(text.includes('The saved profile has a new version, but its saved values are unchanged.'), false, `${label} does not claim saved equality`);
  };
  const variants: Array<[string, (p: any) => void, string]> = [
    ['name', p => { p.name = 'Beta'; }, 'The name is different.'],
    ['rule provider', p => { p.blocked[0].provider = 'openai'; }, 'The blocklist differs.'],
    ['rule model', p => { p.blocked[0].model = 'sonnet'; }, 'The blocklist differs.'],
    ['rule effort', p => { p.blocked[0].effort = 'low'; }, 'The blocklist differs.'],
    ['rule reason', p => { p.blocked[0].reason = 'second'; }, 'The blocklist differs.'],
    ['rule order', p => { p.blocked.reverse(); }, 'The blocklist differs.'],
    ['choice components whose joined text collides', p => { p.departments.dept_review_01.workers = [{ provider: 'claude', agent: 'agent', model: 'model/opus', effort: 'high' }]; }, 'This department differs:'],
    ['workers', p => { p.departments.dept_review_01.workers[0].model = 'sonnet'; }, 'This department differs:'],
    ['reviewers enabled', p => { p.departments.dept_review_01.reviewersEnabled = true; }, 'This department differs:'],
    ['reviewers', p => { p.departments.dept_review_01.reviewers = [{ provider: 'claude', agent: 'claude', model: 'haiku', effort: 'low' }]; }, 'This department differs:'],
    ['escalation enabled', p => { p.departments.dept_review_01.escalation.enabled = false; }, 'This department differs:'],
    ['escalation threshold', p => { p.departments.dept_review_01.escalation.failThreshold = 3; }, 'This department differs:'],
    ['escalation strategy', p => { p.departments.dept_review_01.escalation.strategy = 'fallback_list'; }, 'This department differs:'],
    ['effective escalation strategy', p => { p.departments.dept_review_01.escalation.effectiveStrategy = 'fallback_list'; }, 'This department differs:'],
    ['maximum effort', p => { p.departments.dept_review_01.escalation.maxEffort = 'medium'; }, 'This department differs:'],
    ['return to design', p => { p.departments.dept_review_01.escalation.returnToDesignOnFailure = false; }, 'This department differs:'],
    ['escalation workers', p => { p.departments.dept_review_01.escalation.escalationWorkers = [{ provider: 'claude', agent: 'claude', model: 'sonnet', effort: 'medium' }]; }, 'This department differs:'],
    ['coordinator fallback', p => { p.departments.dept_review_01.coordinatorFallback = true; }, 'This department differs:'],
    ['swarm enabled', p => { p.departments.dept_review_01.swarm.enabled = true; }, 'This department differs:'],
    ['maximum parallel workers', p => { p.departments.dept_review_01.swarm.maxWorkers = 4; }, 'This department differs:'],
    ['swarm quota guard', p => { p.departments.dept_review_01.swarm.quotaGuardMinRemainingPercent = 40; }, 'This department differs:'],
    ['auto-pick', p => { p.departments.dept_review_01.autoPick.enabled = true; }, 'This department differs:'],
    ['department blocked rules', p => { p.departments.dept_review_01.blocked[0].reason = 'changed'; }, 'This department differs:'],
  ];
  for (const [label, mutate, evidence] of variants) {
    const latest = JSON.parse(JSON.stringify(base));
    latest.revision = `r-${label}`;
    mutate(latest);
    changed(latest, label, evidence);
  }
  const old = JSON.parse(JSON.stringify(base));
  old.blocked = [{ id: 'old', provider: 'claude', model: 'opus', effort: 'high', reason: 'first\nclaude/opus/high — second' }];
  const latest = JSON.parse(JSON.stringify(old));
  latest.revision = 'r-collision';
  latest.blocked = [
    { id: 'one', provider: 'claude', model: 'opus', effort: 'high', reason: 'first' },
    { id: 'two', provider: 'claude', model: 'opus', effort: 'high', reason: 'second' },
  ];
  seedEditorConflict(sandbox, App, {
    profile: old, selection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's1' }, operation: 'Save', latest,
    readSelection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's2' },
  });
  const collisionText = App.renderProfileView();
  assert.ok(collisionText.includes('The blocklist differs.'), 'newline and separator collision renders the rule difference');
  assert.equal(collisionText.includes('The latest profile values match your draft.'), false, 'collision never claims draft equality');
  assert.equal(collisionText.includes('The saved profile has a new version, but its saved values are unchanged.'), false, 'collision never claims saved equality');

  const idsOnly = JSON.parse(JSON.stringify(base));
  idsOnly.revision = 'r-ids-only';
  idsOnly.blocked[0].id = 'changed-id';
  idsOnly.departments.dept_review_01.blocked[0].id = 'changed-department-id';
  const idText = render(idsOnly);
  assert.equal(idText.includes('This department differs:'), false, 'department rule IDs do not count as content');
  assert.ok(idText.includes('The latest profile values match your draft.'), 'IDs alone leave draft values equal');
  assert.ok(idText.includes('The saved profile has a new version, but its saved values are unchanged.'), 'IDs alone leave saved values equal');
});
// G2-SEP fix 1: the comparison had no single joined line and no placeholder that
// could make two different values print the same text. Every choice is a list
// item with labelled fields, and each value is escaped with its whitespace made
// visible, so the reviewer's slash/space/newline collisions and the literal
// "none"/"ไม่มี" stay distinguishable in both languages.
test('G2-SEP fix1: labelled choice and name values stay distinct in EN and TH', () => {
  const baseDepartment = (workers: any[]) => ({
    workers, reviewersEnabled: false, reviewers: [],
    escalation: { enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
    coordinatorFallback: false,
    swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
    autoPick: { enabled: false }, blocked: [],
  });
  const render = (options: {
    lang: 'en' | 'th'; draftWorkers: any[]; latestWorkers: any[];
    departmentLabel?: string; latestName?: string;
  }) => {
    const { App, sandbox } = createLegacySandbox({ lang: options.lang });
    App.authenticated = true;
    App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
    App.warnings = [];
    App.options = { optionsByProvider: {}, departments: {} };
    App.deptRecords = [{
      key: 'dept_review_01', label: options.departmentLabel || 'Review', bot: '',
      source: 'sunday', hidden: false, available: true,
    }];
    const profile: any = {
      schemaVersion: 2, id: 'p1', name: 'Alpha', revision: 'r1', blocked: [],
      departments: { dept_review_01: baseDepartment(options.draftWorkers) },
    };
    const latest: any = JSON.parse(JSON.stringify(profile));
    latest.name = options.latestName || 'Alpha';
    latest.revision = 'r2';
    latest.departments.dept_review_01 = baseDepartment(options.latestWorkers);
    seedEditorConflict(sandbox, App, {
      profile, selection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's1' },
      operation: 'Save', latest, readSelection: { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's2' },
    });
    const html = App.renderProfileView();
    const start = html.indexOf('<div class="profile-conflict-details">');
    assert.ok(start >= 0, 'the conflict comparison is rendered');
    return html.slice(start);
  };
  const collisionDraft = [{ provider: 'claude', agent: 'agent/model', model: 'opus', effort: 'high' }];
  const collisionLatest = [{ provider: 'claude', agent: 'agent', model: 'model/opus', effort: 'high' }];
  for (const lang of ['en', 'th'] as const) {
    const collision = render({ lang, draftWorkers: collisionDraft, latestWorkers: collisionLatest });
    assert.equal(collision.includes('claude/agent/model/opus/high'), false,
      `${lang}: the old slash-joined choice line is gone`);
    assert.equal(collision.includes('profile-conflict-choice-label'), false,
      `${lang}: no compact choice label element remains`);
    assert.ok(collision.includes('<dd>agent/model</dd>') && collision.includes('<dd>opus</dd>'),
      `${lang}: the draft choice keeps agent "agent/model" and model "opus" as their own values`);
    assert.ok(collision.includes('<dd>agent</dd>') && collision.includes('<dd>model/opus</dd>'),
      `${lang}: the latest choice keeps agent "agent" and model "model/opus" separately`);

    const noneLiteral = lang === 'en' ? 'none' : 'ไม่มี';
    const efforts = render({
      lang,
      draftWorkers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: '' }],
      latestWorkers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: noneLiteral }],
    });
    assert.ok(efforts.includes('<dd></dd>'),
      `${lang}: an empty effort renders as an empty labelled value, not a placeholder`);
    assert.ok(efforts.includes('<dd>' + noneLiteral + '</dd>'),
      `${lang}: the literal effort ${noneLiteral} stays that literal value`);

    const newlineValues = render({
      lang, draftWorkers: collisionDraft, latestWorkers: collisionLatest,
      departmentLabel: 'Research / A; B, C —\nQA', latestName: 'Alpha\nBeta',
    });
    const spaceValues = render({
      lang, draftWorkers: collisionDraft, latestWorkers: collisionLatest,
      departmentLabel: 'Research / A; B, C — QA', latestName: 'Alpha Beta',
    });
    assert.ok(newlineValues.includes('<dd>Research / A; B, C —\\nQA</dd>'),
      `${lang}: a newline in the department name is visible`);
    assert.ok(newlineValues.includes('<strong>Alpha\\nBeta</strong>'),
      `${lang}: a newline in the profile name is visible`);
    assert.equal(newlineValues.includes('<dd>Research / A; B, C — QA</dd>'), false,
      `${lang}: a newline never renders like a space in the department name`);
    assert.equal(newlineValues.includes('<strong>Alpha Beta</strong>'), false,
      `${lang}: a newline never renders like a space in the profile name`);
    assert.ok(spaceValues.includes('<dd>Research / A; B, C — QA</dd>') && spaceValues.includes('<strong>Alpha Beta</strong>'),
      `${lang}: the space variant keeps its own space form`);

    const literalMarkup = "<b>&\"'";
    const markup = render({
      lang,
      draftWorkers: [{ provider: literalMarkup, agent: 'a', model: 'm', effort: 'e' }],
      latestWorkers: [{ provider: 'x', agent: 'a', model: 'm', effort: 'e' }],
    });
    assert.ok(markup.includes('&lt;b&gt;&amp;&quot;&#39;'),
      `${lang}: literal markup in a value is escaped`);
    assert.equal(markup.includes('<b>'), false,
      `${lang}: literal markup never becomes an element`);
  }
});
// G2-SEP fix 2 (review finding 1 and 2): the visible encoding is reversible.
// CR, CRLF and LF have three different escape forms, every invisible character
// has its own form, and a literal backslash sequence keeps its doubled
// backslashes, so no two different inputs can print the same text. A missing
// selection is its own sentence, never the word a profile could be named.
// Exact rendered values are asserted in EN and TH.
test('G2-SEP fix2: the value encoding is reversible and a missing selection is not a name', () => {
  const baseDepartment = (workers: any[]) => ({
    workers, reviewersEnabled: false, reviewers: [],
    escalation: { enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
    coordinatorFallback: false,
    swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
    autoPick: { enabled: false }, blocked: [],
  });
  const render = (options: {
    lang: 'en' | 'th'; draftWorkers: any[]; latestWorkers: any[];
    selection?: any; readSelection?: any;
  }) => {
    const { App, sandbox } = createLegacySandbox({ lang: options.lang });
    App.authenticated = true;
    App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
    App.warnings = [];
    App.options = { optionsByProvider: {}, departments: {} };
    App.deptRecords = [{
      key: 'dept_review_01', label: 'Review', bot: '',
      source: 'sunday', hidden: false, available: true,
    }];
    const profile: any = {
      schemaVersion: 2, id: 'p1', name: 'Alpha', revision: 'r1', blocked: [],
      departments: { dept_review_01: baseDepartment(options.draftWorkers) },
    };
    const latest: any = JSON.parse(JSON.stringify(profile));
    latest.revision = 'r2';
    latest.departments.dept_review_01 = baseDepartment(options.latestWorkers);
    const alpha = { known: true, activeId: 'p1', activeLabel: 'Alpha', revision: 's1' };
    seedEditorConflict(sandbox, App, {
      profile, selection: options.selection || alpha, operation: 'Activate', latest,
      readSelection: options.readSelection || alpha,
    });
    const html = App.renderProfileView();
    const start = html.indexOf('<div class="profile-conflict-details">');
    assert.ok(start >= 0, 'the conflict comparison is rendered');
    return html.slice(start);
  };
  // Each pair is [input, exact rendered value]. The whole set must be pairwise
  // distinct, so a collision anywhere in the encoding fails, not only for LF.
  const pairs: Array<[string, string]> = [
    ['', ''],
    ['none', 'none'],
    ['ไม่มี', 'ไม่มี'],
    ['ab', 'ab'],
    ['a b', 'a b'],
    ['a  b', 'a\\s\\sb'],
    [' a', '\\sa'],
    ['  ', '\\s\\s'],
    ['a\nb', 'a\\nb'],
    ['a\rb', 'a\\rb'],
    ['a\r\nb', 'a\\r\\nb'],
    ['\r', '\\r'],
    ['\n', '\\n'],
    ['\r\n', '\\r\\n'],
    ['a\tb', 'a\\tb'],
    ['a\\nb', 'a\\\\nb'],
    ['a\\rb', 'a\\\\rb'],
    ['a\\sb', 'a\\\\sb'],
    ['a\\\\b', 'a\\\\\\\\b'],
    ['a\u0000b', 'a\\u0000b'],
    ['a\u001bb', 'a\\u001bb'],
    ['a\u007fb', 'a\\u007fb'],
    ['a\u0085b', 'a\\u0085b'],
    ['a\u00adb', 'a\\u00adb'],
    ['a\u00a0b', 'a\\u00a0b'],
    ['a\u034fb', 'a\\u034fb'],
    ['a\u200eb', 'a\\u200eb'],
    ['a\u{e0100}b', 'a\\u{e0100}b'],
    ['a\ue000b', 'a\\ue000b'],
    ['a\u0378b', 'a\\u0378b'],
    ['กิ้', 'กิ้'],
    ['😀', '😀'],
    ['a\u200bb', 'a\\u200bb'],
    ['a\ufeffb', 'a\\ufeffb'],
    ['a\u2028b', 'a\\u2028b'],
    ['a\ud800b', 'a\\ud800b'],
  ];
  assert.equal(new Set(pairs.map((pair) => pair[1])).size, pairs.length,
    'every exact rendered value in the sample set is different');
  assert.equal(new Set(pairs.map((pair) => pair[0])).size, pairs.length,
    'the sample inputs themselves are different');
  for (const lang of ['en', 'th'] as const) {
    const rendered: string[] = [];
    for (const [input, expected] of pairs) {
      const html = render({
        lang,
        draftWorkers: [{ provider: 'p', agent: 'a', model: input, effort: 'e' }],
        latestWorkers: [{ provider: 'p', agent: 'a', model: 'latest-model', effort: 'e' }],
      });
      assert.ok(html.includes('<dd>' + expected + '</dd>'),
        `${lang}: ${JSON.stringify(input)} renders exactly ${JSON.stringify(expected)}`);
      const actedModelIndex = html.indexOf('<dt>' + (lang === 'en' ? 'Model' : 'โมเดล') + '</dt><dd>' + expected + '</dd>');
      const latestHtml = render({
        lang,
        draftWorkers: [{ provider: 'p', agent: 'a', model: 'latest-model', effort: 'e' }],
        latestWorkers: [{ provider: 'p', agent: 'a', model: input, effort: 'e' }],
      });
      const latestHeadingIndex = latestHtml.indexOf(lang === 'en'
        ? '<p class="profile-conflict-subhead">Latest</p>'
        : '<p class="profile-conflict-subhead">ค่าล่าสุด</p>');
      const latestModelIndex = latestHtml.indexOf('<dt>' + (lang === 'en' ? 'Model' : 'โมเดล') + '</dt><dd>' + expected + '</dd>');
      assert.ok(actedModelIndex >= 0, `${lang}: acted-side model is checked by its label`);
      if (input !== '') assert.ok(latestHeadingIndex >= 0 && latestModelIndex > latestHeadingIndex,
        `${lang}: latest-side model is checked after the latest label for ${JSON.stringify(input)}`);
      rendered.push(expected);
    }
    assert.equal(new Set(rendered).size, rendered.length,
      `${lang}: no two different inputs render the same text`);
    assert.notEqual(rendered[pairs.findIndex((pair) => pair[0] === 'a\rb')],
      rendered[pairs.findIndex((pair) => pair[0] === 'a\r\nb')],
      `${lang}: CR and CRLF render differently`);
    assert.notEqual(rendered[pairs.findIndex((pair) => pair[0] === 'a\r\nb')],
      rendered[pairs.findIndex((pair) => pair[0] === 'a\nb')],
      `${lang}: CRLF and LF render differently`);

    // Missing and named selections stay distinguishable in the labelled fields.
    const missingBefore = render({
      lang,
      draftWorkers: [], latestWorkers: [],
      selection: { known: true, activeId: null, activeLabel: null, revision: 's1' },
      readSelection: { known: true, activeId: 'p2', activeLabel: 'Beta', revision: 's2' },
    });
    const namedNoneBefore = render({
      lang,
      draftWorkers: [], latestWorkers: [],
      selection: { known: true, activeId: 'p2', activeLabel: lang === 'en' ? 'none' : 'ไม่มี', revision: 's1' },
      readSelection: { known: true, activeId: 'p3', activeLabel: 'Beta', revision: 's2' },
    });
    assert.ok(missingBefore.includes(lang === 'en' ? '<dt>Selection when you acted</dt><dd>No profile selected</dd>' : '<dt>การเลือกเมื่อตอนทำรายการ</dt><dd>ยังไม่ได้เลือกโปรไฟล์</dd>'),
      `${lang}: a missing selection has its own labelled value`);
    assert.ok(namedNoneBefore.includes(lang === 'en' ? '<dt>Selection when you acted</dt><dd>“none”</dd>' : '<dt>การเลือกเมื่อตอนทำรายการ</dt><dd>“ไม่มี”</dd>'),
      `${lang}: a profile literally named none remains a labelled value`);
    assert.notEqual(missingBefore, namedNoneBefore,
      `${lang}: a missing selection and a profile with that word never render the same comparison`);
    assert.equal(missingBefore.includes('“none”') || missingBefore.includes('“ไม่มี”'), false,
      `${lang}: a missing selection never prints a profile-name-shaped word`);
    const missingNameCollision = render({
      lang, draftWorkers: [], latestWorkers: [],
      selection: { known: true, activeId: null, activeLabel: null, revision: 's1' },
      readSelection: { known: true, activeId: 'p4', activeLabel: lang === 'en' ? 'No profile selected' : 'ยังไม่ได้เลือกโปรไฟล์', revision: 's2' },
    });
    assert.notEqual(missingBefore, missingNameCollision,
      `${lang}: a real profile named like the missing-selection label stays distinct`);

    const boundary = lang === 'en' ? '”; the latest selection is “' : '” การเลือกค่าล่าสุดคือ “';
    const boundaryLeft = render({
      lang, draftWorkers: [], latestWorkers: [],
      selection: { known: true, activeId: 'left', activeLabel: 'A' + boundary + 'B', revision: 's1' },
      readSelection: { known: true, activeId: 'right', activeLabel: 'C', revision: 's2' },
    });
    const boundaryRight = render({
      lang, draftWorkers: [], latestWorkers: [],
      selection: { known: true, activeId: 'left', activeLabel: 'A', revision: 's1' },
      readSelection: { known: true, activeId: 'right', activeLabel: 'B' + boundary + 'C', revision: 's2' },
    });
    assert.notEqual(boundaryLeft, boundaryRight,
      `${lang}: the two names in a selection change cannot collide at their boundary`);
    assert.ok(boundaryLeft.includes('<dd>“' + 'A' + boundary + 'B' + '”</dd>'),
      `${lang}: the acted name is a separately labelled field`);
    assert.ok(boundaryRight.includes('<dd>“' + 'B' + boundary + 'C' + '”</dd>'),
      `${lang}: the latest name is a separately labelled field`);
  }
});
// Item 283 G2 round 3 (finding 5): Save and Activate are two explicit steps.
// A Save reports its own result and never refreshes the selection version; a
// dirty Activate sends nothing and says to save first; the Activate conflict
// text reports the selection without implying an earlier Save was undone.
// ---------------------------------------------------------------------------
test('G2 round 3: Save and Activate stay separate, the Save result is its own text, and the conflict text never undoes a Save', async () => {
  const thai = /[\u0E00-\u0E7F]/;
  const requests: Array<{ url: string; init: any }> = [];
  const sandboxFetch = async (url: string, init: any) => {
    requests.push({ url, init });
    if (url.indexOf('/api/warnings') === 0) {
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ warnings: [] }) };
    }
    if (url === '/api/profiles') {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ profile: { ...body, savedAt: '2026-12-12T00:00:00.000Z' }, revision: 'rev-saved' }),
      };
    }
    if (url === '/api/active') {
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, activeRevision: 'rev-selection-committed' }) };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const { App, sandbox } = createLegacySandbox({ lang: 'en', fetchImpl: sandboxFetch });
  const API = sandbox.OrcaProfileEditorState;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const savedProfile = () => ({
    schemaVersion: 2,
    id: 'p1',
    name: 'Profile one',
    savedAt: '2026-12-11T00:00:00.000Z',
    revision: 'rev-seen',
    departments: {},
    blocked: [],
  });
  App.authenticated = true;
  App.options = { optionsByProvider: {}, departments: {} };
  App.state = {
    settings: {}, quota: null, options: App.options, devices: [],
    activeId: 'p1', activeRevision: 'rev-selection-seen',
    profiles: [savedProfile()],
  };
  seedEditorRecord(sandbox, App, {
    profile: savedProfile(),
    selection: { known: true, activeId: 'p1', activeLabel: 'Profile one', revision: 'rev-selection-seen' },
  });

  // A dirty Activate sends nothing and says to save first.
  App.profile = { ...App.profile, name: 'Draft A' };
  App.touch();
  await App.activateProfile();
  await tick();
  assert.equal(requests.length, 0, 'a dirty Activate sends no request at all');
  let view = API.view(App.editor);
  assert.equal(App.editorMessage.id, 'SAVE_FIRST');
  assert.equal(thai.test(App.editorMessage.text), false, 'the EN save-first answer is Thai-free');
  assert.match(App.editorMessage.text, /^Save your changes first/);
  const saveFirstHtml = App.renderProfileView();
  assert.ok(saveFirstHtml.includes('id="profileActionNotice"'), 'the answer is rendered in the profile view');
  assert.ok(saveFirstHtml.includes('Save your changes first'), 'the EN mode renders the English answer');
  App.setLegacyLanguage('th');
  assert.match(App.renderProfileView(), /\u0e1a\u0e31\u0e19\u0e17\u0e36\u0e01/);
  App.setLegacyLanguage('en');

  // Save shows its own result and keeps the selection version the user saw.
  await App.saveProfile();
  await tick();
  view = API.view(App.editor);
  assert.equal(view.selection.revision, 'rev-selection-seen', 'a Save never refreshes the selection version');
  assert.equal(App.editorMessage.id, 'SAVED');
  assert.match(App.editorMessage.text, /^Profile saved\. If this profile is the active one, the change is already in use\.$/);
  assert.equal(thai.test(App.editorMessage.text), false, 'the EN save result is Thai-free');
  assert.ok(App.renderProfileView().includes('If this profile is the active one, the change is already in use'), 'the Save result is rendered');

  // The following Activate sends the profile version the Save committed and the
  // selection version from the last state read.
  await App.activateProfile();
  await tick();
  const activateRequest = requests.filter((entry) => entry.url === '/api/active')[0];
  assert.ok(activateRequest, 'a clean Activate is sent');
  const activateBody = JSON.parse(activateRequest.init.body);
  assert.equal(activateBody.id, 'p1');
  assert.equal(activateBody.expectedRevision, 'rev-saved', 'Activate proves the version the user last saw');
  assert.equal(activateBody.expectedActiveRevision, 'rev-selection-seen',
    'Activate proves the selection version from before the Save');
  assert.equal(API.view(App.editor).selection.revision, 'rev-selection-committed', 'the committed token comes from the Activate reply');

  // The Activate conflict text reports the selection and never undoes a Save.
  const latest = { ...savedProfile(), name: 'Profile one', revision: 'rev-latest' };
  seedEditorConflict(sandbox, App, {
    profile: { ...savedProfile(), revision: 'rev-saved' },
    selection: { known: true, activeId: 'p1', activeLabel: 'Profile one', revision: 'rev-selection-seen' },
    operation: 'Activate',
    latest,
    readSelection: { known: true, activeId: 'p2', activeLabel: 'Profile two', revision: 'rev-selection-winner' },
  });
  const conflictEn = App.renderProfileView();
  assert.match(conflictEn, /This Activate request did not change the active selection\./);
  assert.match(conflictEn, /It did not change your saved profile\./);
  assert.ok(conflictEn.includes('Profile two'), 'the newer selection is named');
  assert.doesNotMatch(conflictEn, /save (?:was not applied|did not happen|is undone)/i,
    'the notice never implies an earlier Save was undone');
  assert.equal(thai.test(conflictEn), false, 'the EN Activate conflict is Thai-free');

  App.setLegacyLanguage('th');
  const conflictTh = App.renderProfileView();
  assert.ok(thai.test(conflictTh), 'the TH Activate conflict is Thai');
  assert.ok(conflictTh.includes('Profile two'), 'the TH comparison keeps the newer selection name');
  assert.equal(/This Activate request did not change/.test(conflictTh), false, 'the TH conflict keeps no English body text');
});

// ---------------------------------------------------------------------------
// P3 fix round 7 (F1/NEW-C): legacy Settings renders when Tailscale and
// Cloudflare are not ready, in EN and TH, with zero runtime TypeError.
// ---------------------------------------------------------------------------
test('P3-7 F1/NEW-C: legacy Settings renders with Tailscale and Cloudflare not ready in EN and TH', () => {
  const consoleErrors: string[] = [];
  const runtimeErrors: string[] = [];
  const eventListeners: Record<string, Array<(event: any) => void>> = { error: [], unhandledrejection: [] };
  // The legacy panel is a real browser component; a logged TypeError or a
  // runtime `window.onerror`/`unhandledrejection` is a failure even when render
  // returns a string, so capture all three channels instead of only throws.
  const sandboxConsole = {
    ...console,
    error: (...args: unknown[]) => {
      consoleErrors.push(args.map((value) => String(value)).join(' '));
    },
  };
  const recordRuntimeError = (source: string, value: unknown): void => {
    const text = value instanceof Error ? `${value.name}: ${value.message}` : String(value);
    runtimeErrors.push(`${source}: ${text}`);
  };
  // The panel modules can also be evaluated in the host realm, where a
  // console.error never reaches the VM console. Intercept Node's global
  // console.error too, and always restore it, even when an assertion fails.
  const hostConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map((value) => String(value)).join(' '));
  };
  try {
    const storage = {
      store: {} as Record<string, string>,
      getItem(key: string) { return this.store[key] ?? null; },
      setItem(key: string, value: string) { this.store[key] = String(value); },
      removeItem(key: string) { delete this.store[key]; }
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
      console: sandboxConsole,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      fetch: async () => ({ ok: true, text: async () => '{}' }),
      localStorage: storage,
      navigator: { userAgent: 'test' },
      location: { reload() {} },
      document: documentStub,
      addEventListener(type: string, handler: (event: any) => void) {
        (eventListeners[type] ||= []).push(handler);
      },
      removeEventListener(type: string, handler: (event: any) => void) {
        const list = eventListeners[type] || [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      },
      // Deliver an event the way the page does: registered listeners first,
      // then the inline `window.on<type>` handler.
      dispatchEvent(event: any) {
        const type = event && event.type;
        if (!type) return true;
        for (const handler of [...(eventListeners[type] || [])]) {
          try {
            handler(event);
          } catch (error) {
            recordRuntimeError(`${type} listener`, error);
          }
        }
        const inline = sandbox[`on${type}`];
        if (typeof inline === 'function') {
          try {
            if (type === 'error') inline(event.message, event.filename, event.lineno, event.colno, event.error);
            else inline(event);
          } catch (error) {
            recordRuntimeError(`window.on${type}`, error);
          }
        }
        return true;
      },
      onerror(message: unknown, _source?: unknown, _lineno?: unknown, _colno?: unknown, error?: unknown) {
        recordRuntimeError('window.onerror', error === undefined ? message : error);
      },
      onunhandledrejection(event: any) {
        const reason = event && typeof event === 'object' && 'reason' in event ? event.reason : event;
        recordRuntimeError('unhandledrejection', reason);
      },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    // Evaluate the real component modules inside the intercepted sandbox, in
    // index.html order, so their `console`/`window` is the sandbox's own.
    for (const name of ['qr-svg.js', 'choice-list.js', 'department-card.js', 'blocked-panel.js', 'departments-panel.js', 'settings-panel.js', 'quota-strip.js', 'render-gate.js', 'profile-editor-state.js']) {
      vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', name), 'utf8'), sandbox, { filename: name });
    }
    vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
    const App = sandbox.OrcaApp;
    assert.ok(App);
    assert.equal(typeof sandbox.OrcaSettingsPanel.render, 'function', 'the real settings panel must be loaded inside the sandbox');
    App.authenticated = true;
    App.isLoopbackDirect = true;
    App.auth = { hasPassword: true, isLoopbackDirect: true };
    App.ui = { collapsedDepts: {}, advancedDepts: {}, selectedMode: null };
    App.health = {};
    App.warnings = [];
    App.unsavedIds = new Set();
    App.options = { optionsByProvider: { claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] } }, departments: {} };
    const department = {
      workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
      reviewersEnabled: false, reviewers: [],
      escalation: { enabled: true, failThreshold: 2, strategy: 'increase_effort', effectiveStrategy: 'increase_effort', maxEffort: 'high', returnToDesignOnFailure: true, escalationWorkers: [] },
      coordinatorFallback: false,
      swarm: { enabled: false, maxWorkers: 3, reviewerRatio: '1:1', quotaGuardMinRemainingPercent: 30 },
      autoPick: { enabled: false },
      blocked: []
    };
    App.profile = { id: 'p1', name: 'Work profile', departments: { dept_aaaaaaaa: JSON.parse(JSON.stringify(department)) }, blocked: [] };
    App.state = {
      settings: { coordinatorProvider: 'claude', globalBlocked: [], optionsPath: 'x', sundayThresholdsPath: 'y', sundayLatestReadingPath: 'z', server: { port: 3000 }, auth: { requirePasswordOnPc: true }, remoteAccess: { mode: 'off' } },
      profiles: [App.profile], activeId: 'p1', optionsError: '', options: App.options,
      quotaPolicy: { revision: 1, corrupt: false, policy: { schemaVersion: 1, defaults: { reserve: { fiveHour: 65, weekly: 75 }, stop: { fiveHour: 90, weekly: 95, monthly: 98 } }, overrides: {}, reserveFor: { mode: 'main', bots: [] }, unknown: { allowActive: true, allowMismatch: true, allowCoordinatorForWorkers: false }, maxCacheAgeMinutes: 15, zeroPercentWithoutResetIsUnknown: true, highFiveHour: 50 } },
      quota: { source: 'orca-cli', fetchedAt: new Date().toISOString(), stale: false, thresholdsLoaded: true, units: [] },
      coordinatorProviders: [], devices: [], dataDir: 'data'
    };
    App.config = { version: 1, hidden: [], overrides: {}, custom: [] };
    App.deptRecords = [];
    App.quota = () => App.state.quota;
    App.devices = () => [];
    App.canManage = () => true;
    App.isDesktop = () => false;
    App.warningsForDept = () => [];
    const notReady = (mode: string, label: string) => ({
      mode,
      available: false,
      active: false,
      url: null,
      reason: `${label} is not ready`,
      reasonEn: `${label} is not ready — install and sign in`,
      reasonTh: `${label} ยังไม่พร้อม`,
      setupSteps: ['step 1', 'step 2'],
      setupStepsEn: ['Install and sign in', 'Come back and check status'],
      setupStepsTh: ['ติดตั้งและล็อกอิน', 'กลับมาตรวจสถานะ']
    });
    App.remoteStatus = () => ({
      mode: 'off', preferredMode: 'tailscale-funnel', bindHost: '127.0.0.1', port: 3000, activeUrl: null, unverifiedDoors: [],
      tailscale: { installed: false, installation: 'not-installed', version: null, loggedIn: false, funnelEnabled: false, serveEnabled: false, dnsName: null },
      cloudflare: { installed: false, configured: false, hostname: '', tunnelName: '', accessConfigured: false, running: false },
      options: [notReady('tailscale-funnel', 'Tailscale'), notReady('tailscale-serve', 'Tailscale'), notReady('cloudflare-tunnel', 'cloudflared'), { mode: 'off', available: true, active: true, url: null }]
    });
    App.legacyLanguage = () => App.lang;

    const assertNoRuntimeFailure = (lang: string): void => {
      // A stray `window.addEventListener('error'|'unhandledrejection', ...)` is a
      // hook the real page would use; a captured throw in one is a failure too.
      for (const [type, handlers] of Object.entries(eventListeners)) {
        for (const handler of handlers) {
          try {
            handler({ type, message: undefined, reason: undefined, error: undefined });
          } catch (error) {
            recordRuntimeError(`${type} listener`, error);
          }
        }
      }
      for (const message of [...consoleErrors, ...runtimeErrors]) {
        assert.doesNotMatch(message, /TypeError/, `legacy Settings ${lang} must not log or raise a TypeError: ${message}`);
      }
      assert.deepEqual(consoleErrors, [], `legacy Settings ${lang} must not call console.error`);
      assert.deepEqual(runtimeErrors, [], `legacy Settings ${lang} must not raise window.onerror/unhandledrejection`);
    };

    // Positive controls use real delivery, never recordRuntimeError directly.
    // 0) The host (Node) console.error channel is intercepted as well; the
    //    try/finally above always restores it.
    console.error('P3-7 control: host console.error is intercepted');
    assert.equal(consoleErrors.length, 1, 'the host console.error interceptor must capture a host log');
    consoleErrors.length = 0;

    // 1) A console.error emitted inside the panel's own render path (render()
    //    calls app.remoteStatus()) must be captured and fail the assertion.
    const originalRemoteStatus = App.remoteStatus;
    App.remoteStatus = () => {
      sandbox.console.error('P3-7 control: console.error from inside OrcaSettingsPanel.render');
      return originalRemoteStatus();
    };
    assert.doesNotThrow(() => sandbox.OrcaSettingsPanel.render(App), 'the control render itself must not throw');
    App.remoteStatus = originalRemoteStatus;
    assert.equal(consoleErrors.length, 1, 'the console.error interceptor must capture a log from the panel render path');
    assert.throws(() => assertNoRuntimeFailure('control'), /must not call console\.error/);
    consoleErrors.length = 0;
    runtimeErrors.length = 0;

    // 2) A real error event dispatched on window must reach window.onerror.
    sandbox.dispatchEvent({ type: 'error', message: 'P3-7 control error', error: new TypeError('interception control') });
    assert.equal(runtimeErrors.length, 1, 'the window.onerror delivery path must capture a dispatched error event');
    assert.throws(() => assertNoRuntimeFailure('control'), /must not log or raise a TypeError/);
    runtimeErrors.length = 0;

    // 3) A real unhandledrejection event dispatched on window must reach
    //    window.onunhandledrejection.
    sandbox.dispatchEvent({ type: 'unhandledrejection', reason: new TypeError('interception control rejection') });
    assert.equal(runtimeErrors.length, 1, 'the unhandledrejection delivery path must capture a dispatched rejection event');
    assert.throws(() => assertNoRuntimeFailure('control'), /must not log or raise a TypeError/);
    runtimeErrors.length = 0;

    const render = (lang: 'en' | 'th'): string => {
      App.lang = lang;
      let html: string;
      try {
        html = sandbox.OrcaSettingsPanel.render(App);
      } catch (error: any) {
        throw new Error(`legacy Settings threw in ${lang}: ${error && error.stack ? error.stack : error}`);
      }
      assertNoRuntimeFailure(lang);
      return html;
    };
    const thai = /[\u0E00-\u0E7F]/;

    // 2.1.0 keeps phone use on hold: one note instead of the two phone sections,
    // unless a door is open or a phone is still paired.
    const heldEn = render('en');
    assert.match(heldEn, /data-phone-on-hold/);
    assert.doesNotMatch(heldEn, /Remote access from a phone|data-save-mode/);
    assert.equal(thai.test(heldEn), false, 'the EN hold note must be Thai-free');
    assert.match(render('th'), /พักไว้ รอแอป Android/);
    App.devices = () => [{ id: 'd1', name: 'Phone', createdAt: new Date().toISOString() }];
    assert.doesNotMatch(render('en'), /data-phone-on-hold/, 'a paired phone can still be removed');
    App.devices = () => [];
    App.remoteStatus = () => ({ ...originalRemoteStatus(), mode: 'tailscale-funnel' });
    assert.match(render('en'), /data-save-mode/, 'an open door can still be closed');
    App.remoteStatus = originalRemoteStatus;
    sandbox.OrcaSettingsPanel.phoneOnHold = false;

    const en = render('en');
    const th = render('th');
    assert.equal(thai.test(en), false, 'EN legacy Settings with Tailscale/Cloudflare not ready must be Thai-free');
    assert.match(en, /Remote access from a phone/);
    assert.match(th, /การเข้าถึงจากมือถือระยะไกล|ช่องทางเข้าถึงจากมือถือระยะไกล/);
    assert.equal(thai.test(th), true, 'TH legacy Settings still renders Thai');

    // Defensive compatibility: even if an old server sends a string where an
    // array is expected, the panel must not throw `steps.map is not a function`.
    const original = App.remoteStatus;
    App.remoteStatus = () => {
      const status = original();
      status.options[0].setupStepsEn = '[Circular]';
      status.options[0].setupStepsTh = '[Circular]';
      status.options[1].setupSteps = '[Circular]';
      return status;
    };
    assert.doesNotThrow(() => render('en'));
    assert.doesNotThrow(() => render('th'));
  } finally {
    console.error = hostConsoleError;
  }
});

// ---------------------------------------------------------------------------
// P3 sec-fix-8B: projected-only option selects (M2), client save guard and the
// remaining EN/TH copy (login page, bulk password-session logout, Auto-pick
// preview `lang`), plus the duplicated TH quota-strip word.
// ---------------------------------------------------------------------------

function createLegacySandbox(options: { lang?: 'en' | 'th'; fetchImpl?: (url: string, init: any) => Promise<any> } = {}): {
  sandbox: any;
  App: any;
  elements: Record<string, any>;
  element: (id: string) => any;
  fetchCalls: Array<{ url: string; init: any }>;
} {
  const fetchCalls: Array<{ url: string; init: any }> = [];
  const elements: Record<string, any> = {};
  const element = (id: string): any => {
    if (elements[id]) return elements[id];
    const classes = new Set(['hidden']);
    elements[id] = {
      id,
      textContent: '',
      innerHTML: '',
      value: '',
      classList: {
        add(name: string) { classes.add(name); },
        remove(name: string) { classes.delete(name); },
        toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); },
        contains(name: string) { return classes.has(name); }
      },
      setAttribute(name: string, value: string) { this[name] = value; },
      getAttribute(name: string) { return this[name] == null ? null : this[name]; },
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; }
    };
    elements[id].children = [];
    elements[id].appendChild = function (child: any) { this.children.push(child); };
    elements[id].replaceChildren = function (...children: any[]) { this.children = children; };
    return elements[id];
  };
  const storage = {
    store: {} as Record<string, string>,
    getItem(key: string) { return this.store[key] ?? null; },
    setItem(key: string, value: string) { this.store[key] = String(value); },
    removeItem(key: string) { delete this.store[key]; }
  };
  const documentStub: any = {
    readyState: 'loading',
    addEventListener() {},
    removeEventListener() {},
    getElementById(id: string) { return element(id); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() {
      const listeners: Record<string, () => void> = {};
      return { style: {}, listeners, type: '', className: '', textContent: '', setAttribute() {}, appendChild() {}, addEventListener(name: string, fn: () => void) { listeners[name] = fn; }, classList: { add() {}, remove() {} } };
    },
    createTextNode(text: string) { return { textContent: text }; },
    body: { style: {}, appendChild() {} }
  };
  const sandbox: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: storage,
    navigator: { userAgent: 'test' },
    location: { reload() {} },
    document: documentStub,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    fetch: async (url: string, init: any) => {
      fetchCalls.push({ url, init });
      if (options.fetchImpl) return options.fetchImpl(url, init);
      return { ok: true, status: 200, headers: { get() { return null; } }, text: async () => '{}' };
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  for (const name of ['choice-list.js', 'department-card.js', 'quota-strip.js', 'departments-panel.js', 'blocked-panel.js', 'settings-panel.js', 'render-gate.js', 'profile-editor-state.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', name), 'utf8'), sandbox, { filename: name });
  }
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  const App = sandbox.OrcaApp;
  App.lang = options.lang || 'th';
  return { sandbox, App, elements, element, fetchCalls };
}

// Helper used by the profile-editor adapter tests. It builds a reducer state
// with one opened clean record and the requested selection, without any HTTP.
function seedEditorRecord(sandbox: any, App: any, options: any): any {
  const API = sandbox.OrcaProfileEditorState;
  const profile = options.profile;
  let state = API.createState({ language: options.lang || App.lang || 'en' });
  state = API.transition(state, { type: 'reloadStart' }).state;
  const reload = state.reload.pending;
  state = API.transition(state, {
    type: 'reloadSuccess',
    requestId: reload.requestId,
    targetKey: reload.key,
    profiles: [{ id: profile.id, label: profile.name, profile, revision: profile.revision }],
    selection: options.selection,
    valid: true
  }).state;
  if (options.dirty) {
    state = API.transition(state, { type: 'edit', draft: options.draft || profile }).state;
  }
  App.editor = state;
  App.profile = options.draft || profile;
  App.state = App.state || {};
  App.state.profiles = [profile];
  return state;
}

function seedEditorConflict(sandbox: any, App: any, options: any): any {
  const API = sandbox.OrcaProfileEditorState;
  seedEditorRecord(sandbox, App, options);
  let state = API.transition(App.editor, { type: options.operation === 'Activate' ? 'activate' : 'save' }).state;
  const pending = state.pendingWrite;
  state = API.transition(state, {
    type: options.operation === 'Activate' ? 'activateConflict' : 'saveConflict',
    requestId: pending.requestId,
    targetKey: pending.recordKey
  }).state;
  const read = state.pendingReads[state.currentKey];
  state = API.transition(state, {
    type: 'compareSuccess',
    requestId: read.requestId,
    targetKey: state.currentKey,
    profiles: [{
      id: options.latest.id,
      label: options.latest.name,
      profile: options.latest,
      revision: options.latest.revision
    }],
    selection: options.readSelection
  }).state;
  App.editor = state;
  return state;
}

const projectedOptions = {
  optionsByProvider: {
    provider_deadbeef: {
      label: 'Display only provider',
      agentIds: ['agent'],
      models: [{ id: 'model_deadbeef', efforts: ['high'] }]
    },
    claude: {
      label: 'Claude',
      agentIds: ['agent', 'claude', 'provider_deadbeef'],
      models: [{ id: 'model_deadbeef', efforts: ['high'] }, { id: 'opus', efforts: ['high', 'low'] }]
    }
  }
};

test('P3-8B M2: provider/agent/model selects and defaults use only projected options', () => {
  const { sandbox } = createLegacySandbox();
  const CL = sandbox.OrcaChoiceList;
  const DC = sandbox.OrcaDepartmentCard;

  assert.equal(JSON.stringify(CL.providers(projectedOptions)), JSON.stringify(['claude']), 'only the projected provider is selectable');
  assert.equal(JSON.stringify(CL.agents(projectedOptions, 'claude')), JSON.stringify(['claude']), 'the `agent` fallback is never selectable');
  assert.equal(JSON.stringify(CL.models(projectedOptions, 'claude').map((m: any) => m.id)), JSON.stringify(['opus']), 'opaque model placeholders are never selectable');

  const defaults = CL.defaultsFor(projectedOptions, 'claude');
  assert.equal(JSON.stringify(defaults), JSON.stringify({ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }), 'defaults come from the filtered lists');
  assert.equal(JSON.stringify(CL.defaultsFor(projectedOptions, 'provider_deadbeef')), JSON.stringify({ provider: '', agent: '', model: '', effort: '' }), 'a display-only provider has no defaults');

  const html = CL.render({ listName: 'workers', items: [defaults], options: projectedOptions, lang: 'en', maxTotal: 11, minSlots: 3 });
  assert.doesNotMatch(html, /value="provider_deadbeef"/, 'the provider select must not offer a display placeholder');
  assert.doesNotMatch(html, /value="agent"/, 'the agent select must not offer the `agent` fallback');
  assert.doesNotMatch(html, /value="model_deadbeef"/, 'the model select must not offer a display placeholder');
  assert.match(html, /value="claude"/);
  assert.match(html, /value="opus"/);

  // The fallback/next-option finder reads the same filtered lists.
  const app = { options: projectedOptions };
  assert.equal(DC.firstAvailableChoice(app, 'provider_deadbeef', []), null, 'the finder never returns a display-only provider');
  const existing = [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }];
  assert.equal(JSON.stringify(DC.firstAvailableChoice(app, 'claude', existing)), JSON.stringify({ provider: 'claude', agent: 'claude', model: 'opus', effort: 'low' }), 'the finder skips the used option and never returns `agent`');

  // A stored value that is no longer projected renders at most as a disabled,
  // empty placeholder — never an enabled option that could be submitted back.
  const thai = /[\u0E00-\u0E7F]/;
  const stored = { provider: 'legacy-provider', agent: 'legacy-agent', model: 'legacy-model', effort: 'high' };
  const storedHtml = CL.render({ listName: 'workers', items: [stored], options: projectedOptions, lang: 'en', maxTotal: 11, minSlots: 3 });
  for (const value of ['legacy-provider', 'legacy-agent', 'legacy-model']) {
    assert.doesNotMatch(storedHtml, new RegExp(`value="${value}"`), `${value} must never be an option value`);
  }
  assert.equal((storedHtml.match(/value="" selected disabled/g) || []).length, 3, 'each stored non-projected value is a non-submittable placeholder');
  assert.equal((storedHtml.match(/\(unavailable choice\)/g) || []).length, 3, 'the placeholder carries the localized label');
  assert.equal(thai.test(storedHtml), false, 'the EN placeholder label must be Thai-free');
  const storedTh = CL.render({ listName: 'workers', items: [stored], options: projectedOptions, lang: 'th', maxTotal: 11, minSlots: 3 });
  assert.match(storedTh, /ตัวเลือกนี้ใช้ไม่ได้/, 'TH shows the localized unavailable-choice label');
  assert.equal(CL.choiceIsSelectable(projectedOptions, stored), false, 'the stored non-projected choice is still refused on save');
  assert.notEqual(CL.invalidProfileChoice(projectedOptions, { departments: { dept_aaaaaaaa: { workers: [stored] } } }), null);

  // The placeholder label is escaped, never raw markup.
  const hostile = { provider: '"><img src=x onerror=alert(1)>', agent: "';alert(1);//", model: '<script>alert(1)</script>', effort: '' };
  const hostileHtml = CL.render({ listName: 'workers', items: [hostile], options: projectedOptions, lang: 'en', maxTotal: 11, minSlots: 3 });
  assert.doesNotMatch(hostileHtml, /<img/i);
  assert.doesNotMatch(hostileHtml, /<script/i);
  assert.match(hostileHtml, /&lt;img src=x/);
});

test('P3-8B M2: saving a display-only or unknown choice is refused without a POST', async () => {
  const thai = /[\u0E00-\u0E7F]/;
  const { App, elements, fetchCalls, sandbox } = createLegacySandbox({ lang: 'en' });
  App.options = projectedOptions;

  const dept = (worker: any) => ({
    workers: [worker],
    reviewers: [],
    escalation: { escalationWorkers: [] }
  });
  App.profile = { id: 'p1', name: 'Work profile', departments: { dept_aaaaaaaa: dept({ provider: 'claude', agent: 'agent', model: 'opus', effort: 'high' }) } };
  await assert.rejects(() => App.saveProfile(), /current list/i);
  assert.equal(fetchCalls.filter((call) => call.url === '/api/profiles').length, 0, 'a display-only agent must never be posted');
  assert.equal(elements.profileSaveError.classList.contains('hidden'), false, 'the inline error must be visible');
  assert.equal(thai.test(elements.profileSaveError.textContent), false, 'the inline error must be English in EN mode');
  assert.match(elements.profileSaveError.textContent, /current list/i);

  // Unknown provider (not just a placeholder) is refused too, with the TH copy.
  App.lang = 'th';
  App.profile = { id: 'p1', name: 'Work profile', departments: { dept_aaaaaaaa: dept({ provider: 'not-a-provider', agent: 'claude', model: 'opus', effort: 'high' }) } };
  await assert.rejects(() => App.saveProfile());
  assert.equal(fetchCalls.filter((call) => call.url === '/api/profiles').length, 0, 'an unknown provider must never be posted');
  assert.equal(thai.test(elements.profileSaveError.textContent), true, 'TH mode shows the Thai inline error');

  // Positive control: a fully projected choice passes the guard.
  const valid = { departments: { dept_aaaaaaaa: dept({ provider: 'claude', agent: 'claude', model: 'opus', effort: 'low' }) } };
  assert.equal(sandbox.OrcaChoiceList.invalidProfileChoice(projectedOptions, valid), null);
  assert.notEqual(sandbox.OrcaChoiceList.invalidProfileChoice(projectedOptions, { departments: { dept_aaaaaaaa: dept({ provider: 'claude', agent: 'agent', model: 'opus', effort: 'high' }) } }), null);
});

test('P3-8B Low2 EN: Auto-pick preview sends lang=en and renders English reasons', async () => {
  const thai = /[\u0E00-\u0E7F]/;
  const { App, fetchCalls } = createLegacySandbox({
    lang: 'en',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get() { return null; } },
      text: async () => JSON.stringify({
        ordered: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }],
        ineligibleItems: [],
        reasons: ['The coordinator reserve keeps this option for the coordinator.']
      })
    })
  });
  App.state = { settings: { coordinatorProvider: 'claude', globalBlocked: [] }, quotaPolicy: { revision: 1 } };
  App.profile = { departments: { dept_aaaaaaaa: { workers: [{ provider: 'claude', agent: 'claude', model: 'opus', effort: 'high' }], blocked: [] } } };
  const host = { innerHTML: '' };
  const button = { closest: () => ({ querySelector: () => host }) };
  await App.previewAutoPick('dept_aaaaaaaa', button);
  assert.ok(fetchCalls.some((call) => call.url === '/api/autopick/preview?lang=en'), 'the preview request must carry lang=en');
  assert.equal(thai.test(host.innerHTML), false, 'the EN preview must contain no Thai');
  assert.match(host.innerHTML, /The coordinator reserve keeps this option/);

  // Bulk password-session logout dialog and owner prompt are English in EN mode.
  let confirmOptions: any = null;
  App.confirm = async (opts: any) => { confirmOptions = opts; return false; };
  await App.logoutPasswordSessions();
  for (const text of [confirmOptions.title, confirmOptions.message, confirmOptions.confirmLabel]) {
    assert.equal(thai.test(text), false, `the EN bulk logout dialog must be Thai-free: ${text}`);
  }
  let promptText = '';
  App.confirm = async () => true;
  App.requestOwnerPassword = async (message: string) => { promptText = message; return null; };
  await App.logoutPasswordSessions();
  assert.ok(promptText.length > 20);
  assert.equal(thai.test(promptText), false, 'the EN owner-password prompt must be Thai-free');
});

test('P3-8B Low2 EN: the login page copy is localized in EN and TH', () => {
  const thai = /[\u0E00-\u0E7F]/;
  const enCopy = Array.from(indexHtml.matchAll(/data-i18n(?:-aria|-title|-placeholder)?-en="([^"]*)"/g)).map((match) => match[1]);
  assert.ok(enCopy.length >= 15, `expected the login page to carry EN copy, saw ${enCopy.length}`);
  for (const value of enCopy) assert.equal(thai.test(value), false, `EN login copy must be Thai-free: ${value}`);
  const thCopy = Array.from(indexHtml.matchAll(/data-i18n(?:-aria|-title|-placeholder)?-th="([^"]*)"/g)).map((match) => match[1]);
  assert.ok(thCopy.length >= 15, `expected the login page to carry TH copy, saw ${thCopy.length}`);
  assert.ok(thCopy.some((value) => thai.test(value)), 'TH login copy must stay Thai');
  for (const id of ['tabPair', 'tabPassword', 'pairSubmit', 'passwordToggle', 'passwordSubmit', 'forgotPasswordLink']) {
    assert.match(indexHtml, new RegExp(`id="${id}"[^>]*data-i18n-en=`), `${id} must be localized`);
  }
  assert.match(indexHtml, /id="pairDeviceName"[^>]*data-i18n-placeholder-en=/);
  assert.match(indexHtml, /id="passwordToggle"[^>]*data-i18n-aria-en=/);
  assert.match(indexHtml, /id="passwordToggle"[^>]*data-i18n-title-en=/);

  const makeNode = (attrs: Record<string, string>) => ({
    textContent: '',
    attrs,
    getAttribute(name: string) { return this.attrs[name] ?? null; },
    setAttribute(name: string, value: string) { this.attrs[name] = value; }
  });
  const textNode = makeNode({ 'data-i18n-en': 'Sign in' });
  const ariaNode = makeNode({ 'data-i18n-aria-en': 'Sign-in method' });
  const titleNode = makeNode({ 'data-i18n-title-en': 'Show or hide the password' });
  const placeholderNode = makeNode({ 'data-i18n-placeholder-en': 'Main phone' });
  const documentStub: any = {
    readyState: 'loading',
    addEventListener() {},
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll(selector: string) {
      if (selector === '[data-i18n-en]') return [textNode];
      if (selector === '[data-i18n-aria-en]') return [ariaNode];
      if (selector === '[data-i18n-title-en]') return [titleNode];
      if (selector === '[data-i18n-placeholder-en]') return [placeholderNode];
      return [];
    },
    body: { style: {} }
  };
  const sandbox: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: { getItem() { return null; }, setItem() {} },
    document: documentStub,
    location: { reload() {} },
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'profile-editor-state.js'), 'utf8'), sandbox, { filename: 'profile-editor-state.js' });
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'components', 'render-gate.js'), 'utf8'), sandbox, { filename: 'render-gate.js' });
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  sandbox.OrcaApp.localizeStaticCopy('en');
  assert.equal(textNode.textContent, 'Sign in');
  assert.equal(ariaNode.attrs['aria-label'], 'Sign-in method');
  assert.equal(titleNode.attrs.title, 'Show or hide the password');
  assert.equal(placeholderNode.attrs.placeholder, 'Main phone');
});

// ---------------------------------------------------------------------------
// P3 sec-fix-8B fix 1: the runtime login copy (configureAuth, the lockout and
// remote-setup notices, and the password visibility toggle) follows the
// current language and re-renders on an in-place EN/TH toggle. The static
// data-i18n markup test cannot catch these DOM mutations.
// ---------------------------------------------------------------------------
test('P3-8B Fix1 EN/TH: runtime login copy follows the current language', () => {
  const thai = /[\u0E00-\u0E7F]/;
  const { App, elements, element } = createLegacySandbox({ lang: 'en' });
  const loginCopy = () => [
    element('passwordSubmit').textContent,
    element('passwordRules').textContent,
    element('passwordToggle').textContent,
    element('passwordToggle')['aria-label'],
    element('authNotice').textContent,
    element('authLockout').textContent
  ].join(' | ');
  try {
    // EN login form written by configureAuth itself (not the static markup).
    App.configureAuth({ needsSetup: false, settingsError: false, isLoopbackDirect: true, hasPassword: true });
    assert.equal(elements.passwordSubmit.textContent, 'Sign in');
    assert.equal(elements.passwordRules.textContent, 'Password 8–128 characters');
    assert.equal(thai.test(loginCopy()), false, `EN login copy must be Thai-free: ${loginCopy()}`);

    // EN password visibility toggle, both states.
    App.togglePasswordVisibility();
    assert.equal(elements.password.type, 'text');
    assert.equal(elements.passwordToggle.textContent, 'Hide');
    assert.equal(elements.passwordToggle['aria-label'], 'Hide password');
    assert.equal(thai.test(loginCopy()), false, `EN visible-password copy must be Thai-free: ${loginCopy()}`);

    // EN lockout notice.
    App.showLockout(90);
    assert.equal(thai.test(elements.authLockout.textContent), false, 'EN lockout notice must be Thai-free');
    assert.match(elements.authLockout.textContent, /Too many failed attempts/);

    // EN remote-setup notice.
    App.configureAuth({ needsSetup: true, settingsError: false, isLoopbackDirect: false });
    assert.equal(elements.passwordSubmit.textContent, 'Set password');
    assert.equal(thai.test(elements.authNotice.textContent), false, `EN remote setup notice must be Thai-free: ${elements.authNotice.textContent}`);
    assert.match(elements.authNotice.textContent, /main PC/);
    assert.equal(thai.test(loginCopy()), false, `EN remote setup copy must be Thai-free: ${loginCopy()}`);

    // In-place TH switch re-renders every runtime piece in Thai.
    App.setLegacyLanguage('th', { render: false });
    assert.equal(thai.test(elements.passwordSubmit.textContent), true, 'the setup submit must be Thai after switching to TH');
    assert.equal(thai.test(elements.passwordRules.textContent), true, 'the setup rules must be Thai after switching to TH');
    assert.equal(elements.passwordToggle.textContent, 'ซ่อน', 'the visible-password toggle must be Thai after switching to TH');
    assert.equal(elements.passwordToggle['aria-label'], 'ซ่อนรหัสผ่าน');
    assert.equal(thai.test(elements.authNotice.textContent), true, 'the remote setup notice must be Thai after switching to TH');
    assert.equal(thai.test(elements.authLockout.textContent), true, 'the active lockout notice must be Thai after switching to TH');

    // ...and back to EN leaves zero Thai behind.
    App.setLegacyLanguage('en', { render: false });
    assert.equal(thai.test(loginCopy()), false, `EN after the toggle must be Thai-free: ${loginCopy()}`);
    assert.equal(elements.passwordSubmit.textContent, 'Set password');
    assert.match(elements.passwordToggle.textContent, /^(Show|Hide)$/);
  } finally {
    if (App.lockoutTimer) {
      clearInterval(App.lockoutTimer);
      App.lockoutTimer = null;
    }
  }
});

test('P3-8B Low2 TH: the quota strip does not repeat the Thai "เมื่อ" word', () => {
  const { sandbox } = createLegacySandbox({ lang: 'th' });
  const app = {
    lang: 'th',
    quota: () => ({ source: 'orca-cli', fetchedAt: new Date().toISOString(), stale: false, thresholdsLoaded: true, units: [] }),
    formatRelative: () => 'เมื่อสักครู่'
  };
  const html = sandbox.OrcaQuotaStrip.render(app);
  assert.match(html, /อัปเดต เมื่อสักครู่/);
  assert.doesNotMatch(html, /อัปเดตเมื่อ/, 'the strip must not render "อัปเดตเมื่อ" before a relative time that already starts with "เมื่อ"');
  assert.doesNotMatch(html, /เมื่อ\s+เมื่อ/, 'no duplicated Thai word in the TH quota strip');
});

// ---------------------------------------------------------------------------
// Item 283 G2 part 2 fix round 1: App.api status, the form-dialog adapter
// guard, the Legacy backup import confirmation and App.load request ownership.
// ---------------------------------------------------------------------------

test('G2 fix1 finding 4: an unreadable body keeps a known status, and only no response is status 0', async () => {
  const { App } = createLegacySandbox({
    lang: 'en',
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      headers: { get: () => null },
      text: async () => { throw new Error('body stream failed'); },
    }),
  });
  await assert.rejects(() => App.api('/api/profiles'), (error: any) => {
    assert.equal(error && error.status, 403, 'a known non-200 status survives an unreadable body');
    assert.equal(error && error.data, null, 'an unreadable body supplies no code');
    return true;
  });

  const unreadable401 = createLegacySandbox({
    lang: 'en',
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => { throw new Error('body stream failed'); },
    }),
  });
  unreadable401.App.authenticated = true;
  // Guard 11.6 reads the visible page phase; this sandbox starts every element
  // hidden, so show the shell to model a signed-in page.
  unreadable401.element('shell').classList.remove('hidden');
  await assert.rejects(() => unreadable401.App.api('/api/state'), (error: any) => {
    assert.equal(error && error.status, 401, 'a 401 with an unreadable body keeps its status');
    return true;
  });
  assert.equal(unreadable401.App.authenticated, false, 'a 401 with an unreadable body still runs the auth handler');
  assert.equal(unreadable401.element('auth').classList.contains('hidden'), false, 'the sign-in form is shown');
  assert.equal(unreadable401.element('shell').classList.contains('hidden'), true, 'the shell is hidden');

  const unreadable200 = createLegacySandbox({
    lang: 'en',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => { throw new Error('body stream failed'); },
    }),
  });
  await assert.rejects(() => unreadable200.App.api('/api/state'), (error: any) => {
    assert.equal(error && error.status, 0, 'an unreadable 200 is ambiguous and normalizes to status 0');
    return true;
  });
});

test('guard 11.6 phases: starting and signed out are NONE, while a shown shell signs out to the form', () => {
  // Starting: auth-state has not answered, so a signal changes nothing.
  const starting = createLegacySandbox({ lang: 'en' });
  assert.equal(starting.App.getAuthPagePhase(), 'starting');
  starting.App.handleUnauthorized('signal before auth-state');
  assert.equal(starting.element('auth').classList.contains('hidden'), true, 'starting keeps the form hidden');
  assert.equal(starting.element('shell').classList.contains('hidden'), true, 'starting keeps the shell hidden');

  // Signed out: the visible form is the proof. A second signal keeps the tab,
  // typed text, error and lockout exactly as they are.
  const signedOut = createLegacySandbox({ lang: 'en' });
  signedOut.element('auth').classList.remove('hidden');
  signedOut.App.authenticated = false;
  signedOut.element('pairCode').value = 'typed-code';
  signedOut.element('pairError').textContent = 'wrong code';
  signedOut.element('pairError').classList.remove('hidden');
  signedOut.element('authLockout').textContent = 'locked for 5 minutes';
  signedOut.element('authLockout').classList.remove('hidden');
  signedOut.element('passwordSubmit').disabled = true;
  assert.equal(signedOut.App.getAuthPagePhase(), 'signedOut');
  signedOut.App.handleUnauthorized('second signal');
  assert.equal(signedOut.element('auth').classList.contains('hidden'), false, 'the form stays shown');
  assert.equal(signedOut.element('pairCode').value, 'typed-code', 'typed code stays');
  assert.equal(signedOut.element('pairError').textContent, 'wrong code', 'the form error stays');
  assert.equal(signedOut.element('pairError').classList.contains('hidden'), false, 'the form error stays visible');
  assert.equal(signedOut.element('authLockout').textContent, 'locked for 5 minutes', 'the lockout stays');
  assert.equal(signedOut.element('passwordSubmit').disabled, true, 'the lockout keeps the button disabled');

  // Signed in: the shell is the proof even when the flag was set false by some
  // other client code. The qualified signal hides the shell and shows the form.
  const signedIn = createLegacySandbox({ lang: 'en' });
  signedIn.element('shell').classList.remove('hidden');
  signedIn.App.authenticated = true;
  assert.equal(signedIn.App.getAuthPagePhase(), 'signedIn');
  signedIn.App.handleUnauthorized('current session expired');
  assert.equal(signedIn.element('shell').classList.contains('hidden'), true, 'the shell is hidden');
  assert.equal(signedIn.element('auth').classList.contains('hidden'), false, 'the form is shown');
  assert.equal(signedIn.App.getAuthPagePhase(), 'signedOut');
  // A second signal does nothing now that the form is the proof.
  signedIn.element('password').value = 'typed-and-kept';
  signedIn.App.handleUnauthorized('second signal');
  assert.equal(signedIn.element('password').value, 'typed-and-kept', 'the signed-out form is left alone');
});

test('guard 11.6: the signed-out page form is the proof, not App.authenticated', () => {
  // After Sign out and a canceled leave prompt the flag can be false while the
  // shell still shows; the next current 401 must still show the form.
  const { App, element } = createLegacySandbox({ lang: 'en' });
  element('shell').classList.remove('hidden');
  App.authenticated = false;
  assert.equal(App.getAuthPagePhase(), 'signedIn');
  App.handleUnauthorized('current session expired');
  assert.equal(element('auth').classList.contains('hidden'), false, 'the form is shown from the shell phase');
});

test('G2 fix1 finding 2: a form dialog refuses every profile action in the adapter with no request or reducer event', async () => {
  const { App, sandbox, fetchCalls } = createLegacySandbox({ lang: 'en' });
  App.authenticated = true;
  App.state = { settings: {}, profiles: [] };
  seedEditorRecord(sandbox, App, {
    profile: {
      schemaVersion: 2, id: 'p1', name: 'Review A', departments: {}, blocked: [],
    },
    selection: { known: true, activeId: 'p1', activeLabel: 'Review A', revision: 'sel-1' },
  });
  App.formModalOpen = () => true;
  const before = JSON.stringify(App.editor);
  const callsBefore = fetchCalls.length;
  await App.saveProfile();
  App.activateProfile();
  App.deleteProfile();
  App.newProfile();
  App.copyProfile();
  App.revertProfile();
  App.switchProfile('p2');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(JSON.stringify(App.editor), before, 'no reducer event changes the editor while a form dialog is open');
  assert.equal(fetchCalls.length, callsBefore, 'no profile action sends a request while a form dialog is open');
  assert.match(sandbox.document.getElementById('toast').textContent, /Wait for the current action to finish/,
    'each refused action answers BUSY');
});

test('G2 fix1 finding 5: the Legacy backup import overwrite confirmation is EN/TH localized', async () => {
  const { App } = createLegacySandbox({ lang: 'en' });
  const thai = /[\u0E00-\u0E7F]/;
  let captured: any = null;
  App.confirm = async (options: any) => { captured = options; return false; };
  const file = { name: 'backup-one.json', text: async () => '{}' };
  await App.importBackup(file);
  assert.ok(captured, 'the import asks before overwriting');
  for (const text of [captured.title, captured.message, captured.confirmLabel]) {
    assert.equal(thai.test(text), false, `EN backup import copy must be Thai-free: ${text}`);
  }
  assert.match(captured.message, /backup-one\.json/);
  App.setLegacyLanguage('th');
  captured = null;
  await App.importBackup(file);
  assert.ok(captured, 'the TH import asks before overwriting');
  assert.ok(thai.test(captured.message), 'TH backup import copy is Thai');
  assert.match(captured.message, /backup-one\.json/);
});

test('G2 fix1 finding 1: App.load issues its ticket before the fetch and a late reply after auth loss is inert', async () => {
  let release: (value: any) => void = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  const { App, sandbox, fetchCalls } = createLegacySandbox({
    lang: 'en',
    fetchImpl: async (url: string) => {
      if (url.indexOf('/api/state') === 0) return held;
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
    },
  });
  const API = sandbox.OrcaProfileEditorState;
  App.authenticated = true;
  App.state = { settings: {}, profiles: [], activeId: 'p1', activeRevision: 'sel-1' };
  seedEditorRecord(sandbox, App, {
    profile: { schemaVersion: 2, id: 'p1', name: 'Review A', departments: {}, blocked: [] },
    selection: { known: true, activeId: 'p1', activeLabel: 'Review A', revision: 'sel-1' },
  });
  const loading = App.load();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const ticket = App.editor.reload && App.editor.reload.pending;
  assert.ok(ticket, 'the Settings ticket exists while its request is still in flight');
  assert.equal(ticket.purpose, 'settings');
  assert.ok(fetchCalls.some((call) => call.url.indexOf('/api/state') === 0), 'the fetch started after the ticket was issued');
  App.editor = API.transition(App.editor, { type: 'authLost' }).state;
  const afterLoss = JSON.stringify(App.editor);
  release({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify({
      settings: {},
      profiles: [{ schemaVersion: 2, id: 'p1', name: 'Newer elsewhere', departments: {}, blocked: [], revision: 'rev-9' }],
      active: { id: 'p1' },
      activeRevision: 'sel-9',
    }),
  });
  await loading;
  assert.equal(JSON.stringify(App.editor), afterLoss, 'a late Settings reply leaves the editor state alone');
  assert.equal(sandbox.document.getElementById('shell').classList.contains('hidden'), true,
    'a late Settings reply after auth loss never shows the shell');
});

test('G2 fix1 finding 7: the prompt Cancel and the Delete confirmation are localized and multi-line', async () => {
  const { App } = createLegacySandbox({ lang: 'en' });
  const thai = /[\u0E00-\u0E7F]/;
  let captured: any = null;
  App.modal = (options: any) => { captured = options; return Promise.resolve(null); };
  await App.prompt({ title: 'Rename profile', label: 'New name', value: 'A' });
  assert.ok(captured, 'the prompt opens through App.modal');
  assert.equal(thai.test(captured.actions[0].label), false, 'the EN prompt Cancel label is Thai-free');
  assert.equal(captured.actions[0].label, 'Cancel');
  App.setLegacyLanguage('th', { render: false });
  captured = null;
  await App.prompt({ title: 'Rename profile', label: 'New name', value: 'A' });
  assert.equal(captured.actions[0].label, 'ยกเลิก', 'the TH prompt Cancel label is Thai');
});

test('Part F WebView flow in real headless Chrome: backup settings, Git refusal, preview/confirm, approval, both restore choices and Keep', { timeout: 240_000 }, async (t) => {
  if (!findChromeExecutable()) {
    t.skip('Chrome is required for the real WebView flow; set OABC_CHROME_PATH to a local Chrome executable');
    return;
  }
  const dataDir = await createSuiteTempDir('oabc-part-f-data-');
  const profileDir = await createSuiteTempDir('oabc-part-f-chrome-');
  const homeBase = await createSuiteTempDir('oabc-part-f-home-');
  const ownerPassword = 'Part-F-Owner-Pass-8841';
  const secretValue = 'SYNTHETIC_SECRET_UI_8841';
  const originalHomedir = os.homedir;
  const botWriteModule = localRequire('./oabc-bot-write') as { runOabcSwapHelper: OabcSwapHelperRunner };
  const originalSwapHelper = botWriteModule.runOabcSwapHelper;
  const swapRunner: OabcSwapHelperRunner = async (root, request) => {
    const absolute = (relative: string): string => path.join(root, ...relative.split('/'));
    if (request.op === 'swap') {
      const target = absolute(request.target);
      const stage = absolute(request.stage);
      const kept = absolute(request.kept);
      if (!fs.existsSync(target) || !fs.existsSync(stage) || fs.existsSync(kept)) {
        return { kind: 'called', raw: 0, last_error: 2 };
      }
      fs.renameSync(target, kept);
      fs.renameSync(stage, target);
      return { kind: 'called', raw: 1, last_error: null };
    }
    const source = absolute(request.source);
    const destination = absolute(request.destination);
    if (fs.existsSync(destination)) return { kind: 'called', raw: 0, last_error: 80 };
    if (!fs.existsSync(source)) return { kind: 'called', raw: 0, last_error: 2 };
    fs.renameSync(source, destination);
    return { kind: 'called', raw: 1, last_error: null };
  };

  let browser: { cdp: CdpClient; child: ChildProcess; close: () => Promise<TestChildStopResult>; diagnostics: () => ChromeRuntimeState } | undefined;
  let server: import('node:http').Server | undefined;
  try {
    // Group 1 Low: isolate bot discovery under the suite temp directory instead
    // of the machine's real ~/.orca/bots root.
    const botsRoot = path.join(homeBase, '.orca', 'bots');
    const botHome = path.join(botsRoot, 'FixtureBot');
    const backupDir = path.join(homeBase, 'storage', 'backup');
    await mkdir(botHome, { recursive: true });
    await mkdir(backupDir, { recursive: true });
    (os as unknown as { homedir: () => string }).homedir = () => homeBase;
    const soulPath = path.join(botHome, 'SOUL.md');
    const draftSoul = [
      '<!-- oabc:title -->', '# FixtureBot', '',
      '<!-- oabc:preface -->', 'Preface text.', '',
      '<!-- oabc:role -->', '## My department (b)', '', '- Role line.', '',
      '<!-- oabc:work -->', '- Work line.', '',
      '<!-- oabc:never -->', '## Never (a/b)', '', '- Never line.', '',
    ].join('\n');
    await writeFile(soulPath, draftSoul, 'utf8');
    await writeFile(path.join(botHome, 'notes.md'), `line one\npassword:\n  ${secretValue}\nline four\n`, 'utf8');
    await seedRulesStore({ dataDir });
    const protectedRoots: BackupProtectedRoots = {
      botHomes: [botsRoot, botHome], install: [projectRoot], sharedOrSynced: [], checkout: [projectRoot],
    };
    const folderValidation = await validateBackupFolder({
      folder: backupDir, protectedRoots, sameDiskProbe: () => false,
    });
    if (!folderValidation.ok) throw new Error('fixture backup folder invalid');
    const capability = folderValidation.capability;

    const store = new Store(dataDir);
    await store.init();
    const markerDir = path.join(dataDir, 'oabc-write', 'interrupted');
    await mkdir(markerDir, { recursive: true });
    const markerPath = path.join(markerDir, 'bot_fixture.json');
    await writeFile(markerPath, JSON.stringify({ v: 1, before: 'checkpoint-fixture1:' + 'a'.repeat(64) }), 'utf8');
    const cliRunner: CliRunner = async () => ({
      stdout: JSON.stringify({ bots: [{ id: 'bot_fixture', name: 'FixtureBot', agent: 'opencode', paused: false }] }),
      stderr: '',
    });
    setOabcFeatureFlags({ schedulerBackup: true, backupRestore: true, backupRun: true, rulesApply: true });
    botWriteModule.runOabcSwapHelper = swapRunner;
    const started = await startServerV2(store, {
      port: 0,
      publicDir: path.join(projectRoot, 'public'),
      cliRunner,
      oabcBackupApprovedBotsRoot: botsRoot,
      oabcBackupIntervalMs: 600_000,
      oabcBackupSameDiskProbe: () => false,
    });
    server = started.server;
    activeFlowServer = started.server;
    const baseUrl = 'http://' + started.host + ':' + started.port;
    const setup = await fetch(baseUrl + '/api/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: ownerPassword }),
    });
    assert.equal(setup.status, 200);
    const setCookie = typeof setup.headers.getSetCookie === 'function'
      ? setup.headers.getSetCookie()[0]
      : setup.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';', 1)[0];
    const separator = cookie.indexOf('=');
    assert.ok(separator > 0);
    // The default data-source paths are computed from the real home at module
    // load; align them with the isolated temporary home used for bot discovery.
    const settingsPath = path.join(dataDir, 'settings.json');
    const isolatedSettings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    isolatedSettings.optionsPath = path.join(homeBase, '.orca', 'bots', 'sunday', 'data', 'departments.json');
    isolatedSettings.sundayThresholdsPath = path.join(homeBase, '.orca', 'bots', 'sunday', 'data', 'thresholds.json');
    isolatedSettings.sundayLatestReadingPath = path.join(homeBase, '.orca', 'bots', 'sunday', 'data', 'readings', 'latest.json');
    await writeFile(settingsPath, JSON.stringify(isolatedSettings, null, 2), 'utf8');

    browser = await launchHeadlessChrome(profileDir);
    activeFlowBrowser = browser;
    activeFlowChromeChild = browser.child;
    const cdp = browser.cdp;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Network.setCookie', {
      name: cookie.slice(0, separator),
      value: cookie.slice(separator + 1),
      url: baseUrl,
      path: '/',
      sameSite: 'Lax',
    });
    const requests = recordNetwork(cdp);
    const setControl = async (selector: string, value: string): Promise<void> => {
      const ok = await evaluateInPage<boolean>(cdp, `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value === ${JSON.stringify(value)};
      })()`);
      assert.equal(ok, true, `could set ${selector}`);
    };
    const fillModalPassword = async (): Promise<void> => {
      await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input[type=\"password\"]')", 'owner password modal');
      await clickSelector(cdp, '#modalRoot .modal input[type="password"]');
      await typeInto(cdp, '#modalRoot .modal input[type="password"]', ownerPassword);
      await clickModalButton(cdp, 'Confirm');
    };
    const lastRequestAfter = async (label: string, startIndex: number, method: string, pathname: string) => {
      return waitForValue(label, async () => {
        const list = requests.slice(startIndex).filter((entry) => entry.method === method && entry.url.endsWith(pathname));
        if (!list.length) return null;
        const entry = list[list.length - 1];
        return entry.status !== undefined ? entry : null;
      });
    };
    const waitForBackupIdle = async (): Promise<void> => {
      await waitForExpression(
        cdp,
        "window.OrcaApp && window.OrcaApp.backup && window.OrcaApp.backup.loading !== true",
        'backup state idle',
      );
    };
    const waitForStatusRefreshAfter = async (label: string, startIndex: number): Promise<void> => {
      await lastRequestAfter(label, startIndex, 'GET', '/api/oabc/backup/status');
      await waitForBackupIdle();
    };
    const makeCheckpoint = async (backupId: string) => {
      const locked = await withOabcJobLock(dataDir, async (lease) => createOabcFreshCheckpoint({
        capability,
        homeRoot: botHome,
        botId: 'bot_fixture',
        botName: 'FixtureBot',
        approvals: [],
        backupId,
        touchedPaths: ['SOUL.md'],
        operationLock: lease,
        now: () => Date.UTC(2026, 11, 21, 3, 0, 0),
      }));
      assert.equal(locked.ok, true, JSON.stringify(locked));
      if (!locked.ok || !locked.value.ok) throw new Error('fixture checkpoint failed: ' + JSON.stringify(locked));
      return locked.value.checkpoint;
    };
    const addMarkerFor = async (checkpoint: { backupId: string; manifestSha256: string }): Promise<void> => {
      const written = await writeOabcMarker(dataDir, 'bot_fixture', checkpoint);
      assert.equal(written.ok, true, JSON.stringify(written));
    };
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'authenticated OABC shell',
    );
    await evaluateInPage(cdp, "localStorage.setItem('oabc-lang', 'en'); localStorage.setItem('oabc-theme', 'light'); location.reload()");
    await waitForExpression(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface')",
      'reloaded OABC shell',
    );
    await clickSelector(cdp, '#oabcSurface [data-page="settings"]');
    await waitForExpression(cdp, "!!document.querySelector('#oabcComing [data-action=\"open-legacy\"][data-legacy-tab=\"settings\"]')", 'OABC settings open');
    await clickSelector(cdp, '#oabcComing [data-action="open-legacy"][data-legacy-tab="settings"]');
    // Opening Legacy Settings no longer fires unsolicited protected reads
    // (item 412 q2 C H-2); the explicit unlock/load action opens the owner
    // password prompt before the backup workspace loads.
    await waitForExpression(
      cdp,
      "!document.getElementById('legacySurface').classList.contains('hidden') && !!document.querySelector('#legacySurface [data-load-backup]')",
      'legacy backup unlock gate',
    );
    await clickSelector(cdp, '#legacySurface [data-load-backup]');
    await fillModalPassword();
    await waitForExpression(
      cdp,
      "!document.getElementById('legacySurface').classList.contains('hidden') && !!document.querySelector('#legacySurface [data-backup-time]:not(:disabled)')",
      'legacy backup settings loaded',
    );
    // Group 2 Low: Windows notification switch is persisted via backup settings
    // POST with the owner password and survives a refresh.
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-backup-windows-notifications]') && document.querySelector('#legacySurface [data-backup-windows-notifications]').checked === false && document.querySelector('#legacySurface [data-backup-windows-notifications]').disabled === false",
      'Windows notification switch defaults off',
    );
    const beforeWindowsToggle = requests.length;
    await clickSelector(cdp, '#legacySurface [data-backup-windows-notifications]');
    await fillModalPassword();
    const windowsToggleRequest = await lastRequestAfter('POST /api/oabc/backup/settings (Windows switch)', beforeWindowsToggle, 'POST', '/api/oabc/backup/settings');
    assert.equal(windowsToggleRequest.status, 200, 'Windows notification switch saves through backup settings');
    const windowsToggleBody = JSON.parse(windowsToggleRequest.postData || '{}');
    assert.equal(windowsToggleBody.settings.notifyWindowsOnFailure, true);
    assert.equal(windowsToggleBody.currentPassword, ownerPassword);
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-backup-windows-notify-notice]') && document.querySelector('#legacySurface [data-backup-windows-notifications]').checked === true",
      'Windows notification switch saved notice and checked state',
    );
    await waitForBackupIdle();
    const persistedNotify = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(persistedNotify.backup.notifyWindowsOnFailure, true, 'Windows notification switch persists to settings.json');
    const beforeRefresh = requests.length;
    await clickSelector(cdp, '#legacySurface [data-refresh-backup]');
    await lastRequestAfter('GET /api/oabc/backup/status on refresh', beforeRefresh, 'GET', '/api/oabc/backup/status');
    await waitForExpression(
      cdp,
      "document.querySelector('#legacySurface [data-backup-windows-notifications]').checked === true",
      'status and settings refresh preserve the persisted Windows switch',
    );
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the switch owner password is cleared and never cached');

    // Group 5: the unconfigured/unverified named copy leaves the latter two actions available.
    assert.equal(await evaluateInPage<boolean>(cdp, "(() => { const marker = document.querySelector('#legacySurface [data-backup-marker][data-marker-status=\"present\"]'); const named = document.querySelector('#legacySurface [data-recover-named][data-backup-bot=\"bot_fixture\"]'); const other = document.querySelector('#legacySurface [data-recover-other][data-backup-bot=\"bot_fixture\"]'); const keep = document.querySelector('#legacySurface [data-keep-interrupted][data-backup-bot=\"bot_fixture\"]'); return !!marker && !!named && named.disabled === true && !!other && other.disabled === false && !!keep && keep.disabled === false; })()"), true, 'marker card offers all three choices and disables only the unavailable named copy');

    // Group 5: Keep requires the owner password, clears the real marker and leaves files untouched.
    const keepTarget = await readFile(soulPath, 'utf8');
    await clickSelector(cdp, '#legacySurface [data-keep-interrupted][data-backup-bot="bot_fixture"]');
    await waitForExpression(cdp, "!!document.querySelector('#modalRoot .modal input[type=\"password\"]')", 'keep owner password modal');
    await clickSelector(cdp, '#modalRoot .modal input[type="password"]');
    await typeInto(cdp, '#modalRoot .modal input[type="password"]', ownerPassword);
    const beforeKeep = requests.length;
    await clickModalButton(cdp, 'Confirm');
    const keepRequest = await lastRequestAfter('POST /api/oabc/write/keep', beforeKeep, 'POST', '/api/oabc/write/keep');
    assert.equal(JSON.parse(keepRequest.postData || '{}').localBotId, 'bot_fixture');
    assert.equal(JSON.parse(keepRequest.postData || '{}').currentPassword, ownerPassword);
    assert.equal(keepRequest.status, 200);
    await waitForValue('marker removed', async () => !fs.existsSync(markerPath));
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'keep modal closes');
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-no-markers]')", 'marker notice cleared in UI');
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-recovery-action-notice=\"keep-cleared\"]')", 'keep success notice');
    assert.equal(await readFile(soulPath, 'utf8'), keepTarget, 'Keep leaves the bot file untouched');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the keep modal owner password is cleared and never cached');

    // Group 1 + 4: a destination inside a Git checkout is refused; a valid folder saves.
    const gitCheckout = path.join(homeBase, 'synthetic-git-checkout');
    const gitFolder = path.join(gitCheckout, 'backup-dest');
    await mkdir(path.join(gitCheckout, '.git'), { recursive: true });
    await mkdir(gitFolder, { recursive: true });
    await setControl('#legacySurface [data-backup-time]', '04:05');
    await setControl('#legacySurface [data-backup-folder]', gitFolder);
    await clickSelector(cdp, '#legacySurface [data-backup-settings-password]');
    await typeInto(cdp, '#legacySurface [data-backup-settings-password]', ownerPassword);
    const beforeGitSave = requests.length;
    await clickSelector(cdp, '#legacySurface [data-save-backup-settings]');
    const gitSaveRequest = await lastRequestAfter('POST /api/oabc/backup/settings (Git refusal)', beforeGitSave, 'POST', '/api/oabc/backup/settings');
    assert.equal(gitSaveRequest.status, 409, 'a destination inside a Git checkout is refused');
    assert.equal(JSON.parse(gitSaveRequest.postData || '{}').settings.folder, gitFolder);
    const directGrantResponse = await fetch(baseUrl + '/api/oabc/owner-reauth', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ operation: 'oabc-backup-settings', currentPassword: ownerPassword }),
    });
    assert.equal(directGrantResponse.status, 200, await directGrantResponse.clone().text());
    const directGrant = (await directGrantResponse.json() as { grant: string }).grant;
    assert.equal(JSON.parse(await (await fetch(baseUrl + '/api/oabc/backup/settings', {
      headers: { cookie, 'x-oabc-reauth': directGrant },
    })).text()).folder.state, 'unset', 'the refused folder is not stored');
    await waitForExpression(
      cdp,
      "(() => { const box = document.querySelector('#legacySurface [data-backup-settings-error]'); return !!box && box.textContent.includes('Git checkout'); })()",
      'Git checkout refusal shown in the page',
    );
    await waitForExpression(
      cdp,
      "document.querySelector('#legacySurface [data-backup-settings-password]')?.value === ''",
      'owner password field is cleared after the refused save',
    );
    await setControl('#legacySurface [data-backup-time]', '04:05');
    await setControl('#legacySurface [data-backup-folder]', backupDir);
    await clickSelector(cdp, '#legacySurface [data-backup-settings-password]');
    await typeInto(cdp, '#legacySurface [data-backup-settings-password]', ownerPassword);
    const beforeSave = requests.length;
    await clickSelector(cdp, '#legacySurface [data-save-backup-settings]');
    const saveRequest = await lastRequestAfter('POST /api/oabc/backup/settings', beforeSave, 'POST', '/api/oabc/backup/settings');
    let saveFailureBody = '';
    if (saveRequest.status !== 200) {
      try {
        const info = await cdp.send('Network.getResponseBody', { requestId: saveRequest.requestId }) as { body?: string };
        saveFailureBody = String(info.body || '').slice(0, 800);
      } catch (error) {
        saveFailureBody = String(error);
      }
    }
    assert.equal(saveRequest.status, 200, 'backup settings save succeeds on the owner PC: ' + saveFailureBody);
    const savedBody = JSON.parse(saveRequest.postData || '{}');
    assert.equal(savedBody.currentPassword, ownerPassword, 'the typed owner password is submitted for this action');
    assert.equal(savedBody.settings.time, '04:05');
    assert.equal(savedBody.settings.folder, backupDir);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-settings-notice]')", 'backup settings saved notice');
    await waitForExpression(
      cdp,
      "document.querySelector('#legacySurface [data-backup-settings-password]')?.value === ''",
      'owner password field is cleared after saving',
    );
    const persisted = JSON.parse(await readFile(path.join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(persisted.backup.time, '04:05', 'backup time is saved through the real route');
    assert.equal(path.resolve(persisted.backup.folder).toLowerCase(), path.resolve(backupDir).toLowerCase());
    assert.equal(persisted.backup.enabled, false);
    assert.equal(persisted.backup.cadence, 'daily');
    assert.equal(persisted.backup.retentionDays, 14);
    assert.equal(await evaluateInPage<boolean>(cdp, "!!document.querySelector('#legacySurface [data-backup-status]')"), true);
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the owner password is never cached in storage or a DOM input');

    // Group 2/4: the local bots selector reads /api/oabc/bots and fills the preview bot ID.
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-backup-bots-select] option[value=\"bot_fixture\"]')",
      'local bots selector populated from /api/oabc/bots',
    );
    const localBotSelected = await evaluateInPage<boolean>(cdp, `(() => {
      const sel = document.querySelector('#legacySurface [data-backup-bots-select]');
      const input = document.querySelector('#legacySurface [data-backup-preview-bot]');
      if (!sel || !input) return false;
      const opt = Array.from(sel.options).find((option) => option.value === 'bot_fixture');
      if (!opt || !opt.textContent.includes('Resolved')) return false;
      sel.value = 'bot_fixture';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return input.value === 'bot_fixture';
    })()`);
    assert.equal(localBotSelected, true, 'selecting a resolved local bot fills the preview bot ID');
    await setControl('#legacySurface [data-backup-preview-template]', 'main-coordinator');
    const beforeRulesPreview = requests.length;
    await clickSelector(cdp, '#legacySurface [data-preview-backup-rules]');
    const rulesPreviewRequest = await lastRequestAfter('POST /api/oabc/write/preview (rules)', beforeRulesPreview, 'POST', '/api/oabc/write/preview');
    assert.equal(rulesPreviewRequest.status, 200, 'rules preview succeeds with rulesApply enabled');
    const rulesPreviewBody = JSON.parse(rulesPreviewRequest.postData || '{}');
    assert.equal(rulesPreviewBody.kind, 'rules');
    assert.equal(rulesPreviewBody.templateId, 'main-coordinator');
    // Leaving the preview text field lets the render gate paint the reply.
    await clickSelector(cdp, '#legacySurface [data-backup-preview] .card-head');
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-diff-row]')", 'rules preview row');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-backup-line-diff][data-line-diff-available=\"true\"] [data-line-type]')",
      'rules preview redacted line diff',
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "(() => { const row = document.querySelector('#legacySurface [data-backup-diff-row]'); const diff = document.querySelector('#legacySurface [data-backup-line-diff]'); return !!row && row.textContent.includes('SOUL.md') && !!diff && diff.querySelectorAll('[data-line-type]').length > 0 && !document.querySelector('#legacySurface [data-backup-preview-truncation-note]') && !document.querySelector('#legacySurface [data-backup-line-diff-unavailable]'); })()"), true, 'preview renders a bounded redacted line diff without the old missing-diff disclosures');
    const beforeConfirmWrite = requests.length;
    await clickSelector(cdp, '#legacySurface [data-confirm-backup-write]');
    await fillModalPassword();
    const confirmWriteRequest = await lastRequestAfter('POST /api/oabc/write/confirm (rules)', beforeConfirmWrite, 'POST', '/api/oabc/write/confirm');
    assert.equal(confirmWriteRequest.status, 200, 'rules confirm writes with the owner password');
    const confirmWriteBody = JSON.parse(confirmWriteRequest.postData || '{}');
    assert.equal(confirmWriteBody.currentPassword, ownerPassword);
    assert.equal(confirmWriteBody.binding.kind, 'rules');
    assert.equal(confirmWriteBody.binding.templateId, 'main-coordinator');
    assert.equal(JSON.stringify(confirmWriteBody.selection), JSON.stringify(['SOUL.md']));
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-action-notice=\"done\"]')", 'confirm write done notice');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'confirm write modal closes');
    await waitForStatusRefreshAfter('status refresh after rules confirm', beforeConfirmWrite);
    const writtenSoul = await readFile(soulPath, 'utf8');
    assert.match(writtenSoul, /# FixtureBot/);
    assert.equal(writtenSoul.includes('<!-- oabc:'), false, 'the rules template replaced the draft markers');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the confirm owner password is cleared and never cached');
    await waitForValue('marker cleared after confirm write', async () => !fs.existsSync(markerPath));

    // Group 1 + 2 Medium: manual retry reports the incomplete omission; the status card offers approval and refreshes status.
    const beforeRetryOne = requests.length;
    await clickSelector(cdp, '#legacySurface [data-retry-backup]');
    await fillModalPassword();
    const retryOneRequest = await lastRequestAfter('POST /api/oabc/backup/retry (incomplete omission)', beforeRetryOne, 'POST', '/api/oabc/backup/retry');
    assert.equal(JSON.parse(retryOneRequest.postData || '{}').currentPassword, ownerPassword);
    assert.equal(retryOneRequest.status, 409, 'the unapproved secret omission makes the manual run incomplete');
    await waitForStatusRefreshAfter('status refresh after first retry', beforeRetryOne);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-retry-error]')", 'retry error box');
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-run-details=\"retry-error\"] [data-backup-run-bot]')", 'preserved retry per-bot result');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-backup-run-details=\"retry-error\"] [data-backup-omission][data-omission-reason=\"unapproved-secret\"]')",
      'retry result shows the omission name and reason only',
    );
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-approve-secret][data-approval-target=\"status\"][data-backup-path=\"notes.md\"]:not([disabled])')",
      'status card offers approval for the scheduled omission',
    );
    assert.equal(await evaluateInPage<boolean>(cdp, "!document.documentElement.outerHTML.includes('" + secretValue + "')"), true, 'matched secret values are never rendered');
    const beforeApproval = requests.length;
    await clickSelector(cdp, '#legacySurface [data-approve-secret][data-approval-target="status"][data-backup-path="notes.md"]');
    await fillModalPassword();
    const approvalRequest = await lastRequestAfter('POST /api/oabc/write/secret-approval', beforeApproval, 'POST', '/api/oabc/write/secret-approval');
    assert.equal(approvalRequest.status, 200, 'eligible scheduled omission approval succeeds');
    const approvalBody = JSON.parse(approvalRequest.postData || '{}');
    assert.equal(approvalBody.localBotId, 'bot_fixture');
    assert.equal(approvalBody.path, 'notes.md');
    assert.equal(approvalBody.action, 'approve');
    assert.equal(approvalBody.currentPassword, ownerPassword);
    assert.ok(Array.isArray(approvalBody.lineNumbers) && approvalBody.lineNumbers.includes(2) && approvalBody.lineNumbers.includes(3), JSON.stringify(approvalBody.lineNumbers));
    await lastRequestAfter('GET /api/oabc/backup/status after approval', beforeApproval, 'GET', '/api/oabc/backup/status');
    await waitForBackupIdle();
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-status-approval-notice]')", 'status approval notice');
    await waitForExpression(cdp, "!document.querySelector('#modalRoot .modal')", 'approval modal closes');
    assert.equal(await evaluateInPage<boolean>(cdp, "!document.documentElement.outerHTML.includes('" + secretValue + "')"), true, 'approval never renders the matched secret value');
    // A second manual run succeeds now that the approved secret is packable.
    const beforeRetryTwo = requests.length;
    await clickSelector(cdp, '#legacySurface [data-retry-backup]');
    await fillModalPassword();
    const retryTwoRequest = await lastRequestAfter('POST /api/oabc/backup/retry (approved)', beforeRetryTwo, 'POST', '/api/oabc/backup/retry');
    assert.equal(retryTwoRequest.status, 200, 'the approved secret no longer blocks the manual run');
    await waitForStatusRefreshAfter('status refresh after second retry', beforeRetryTwo);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-retry-notice]')", 'retry success notice');
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-run-details=\"retry-notice\"] [data-backup-run-bot]')", 'retry success per-bot details');

    // Group 5: Restore named copy verifies the checkpoint and writes it back.
    const namedCheckpoint = await makeCheckpoint('checkpoint-named1');
    await addMarkerFor(namedCheckpoint);
    await writeFile(soulPath, 'local edit before named recovery\n', 'utf8');
    await clickSelector(cdp, '#legacySurface [data-refresh-backup]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-recover-named][data-backup-bot=\"bot_fixture\"]:not([disabled])')",
      'verified named checkpoint enables Restore named copy',
    );
    const beforeNamedPreview = requests.length;
    await clickSelector(cdp, '#legacySurface [data-recover-named][data-backup-bot="bot_fixture"]');
    await fillModalPassword();
    const namedPreviewRequest = await lastRequestAfter('POST /api/oabc/write/recover/preview (named)', beforeNamedPreview, 'POST', '/api/oabc/write/recover/preview');
    assert.equal(namedPreviewRequest.status, 200, 'named recovery preview succeeds');
    const namedPreviewBody = JSON.parse(namedPreviewRequest.postData || '{}');
    assert.equal(namedPreviewBody.mode, 'restore-named');
    assert.equal(namedPreviewBody.currentPassword, ownerPassword);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-recovery-preview] [data-backup-diff-row]')", 'named recovery preview diff');
    const beforeNamedConfirm = requests.length;
    await clickSelector(cdp, '#legacySurface [data-confirm-backup-recovery]');
    await fillModalPassword();
    const namedConfirmRequest = await lastRequestAfter('POST /api/oabc/write/recover/confirm (named)', beforeNamedConfirm, 'POST', '/api/oabc/write/recover/confirm');
    assert.equal(namedConfirmRequest.status, 200, 'named recovery confirm succeeds');
    const namedConfirmBody = JSON.parse(namedConfirmRequest.postData || '{}');
    assert.equal(namedConfirmBody.binding.mode, 'restore-named');
    assert.equal(namedConfirmBody.currentPassword, ownerPassword);
    await waitForStatusRefreshAfter('status refresh after named recovery', beforeNamedConfirm);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-recovery-action-notice=\"done\"]')", 'named recovery done notice');
    await waitForValue('named recovery restores SOUL.md', async () => (await readFile(soulPath, 'utf8')) === writtenSoul);
    await waitForValue('named marker removed', async () => !fs.existsSync(markerPath));
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the named recovery owner password is cleared and never cached');

    // Group 5: Choose another verified copy uses the manually entered category and copy ID.
    const alternateSoul = '# Alternate verified copy\nSynthetic alternate content.\n';
    await writeFile(soulPath, alternateSoul, 'utf8');
    const alternatePack = await createBotTouchedPack({
      capability,
      homeRoot: botHome,
      botId: 'bot_fixture',
      botName: 'FixtureBot',
      category: 'daily-bots',
      reason: 'alternate fixture copy',
      backupId: 'packother1',
      createdAt: '2026-12-21T02:00:00.000Z',
      approvals: [],
      files: ['SOUL.md'],
      missingOptional: [],
    });
    assert.equal(alternatePack.ok, true, JSON.stringify(alternatePack));
    await writeFile(soulPath, 'local edit before alternate recovery\n', 'utf8');
    const otherCheckpoint = await makeCheckpoint('checkpoint-other1');
    await addMarkerFor(otherCheckpoint);
    await clickSelector(cdp, '#legacySurface [data-refresh-backup]');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-recover-other][data-backup-bot=\"bot_fixture\"]:not([disabled])')",
      'marker enables Choose another verified copy',
    );
    const beforePacksList = requests.length;
    await clickSelector(cdp, '#legacySurface [data-load-backup-packs][data-backup-bot="bot_fixture"]');
    const packsListRequest = await lastRequestAfter('GET /api/oabc/backup/packs (bot filter)', beforePacksList, 'GET', '/api/oabc/backup/packs?botId=bot_fixture');
    assert.equal(packsListRequest.status, 200, 'verified pack listing succeeds for the marker bot');
    await waitForExpression(
      cdp,
      "!!document.querySelector('#legacySurface [data-backup-packs-select] option[value=\"daily-bots|packother1\"]')",
      'verified pack selector lists the alternate copy',
    );
    const controlsSet = await evaluateInPage<boolean>(cdp, `(() => {
      const select = document.querySelector('#legacySurface [data-backup-marker] [data-backup-packs-select]');
      const marker = select && select.closest('[data-backup-marker]');
      if (!select || !marker) return false;
      const option = Array.from(select.options).find((entry) => entry.value === 'daily-bots|packother1');
      if (!option || !option.textContent.includes('Complete') || !option.textContent.includes('2026-12-21T02:00:00.000Z')) return false;
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const category = marker.querySelector('[data-recovery-category]');
      const copy = marker.querySelector('[data-recovery-backup-id]');
      return !!category && !!copy && category.value === 'daily-bots' && copy.value === 'packother1';
    })()`);
    assert.equal(controlsSet, true, 'the verified pack selector fills the category and copy ID');
    const beforeOtherPreview = requests.length;
    await clickSelector(cdp, '#legacySurface [data-recover-other][data-backup-bot="bot_fixture"]');
    await fillModalPassword();
    const otherPreviewRequest = await lastRequestAfter('POST /api/oabc/write/recover/preview (other)', beforeOtherPreview, 'POST', '/api/oabc/write/recover/preview');
    assert.equal(otherPreviewRequest.status, 200, 'alternate recovery preview succeeds');
    const otherPreviewBody = JSON.parse(otherPreviewRequest.postData || '{}');
    assert.equal(otherPreviewBody.mode, 'restore-other');
    assert.equal(JSON.stringify(otherPreviewBody.source), JSON.stringify({ category: 'daily-bots', backupId: 'packother1' }));
    assert.equal(otherPreviewBody.currentPassword, ownerPassword);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-recovery-preview] [data-backup-diff-row]')", 'alternate recovery preview diff');
    const beforeOtherConfirm = requests.length;
    await clickSelector(cdp, '#legacySurface [data-confirm-backup-recovery]');
    await fillModalPassword();
    const otherConfirmRequest = await lastRequestAfter('POST /api/oabc/write/recover/confirm (other)', beforeOtherConfirm, 'POST', '/api/oabc/write/recover/confirm');
    assert.equal(otherConfirmRequest.status, 200, 'alternate recovery confirm succeeds');
    const otherConfirmBody = JSON.parse(otherConfirmRequest.postData || '{}');
    assert.equal(otherConfirmBody.binding.mode, 'restore-other');
    assert.equal(otherConfirmBody.currentPassword, ownerPassword);
    await waitForStatusRefreshAfter('status refresh after alternate recovery', beforeOtherConfirm);
    await waitForValue('alternate recovery restores SOUL.md', async () => (await readFile(soulPath, 'utf8')) === alternateSoul);
    await waitForExpression(cdp, "!!document.querySelector('#legacySurface [data-backup-recovery-action-notice=\"done\"]')", 'alternate recovery done notice');
    await waitForValue('alternate marker removed', async () => !fs.existsSync(markerPath));
    assert.equal(await evaluateInPage<boolean>(cdp, "!document.documentElement.outerHTML.includes('" + secretValue + "')"), true, 'secret values stay out of the DOM after recovery');
    assert.doesNotMatch(await evaluateInPage<string>(cdp, passwordLeakScan()), new RegExp(ownerPassword), 'the alternate recovery owner password is cleared and never cached');
  } finally {
    (os as unknown as { homedir: () => string }).homedir = originalHomedir;
    botWriteModule.runOabcSwapHelper = originalSwapHelper;
    setOabcFeatureFlags({});
    if (browser) {
      try { await browser.close(); } catch { /* best effort */ }
      activeFlowBrowser = undefined;
      activeFlowChromeChild = undefined;
    }
    if (server) {
      try {
        if (server.listening) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      } catch { /* best effort */ }
      activeFlowServer = undefined;
    }
    await cleanupSuiteTempDir(profileDir).catch(() => undefined);
    await cleanupSuiteTempDir(dataDir).catch(() => undefined);
    await cleanupSuiteTempDir(homeBase).catch(() => undefined);
  }
});

// ---------------------------------------------------------------------------
// Item 412 q3 local-only UI evidence
// ---------------------------------------------------------------------------

test('Thai Home localizes live backup detail and raw unknown/quota status strings', () => {
  const snapshot: any = {
    rev: 2,
    observedAt: '2026-12-22T10:00:00.000Z',
    home: {
      state: 'ready',
      checkedAt: '2026-12-22 10:00',
      needsYou: [],
      quota: [
        { provider: 'default', status: 'unknown', label: 'Ready', detail: '5h — · 7d — · 30d —' },
        { provider: 'OpenAI', status: 'unknown', label: 'High usage', detail: '5h 82% · 7d 60% · 30d —' },
      ],
      bots: [{ id: 'bot_12345678', name: 'Assistant', status: 'working' }],
      backup: { status: 'unknown', detail: 'Local backup status is not exposed by the read-only snapshot.' },
    },
  };
  const thai = ui.buildLiveHomeModel(snapshot, 'th', false);
  const thaiHtml = ui.renderHome(thai);
  assert.match(thaiHtml, /สถานะข้อมูลสำรองในเครื่องไม่ได้แสดงในภาพรวมอ่านอย่างเดียว/);
  assert.doesNotMatch(thaiHtml, /Local backup status is not exposed/);
  assert.doesNotMatch(thaiHtml, />unknown</i);
  assert.match(thaiHtml, /ค่าเริ่มต้น/);
  assert.match(thaiHtml, /พร้อม/);
  assert.match(thaiHtml, /ใช้งานสูง/);
  assert.match(thaiHtml, /5 ชม\. — · 7 วัน — · 30 วัน —/);
  assert.match(thaiHtml, /5 ชม\. 82% · 7 วัน 60% · 30 วัน —/);
  assert.match(thaiHtml, /กำลังทำงาน/);
  assert.doesNotMatch(thaiHtml, /Unknown|High usage|Working/);
  assert.equal(thai.quota[0].status, 'unknown', 'the structured status token stays stable for CSS/tests');

  const english = ui.buildLiveHomeModel(snapshot, 'en', false);
  const englishHtml = ui.renderHome(english);
  assert.match(englishHtml, /Local backup status is not exposed by the read-only snapshot\./);
  assert.match(englishHtml, /Unknown/);
  assert.match(englishHtml, /Ready/);
  assert.match(englishHtml, /High usage/);
  assert.match(englishHtml, /5h — · 7d — · 30d —/);
  assert.match(englishHtml, /Working/);
  assert.equal(/[\u0E00-\u0E7F]/.test(englishHtml), false, 'EN stays free of Thai');
});

test('Help reads the actual app version and renders a localized draft when language is TH', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  runtime.win.OrcaApp.health = { version: '2.0.0' };
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    runtime.page('help');
    const english = runtime.element('oabcComing').innerHTML;
    assert.match(english, /data-help-version>2\.0\.0</);
    assert.match(english, /App version: 2\.0\.0/);
    assert.doesNotMatch(english, /2\.1\.0-demo|\bP2\b/);

    runtime.element('oabcLang').trigger('click');
    const thai = runtime.element('oabcComing').innerHTML;
    assert.match(thai, /data-help-version>2\.0\.0</);
    assert.match(thai, /รายงานปัญหา OABC/);
    assert.match(thai, /เวอร์ชันแอป: 2\.0\.0/);
    assert.match(thai, /หน้า: หน้าหลัก \/ โควตาผู้ให้บริการ/);
    assert.doesNotMatch(thai, /App version:|OABC issue report|2\.1\.0-demo|\bP2\b/);
  } finally {
    runtime.dispose();
  }
});

test('OABC language preference syncs both shells, localStorage and html lang', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  try {
    runtime.win.localStorage.setItem('oabc-lang', 'en');
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.equal(runtime.doc.documentElement.getAttribute('lang'), 'en');
    assert.equal(runtime.element('oabcSurface').getAttribute('data-lang'), 'en');

    runtime.element('oabcLang').trigger('click');
    assert.equal(runtime.doc.documentElement.getAttribute('lang'), 'th');
    assert.equal(runtime.element('oabcSurface').getAttribute('data-lang'), 'th');
    assert.equal(runtime.element('oabcSurface').getAttribute('lang'), 'th');
    assert.equal(runtime.win.localStorage.getItem('oabc-lang'), 'th');
    assert.equal(runtime.win.localStorage.getItem('orca-legacy-lang'), 'th');

    // The legacy toggle updates only orca-legacy-lang; returning to OABC
    // adopts it and writes the shared OABC key back.
    runtime.win.localStorage.setItem('orca-legacy-lang', 'en');
    runtime.element('oabcBackHome').trigger('click');
    assert.equal(runtime.doc.documentElement.getAttribute('lang'), 'en');
    assert.equal(runtime.element('oabcSurface').getAttribute('data-lang'), 'en');
    assert.equal(runtime.win.localStorage.getItem('oabc-lang'), 'en');
    assert.equal(runtime.win.localStorage.getItem('orca-legacy-lang'), 'en');
  } finally {
    runtime.dispose();
  }
});

test('fresh OABC defaults to the same Thai preference as the legacy console and records html lang', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'One'));
  runtime.win.localStorage.values.delete('oabc-lang');
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.equal(runtime.doc.documentElement.getAttribute('lang'), 'th');
    assert.equal(runtime.element('oabcSurface').getAttribute('data-lang'), 'th');
    assert.equal(runtime.win.localStorage.getItem('oabc-lang'), 'th');
    assert.equal(runtime.win.localStorage.getItem('orca-legacy-lang'), 'th');
  } finally {
    runtime.dispose();
  }
});

test('no snapshot is requested while the first-run setup form is visible', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'Setup'));
  runtime.element('shell').classList.add('hidden');
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    assert.deepEqual(runtime.fetchCalls, [], 'an unauthenticated setup screen produces zero snapshot/fixture reads');

    runtime.element('shell').classList.remove('hidden');
    runtime.notifyShellMutation();
    await flushLiveRefresh();
    assert.deepEqual(runtime.fetchCalls, [ui.SNAPSHOT_URL], 'the first authenticated shell starts one live snapshot read');
    assert.match(runtime.element('oabcHome').innerHTML, /Live item Setup/);
  } finally {
    runtime.dispose();
  }
});

test('#home returns from the legacy surface to OABC Home', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'Hash'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    const coming = runtime.element('oabcComing');
    coming.setAttribute('data-action', 'open-legacy');
    coming.setAttribute('data-legacy-tab', 'settings');
    coming.trigger('click');
    assert.equal(runtime.element('legacySurface').classList.contains('hidden'), false, 'legacy surface opens');
    assert.equal(runtime.element('oabcSurface').hidden, true, 'OABC surface hides');
    assert.equal(runtime.win.location.hash, '#legacy-settings');

    runtime.win.location.hash = '#home';
    runtime.dispatch('hashchange');
    assert.equal(runtime.element('legacySurface').classList.contains('hidden'), true, 'legacy surface closes on #home');
    assert.equal(runtime.element('oabcSurface').hidden, false, 'OABC surface returns on #home');
    assert.equal(runtime.win.location.hash, '#home');
  } finally {
    runtime.dispose();
  }
});

test('Backup/Rules handoff keeps focus on the destination and only falls back to #view when it cannot focus', async () => {
  const runtime = createFakeOabcRuntime(liveSnapshotFixture(1, 'Focus'));
  try {
    ui.init(runtime.doc, runtime.win);
    await flushLiveRefresh();
    (runtime.doc as any).querySelector = (selector: string) => selector.indexOf('[data-tab="settings"]') !== -1 ? { click() {} } : null;
    let focusedTarget: any = null;
    const rulesButton: any = {
      matches(selector: string) { return selector.indexOf('button') !== -1; },
      scrollIntoView() {},
      focus() { focusedTarget = rulesButton; runtime.doc.activeElement = rulesButton; },
    };
    (runtime.element('legacySurface') as any).querySelector = (selector: string) => selector === '[data-preview-backup-rules]' ? rulesButton : null;
    const coming = runtime.element('oabcComing');
    coming.setAttribute('data-action', 'open-backup-workspace');
    coming.setAttribute('data-legacy-focus', 'rules');
    coming.trigger('click');
    assert.equal(focusedTarget, rulesButton, 'the Bot Rules destination receives focus');
    assert.equal(runtime.doc.activeElement, rulesButton, 'the focused destination stays active');
    assert.notEqual(fakeActiveElement, runtime.element('view'), 'the generic #view does not steal destination focus');
  } finally {
    runtime.dispose();
  }

  const fallback = createFakeOabcRuntime(liveSnapshotFixture(1, 'Fallback'));
  try {
    ui.init(fallback.doc, fallback.win);
    await flushLiveRefresh();
    (fallback.doc as any).querySelector = (selector: string) => selector.indexOf('[data-tab="settings"]') !== -1 ? { click() {} } : null;
    const disabledRules: any = {
      matches(selector: string) { return selector.indexOf('button') !== -1; },
      scrollIntoView() {},
      focus() { /* a hidden/disabled destination cannot take focus */ },
    };
    (fallback.element('legacySurface') as any).querySelector = (selector: string) => selector === '[data-preview-backup-rules]' ? disabledRules : null;
    const coming = fallback.element('oabcComing');
    coming.setAttribute('data-action', 'open-backup-workspace');
    coming.setAttribute('data-legacy-focus', 'rules');
    coming.trigger('click');
    assert.equal(fakeActiveElement, fallback.element('view'), 'when the destination cannot focus, #view is the fallback');
  } finally {
    fallback.dispose();
  }
});

test('local-only UI wires direct live Backup/Rules entry and keeps online remote UI deferred', () => {
  assert.match(oabcJs, /REMOTE_ACCESS_UI_DEFERRED = true/);
  assert.match(oabcJs, /function legacyFocusSelector\(focus\)/);
  for (const selector of ['[data-backup-workspace]', '[data-backup-settings]', '[data-backup-status]', '[data-backup-preview]', '[data-preview-backup-rules]']) {
    assert.ok(oabcJs.includes(selector), `legacy focus selector ${selector}`);
  }
  assert.match(oabcJs, /data-action="open-backup-workspace"/);
  assert.match(oabcJs, /data-legacy-focus/);
  assert.match(oabcJs, /legacyFocus: 'backup-settings'/);
  assert.match(oabcJs, /legacyFocus: 'restore'/);
  assert.match(oabcJs, /legacyFocus: 'rules'/);
  assert.match(oabcJs, /legacyFocus: 'backup-status'/);
  assert.match(oabcJs, /data-remote-access-deferred-panel hidden/);
  assert.match(oabcJs, /!REMOTE_ACCESS_UI_DEFERRED/);
});

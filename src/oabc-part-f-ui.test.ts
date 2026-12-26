import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const projectRoot = path.resolve(__dirname, '..');
const panelSource = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'settings-panel.js'), 'utf8');
const appSource = fs.readFileSync(path.join(projectRoot, 'public', 'app.js'), 'utf8');
const oabcUi = createRequire(__filename)(path.join(projectRoot, 'public', 'oabc.js')) as any;

function loadPanel(): any {
  const context: any = { console };
  vm.runInNewContext(panelSource, context, { filename: 'settings-panel.js' });
  return context.OrcaSettingsPanel;
}
const panel = loadPanel();

const THAI = /[\u0E00-\u0E7F]/;
const SECRET_VALUE = 'SYNTHETIC_SECRET_8841_NEVER_SHOW';
const OWNER_SECRET = 'Synthetic-Owner-Pass-8841';

function makeApp(lang: 'en' | 'th', backup?: any, options: { canManage?: boolean } = {}): any {
  const canManage = options.canManage !== false;
  return {
    lang,
    isLoopbackDirect: canManage,
    canManage: () => canManage,
    isDesktop: () => false,
    state: {
      settings: {
        optionsPath: 'options.json',
        sundayThresholdsPath: 'thresholds.json',
        sundayLatestReadingPath: 'latest.json',
        coordinatorProvider: 'claude',
        auth: { requirePasswordOnPc: true },
      },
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
          highFiveHour: 50,
        },
      },
      quota: { source: 'orca-cli', fetchedAt: new Date().toISOString(), stale: false, thresholdsLoaded: true, units: [] },
      coordinatorProviders: [],
      devices: [],
    },
    options: { optionsByProvider: { claude: { label: 'Claude', agentIds: ['claude'], models: [{ id: 'opus', efforts: ['high'] }] } }, departments: {} },
    ui: { collapsedDepts: {}, advancedDepts: {}, selectedMode: 'off' },
    auth: { hasPassword: true, isLoopbackDirect: canManage },
    health: {},
    warnings: [],
    deptRecords: [],
    config: { version: 1, hidden: [], overrides: {}, custom: [] },
    devices: () => [],
    formatRelative: () => '5 min ago',
    remoteStatus: () => ({
      mode: 'off', preferredMode: 'off', port: 3000, activeUrl: null, unverifiedDoors: [],
      tailscale: { installed: false, loggedIn: false }, cloudflare: { configured: false },
      options: [
        { mode: 'tailscale-funnel', available: true, active: false, url: null },
        { mode: 'tailscale-serve', available: true, active: false, url: null },
        { mode: 'cloudflare-tunnel', available: false, active: false, url: null },
        { mode: 'off', available: true, active: true, url: null },
      ],
    }),
    backup,
  };
}

function baseBackup(overrides: Record<string, any> = {}): any {
  return {
    loading: false,
    loaded: true,
    settingsLoaded: true,
    statusLoaded: true,
    markersLoaded: true,
    settingsDisabled: false,
    statusDisabled: false,
    restoreDisabled: false,
    rulesDisabled: false,
    retryDisabled: false,
    approvalDisabled: false,
    pcOnly: false,
    settingsError: null,
    statusError: null,
    markersError: null,
    settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: false },
    folder: { state: 'unset', folder: null, warnings: [], reason: '' },
    status: { events: [], latest: null, latestByBot: {}, summary: { total: 0, failed: 0, incomplete: 0, affectedBots: 0 }, windowsNotificationsEnabled: false },
    schedule: { state: 'idle', dueKey: null, lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
    markers: [],
    localBots: [],
    localBotsLoading: false,
    localBotsLoaded: false,
    localBotsDisabled: false,
    localBotsError: null,
    verifiedPacks: [],
    verifiedPacksSkipped: [],
    verifiedPacksLoading: false,
    verifiedPacksLoaded: false,
    verifiedPacksDisabled: false,
    verifiedPacksError: null,
    verifiedPacksFor: null,
    windowsNotifySaving: false,
    windowsNotifyError: null,
    windowsNotifyNotice: null,
    saving: false,
    saveError: null,
    saveDraftFolder: null,
    saveDraft: null,
    saveNotice: null,
    pendingCreate: null,
    previewLoading: false,
    preview: null,
    previewRequest: null,
    previewError: null,
    previewNotice: null,
    actionLoading: false,
    actionError: null,
    actionNotice: null,
    retryLoading: false,
    retryNotice: null,
    retryError: null,
    approvalLoading: false,
    statusApprovalNotice: null,
    statusApprovalError: null,
    recoveryLoading: false,
    recovery: null,
    recoveryRequest: null,
    recoveryError: null,
    recoveryNotice: null,
    recoveryActionLoading: false,
    recoveryActionError: null,
    recoveryActionNotice: null,
    ...overrides,
  };
}

function fakeClosableButton(attrs: Record<string, string | boolean>, closestResult?: any): any {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(attrs)) normalized[key] = value === true ? '' : String(value);
  const button: any = {
    hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(normalized, name),
    getAttribute: (name: string) => (Object.prototype.hasOwnProperty.call(normalized, name) ? normalized[name] : null),
  };
  button.closest = (selector: string) => {
    if (selector === 'button') return button;
    if (closestResult && selector === closestResult.selector) return closestResult.value;
    return null;
  };
  return button;
}

function fakeSettingsForm(values: Record<string, any>): any {
  const errorClasses = new Set<string>(['hidden']);
  const errorBox = {
    textContent: '',
    classList: {
      add(name: string) { errorClasses.add(name); },
      remove(name: string) { errorClasses.delete(name); },
      toggle(name: string, on?: boolean) { if (on === undefined ? !errorClasses.has(name) : on) errorClasses.add(name); else errorClasses.delete(name); },
      contains(name: string) { return errorClasses.has(name); },
    },
  };
  const fields: Record<string, any> = {
    '[data-backup-enabled]': { checked: !!values.enabled },
    '[data-backup-time]': { value: values.time ?? '03:00' },
    '[data-backup-cadence]': { value: values.cadence ?? 'daily' },
    '[data-backup-retention-days]': { value: values.retentionDays ?? '14' },
    '[data-backup-folder]': { value: values.folder ?? '' },
    '[data-backup-settings-password]': { value: values.password ?? '' },
    '[data-backup-settings-error]': errorBox,
  };
  const form: any = {
    isConnected: true,
    closest: (selector: string) => (selector === '[data-backup-settings-form]' ? form : null),
    querySelector: (selector: string) => fields[selector] || null,
    querySelectorAll: (selector: string) => (selector === 'input[type="password"]' ? [fields['[data-backup-settings-password]']] : []),
  };
  return { form, fields, errorBox };
}

function fakePreviewForm(values: Record<string, any>): any {
  const errorBox = { textContent: '', classList: { add() {}, remove() {}, toggle() {} } };
  const fields: Record<string, any> = {
    '[data-backup-preview-bot]': { value: values.localBotId ?? '' },
    '[data-backup-preview-template]': { value: values.templateId ?? '' },
    '[data-backup-preview-category]': { value: values.category ?? 'daily-bots' },
    '[data-backup-preview-backup-id]': { value: values.backupId ?? '' },
    '[data-backup-preview-form-error]': errorBox,
  };
  const form: any = {
    isConnected: true,
    closest: (selector: string) => (selector === '[data-backup-preview-form]' ? form : null),
    querySelector: (selector: string) => fields[selector] || null,
  };
  return { form, fields, errorBox };
}

function createAppSandbox(fetchImpl: (url: string, init: any) => Promise<any>): {
  App: any;
  sandbox: any;
  fetchCalls: Array<{ url: string; init: any; body: any }>;
  storage: { store: Record<string, string> };
} {
  const fetchCalls: Array<{ url: string; init: any; body: any }> = [];
  const store: Record<string, string> = {};
  const storage = {
    store,
    getItem(key: string) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
    setItem(key: string, value: string) { store[key] = String(value); },
    removeItem(key: string) { delete store[key]; },
  };
  const elements: Record<string, any> = {};
  const element = (id: string): any => {
    if (!elements[id]) {
      const classes = new Set<string>(['hidden']);
      elements[id] = {
        id, textContent: '', innerHTML: '', value: '', style: {},
        classList: {
          add(name: string) { classes.add(name); }, remove(name: string) { classes.delete(name); },
          toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); },
          contains(name: string) { return classes.has(name); },
        },
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        addEventListener() {}, removeEventListener() {}, focus() {},
        querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; },
        appendChild() {}, removeChild() {},
      };
    }
    return elements[id];
  };
  const documentElementStub: any = {
    lang: 'th',
    attrs: {} as Record<string, string>,
    setAttribute(name: string, value: string) {
      this.attrs[name] = String(value);
      this[name] = String(value);
    },
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : (this[name] ?? null);
    },
  };
  const documentStub: any = {
    readyState: 'loading',
    addEventListener() {}, removeEventListener() {},
    getElementById(id: string) { return element(id); },
    querySelector() { return null; }, querySelectorAll() { return []; },
    createElement() { return element('created-' + Math.random()); },
    body: { style: {}, appendChild() {}, removeChild() {} },
    documentElement: documentElementStub,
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
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    fetch: async (url: string, init: any) => {
      const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
      fetchCalls.push({ url: String(url), init, body });
      return fetchImpl(String(url), init);
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(appSource, sandbox, { filename: 'app.js' });
  return { App: sandbox.OrcaApp, sandbox, fetchCalls, storage };
}

function jsonResponse(status: number, body: unknown): any {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
  };
}

test('Part F backup copy is complete in EN/TH and never uses Thai in EN', () => {
  const keys = panel.backupCopyKeys as string[];
  assert.ok(keys.length >= 80);
  for (const key of keys) {
    const entry = panel.backupCopy[key];
    assert.equal(typeof entry.en, 'string', `${key} EN`);
    assert.equal(typeof entry.th, 'string', `${key} TH`);
    assert.ok(entry.en.trim().length > 0, `${key} EN nonempty`);
    assert.ok(entry.th.trim().length > 0, `${key} TH nonempty`);
    assert.equal(THAI.test(entry.en), false, `${key} EN must not contain Thai`);
  }
  const enHtml = panel.render(makeApp('en', baseBackup()));
  const thHtml = panel.render(makeApp('th', baseBackup()));
  assert.equal(THAI.test(enHtml), false, 'EN settings panel with backup workspace must be Thai-free');
  assert.ok(THAI.test(thHtml), 'TH settings panel must render Thai backup copy');
});

test('Group 1 backup settings: defaults, fields, folder refusals, warnings and creation confirmation', () => {
  const defaults = baseBackup();
  const defaultHtml = panel.render(makeApp('en', defaults));
  assert.match(defaultHtml, /data-backup-enabled(?![^>]*checked)/);
  assert.match(defaultHtml, /data-backup-time[^>]*value="03:00"/);
  assert.match(defaultHtml, /data-backup-cadence[^>]*>[\s\S]*?<option value="daily" selected>/);
  assert.match(defaultHtml, /data-backup-retention-days[^>]*value="14"/);
  assert.match(defaultHtml, /data-backup-settings-password/);
  assert.match(defaultHtml, /type="password" data-backup-settings-password/);

  const configured = baseBackup({
    settings: { enabled: true, time: '04:30', cadence: 'weekly', retentionDays: 30, folder: 'X:\\Synthetic\\Backup', extraSharedRoots: [] },
    folder: { state: 'ok', folder: 'X:\\Synthetic\\Backup', warnings: ['same-disk'], reason: '' },
  });
  const configuredHtml = panel.render(makeApp('en', configured));
  assert.match(configuredHtml, /data-backup-enabled checked/);
  assert.match(configuredHtml, /data-backup-time[^>]*value="04:30"/);
  assert.match(configuredHtml, /<option value="weekly" selected>/);
  assert.match(configuredHtml, /data-backup-retention-days[^>]*value="30"/);
  assert.match(configuredHtml, /data-backup-folder[^>]*value="X:\\Synthetic\\Backup"/);
  assert.match(configuredHtml, /data-backup-folder-state="ok"/);
  assert.match(configuredHtml, /data-backup-warning="same-disk"/);
  assert.match(configuredHtml, /same disk as the bots/);

  const checkoutRefused = baseBackup({
    settings: { enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\Repo\\backup', extraSharedRoots: [] },
    folder: { state: 'checkout-refused', folder: 'X:\\Synthetic\\Repo\\backup', warnings: [], reason: '' },
    saveError: { code: 'checkout-refused', reason: '', status: 409, warnings: [], locations: [], marker: null },
  });
  for (const lang of ['en', 'th'] as const) {
    const html = panel.render(makeApp(lang, checkoutRefused));
    assert.match(html, /data-backup-folder-state="checkout-refused"/, `${lang} checkout refusal state`);
    assert.match(html, /data-backup-settings-error-box/, `${lang} checkout refusal error`);
    if (lang === 'en') assert.match(html, /always refuses a folder inside a Git checkout/, 'clear refusal text');
    else assert.match(html, /ปฏิเสธโฟลเดอร์ที่อยู่ใน Git checkout/, 'clear Thai refusal text');
  }

  const invalid = baseBackup({
    folder: { state: 'folder-invalid', folder: 'X:\\Synthetic\\Bad', warnings: [], reason: 'protected-scope-overlap' },
  });
  const invalidHtml = panel.render(makeApp('en', invalid));
  assert.match(invalidHtml, /data-backup-folder-state="folder-invalid"/);
  assert.match(invalidHtml, /backup folder is not valid/);

  const pending = baseBackup({
    settings: { enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\NewBackup', extraSharedRoots: [] },
    folder: { state: 'folder-missing', folder: 'X:\\Synthetic\\NewBackup', warnings: [], reason: '' },
    pendingCreate: { folder: 'X:\\Synthetic\\NewBackup', patch: {} },
    saveError: { code: 'folder-missing', reason: '', status: 409, warnings: [], locations: [], marker: null },
  });
  const pendingHtml = panel.render(makeApp('en', pending));
  assert.match(pendingHtml, /data-confirm-backup-create/);
  assert.match(pendingHtml, /Create folder and save/);
  assert.match(pendingHtml, /data-backup-pending-create/);

  const disabled = baseBackup({ settingsDisabled: true, settingsLoaded: false, statusLoaded: false, markersLoaded: false });
  const disabledHtml = panel.render(makeApp('en', disabled));
  assert.match(disabledHtml, /data-backup-feature-disabled/);
  assert.match(disabledHtml, /data-save-backup-settings disabled/);
});

test('Group 1 capability flags stay scoped: one disabled capability does not disable unrelated controls', () => {
  const diffRow = { path: 'SOUL.md', status: 'replace', bytes: 12, sha256: 'a'.repeat(64), before: { kind: 'file', bytes: 10, sha256: 'b'.repeat(64) } };
  const rulesPreview = {
    ok: true, kind: 'rules', binding: { kind: 'rules', localBotId: 'bot_fixture' },
    diff: [diffRow], newer: [], removable: [],
    omissions: [{ path: 'notes.md', folder: null, reason: 'unapproved-secret', lines: [2, 3] }],
  };
  const marker = { status: 'present', botId: 'bot_fixture', fileName: 'bot_fixture.json', checkpointStatus: 'verified', kept: [] };

  // Settings disabled: only settings controls are disabled.
  const settingsOff = baseBackup({ settingsDisabled: true, preview: rulesPreview, previewRequest: { kind: 'rules', localBotId: 'bot_fixture' } });
  const settingsHtml = panel.render(makeApp('en', settingsOff));
  assert.match(settingsHtml, /data-backup-feature-disabled/);
  assert.match(settingsHtml, /data-save-backup-settings disabled/);
  assert.equal(/data-preview-backup-rules[^>]*disabled/.test(settingsHtml), false, 'settings flag never disables rules preview');
  assert.equal(/data-preview-backup-restore[^>]*disabled/.test(settingsHtml), false, 'settings flag never disables restore preview');
  assert.equal(/data-retry-backup[^>]*disabled/.test(settingsHtml), false, 'settings flag never disables retry');
  assert.match(settingsHtml, /data-backup-windows-notifications[^>]*disabled/, 'persisted Windows switch is disabled while the settings route is flagged off');
  assert.equal(/data-approve-secret[^>]*disabled/.test(settingsHtml), false, 'settings flag never disables approval');

  // Rules preview disabled: restore preview, form, and confirm stay available.
  const rulesOff = baseBackup({ rulesDisabled: true, preview: rulesPreview, previewRequest: { kind: 'rules', localBotId: 'bot_fixture' } });
  const rulesHtml = panel.render(makeApp('en', rulesOff));
  assert.match(rulesHtml, /data-backup-rules-disabled/);
  assert.match(rulesHtml, /data-preview-backup-rules disabled/);
  assert.equal(/data-preview-backup-restore[^>]*disabled/.test(rulesHtml), false, 'rules flag never disables restore preview');
  assert.equal(/data-backup-preview-bot[^>]*disabled/.test(rulesHtml), false, 'rules flag alone leaves shared preview input usable');
  assert.equal(/data-approve-secret[^>]*disabled/.test(rulesHtml), false, 'rules flag alone does not disable secret approval');
  assert.match(rulesHtml, /data-confirm-backup-write disabled/, 'rules preview cannot confirm while rulesApply is off');

  // Restore disabled: rules preview stays available; recovery actions are disabled.
  const restoreOff = baseBackup({ restoreDisabled: true, markers: [marker], preview: rulesPreview, previewRequest: { kind: 'rules', localBotId: 'bot_fixture' } });
  const restoreHtml = panel.render(makeApp('en', restoreOff));
  assert.match(restoreHtml, /data-backup-restore-disabled/);
  assert.match(restoreHtml, /data-backup-recovery-disabled/);
  assert.match(restoreHtml, /data-preview-backup-restore disabled/);
  assert.match(restoreHtml, /data-recover-named[^>]*disabled/);
  assert.match(restoreHtml, /data-keep-interrupted[^>]*disabled/);
  assert.match(restoreHtml, /data-recover-other[^>]*disabled/);
  assert.equal(/data-preview-backup-rules[^>]*disabled/.test(restoreHtml), false, 'restore flag never disables rules preview');
  assert.equal(/data-confirm-backup-write[^>]*disabled/.test(restoreHtml), false, 'rules preview stays confirmable when only restore is off');

  // Retry disabled: only the manual retry control is disabled.
  const retryOff = baseBackup({ retryDisabled: true, markers: [marker], preview: rulesPreview, previewRequest: { kind: 'rules', localBotId: 'bot_fixture' } });
  const retryHtml = panel.render(makeApp('en', retryOff));
  assert.match(retryHtml, /data-backup-retry-disabled/);
  assert.match(retryHtml, /data-retry-backup disabled/);
  assert.equal(/data-save-backup-settings[^>]*disabled/.test(retryHtml), false, 'retry flag never disables settings');
  assert.equal(/data-recover-named[^>]*disabled/.test(retryHtml), false, 'retry flag never disables recovery');
  assert.equal(/data-preview-backup-rules[^>]*disabled/.test(retryHtml), false, 'retry flag never disables preview');

  // Approval disabled: only approval buttons are disabled.
  const approvalOff = baseBackup({ approvalDisabled: true, preview: rulesPreview, previewRequest: { kind: 'rules', localBotId: 'bot_fixture' } });
  const approvalHtml = panel.render(makeApp('en', approvalOff));
  assert.match(approvalHtml, /data-backup-approval-disabled/);
  assert.match(approvalHtml, /data-approve-secret[^>]*disabled/);
  assert.equal(/data-confirm-backup-write[^>]*disabled/.test(approvalHtml), false, 'approval flag never disables confirm');
  assert.equal(/data-preview-backup-rules[^>]*disabled/.test(approvalHtml), false, 'approval flag never disables rules preview');
});

test('Group 2 backup status: failures, incomplete runs, omissions, unresolved publication and Windows switch default off', () => {
  const backup = baseBackup({
    status: {
      events: [
        { seq: 1, kind: 'failed', dueKey: '2026-12-20', botId: 'bot_fixture', code: 'pack-failed', at: '2026-12-20T03:00:00.000Z' },
        { seq: 2, kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot_fixture', code: 'pack-partial', at: '2026-12-21T03:00:00.000Z' },
        { seq: 3, kind: 'failed', dueKey: '../../X:\\Synthetic\\Paths\\owner\\secret', botId: 'X:\\Synthetic\\Paths\\owner\\bot', code: 'X:\\Synthetic\\Paths\\owner\\leak', at: 'bad date' },
      ],
      windowsNotificationsEnabled: false,
    },
    schedule: {
      state: 'running',
      dueKey: '2026-12-21',
      lastOutcome: { dueKey: '2026-12-21', code: 'incomplete', at: '2026-12-21T03:00:00.000Z' },
      bots: [{
        botId: 'bot_fixture',
        dueKey: '2026-12-21',
        outcome: 'incomplete',
        code: 'pack-partial',
        reason: 'changed-during-read',
        omissions: [
          { path: 'notes.md', folder: null, reason: 'unapproved-secret', lines: [3, 2, 2], value: SECRET_VALUE, text: `password: ${SECRET_VALUE}` },
          { path: null, folder: 'data', reason: 'name-secret', unrecordable: true, value: SECRET_VALUE },
        ],
        omissionsTruncated: false,
        at: '2026-12-21T03:00:00.000Z',
        lastCompleteDay: '2026-12-19',
      }],
      retention: null,
      unresolvedPublication: {
        category: 'X:\\Synthetic\\Paths\\owner\\backup',
        backupId: 'X:\\Synthetic\\Paths\\owner\\secret-id',
        botId: '/synthetic-absolute/owner/bot',
      },
    },
  });
  const html = panel.render(makeApp('en', backup));
  assert.match(html, /data-backup-summary="failed"/);
  assert.match(html, /data-backup-summary="incomplete"/);
  assert.match(html, /data-event-code="pack-failed"/);
  assert.match(html, /data-event-code="pack-partial"/);
  assert.match(html, /Failed event/);
  assert.match(html, /Incomplete event/);
  assert.match(html, /bot_fixture/);
  assert.match(html, /2026-12-21/);
  assert.match(html, /data-backup-busy/, 'running scheduler shows busy notice');
  assert.match(html, /data-backup-last-outcome="incomplete"/);
  assert.match(html, /data-backup-unresolved-publication/);
  assert.match(html, /Published pack rollback unresolved/);
  assert.match(html, /Category unknown · backup unknown · bot unknown/);
  assert.match(html, /notes\.md/);
  assert.match(html, /line\(s\) 2, 3/);
  assert.match(html, /Secret-like content not approved/);
  assert.match(html, /name-secret|Secret-like file name/);
  assert.match(html, /data-approve-secret data-approval-target="status" data-backup-bot="bot_fixture" data-backup-path="notes\.md" data-backup-lines="2,3"/);
  assert.match(html, /Approve secret lines 2, 3/);
  assert.equal(/data-approve-secret[^>]*data-backup-path="data"/.test(html), false, 'name secret omissions have no approval button');
  assert.equal(html.includes(SECRET_VALUE), false, 'secret values must never be rendered');
  assert.equal(html.includes('X:\\Synthetic\\Paths\\owner'), false, 'hostile raw paths must never be rendered');
  assert.equal(html.includes('/synthetic-absolute/owner'), false, 'hostile absolute paths must never be rendered');
  assert.equal(html.includes('X:\\\\Synthetic'), false);
  // The Windows notification switch is default OFF, read from persisted backup settings.
  const defaultStatus = panel.render(makeApp('en', baseBackup()));
  assert.match(defaultStatus, /data-backup-windows-notifications(?![^>]*checked)/);
  assert.match(defaultStatus, /Default off\. Saved in this PC’s backup settings/);
  assert.match(defaultStatus, /Native Windows toast delivery is not wired yet/);

  const windowsOn = baseBackup({
    settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: true },
    status: { events: [], windowsNotificationsEnabled: true },
  });
  assert.match(panel.render(makeApp('en', windowsOn)), /data-backup-windows-notifications checked/);

  const clear = baseBackup({
    status: { events: [], windowsNotificationsEnabled: false },
    schedule: { state: 'idle', dueKey: null, lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
  });
  const clearHtml = panel.render(makeApp('en', clear));
  assert.match(clearHtml, /data-backup-summary="clear"/);
  assert.match(clearHtml, /No failed or incomplete backups/);

  const retryUnresolved = baseBackup({
    retryError: {
      code: 'busy', reason: 'publish-unresolved', status: 409, warnings: [], locations: [], marker: null,
      unresolvedPublication: { category: 'X:\\Synthetic\\Paths\\secret', backupId: 'X:\\Synthetic\\Paths\\pack', botId: '/synthetic-absolute/bot' },
      dueKey: '2026-12-21', at: '2026-12-21T03:00:00.000Z',
      bots: [{
        botId: 'bot_fixture', dueKey: '2026-12-21', outcome: 'incomplete', code: 'pack-partial',
        reason: 'changed-during-read', omissions: [], omissionsTruncated: true, at: '2026-12-21T03:00:00.000Z',
      }],
      retention: {
        cleanerCode: 'ok', cleanerReason: null, cleanerDeletedCount: 2, cleanerKeptCount: 5,
        pruneCode: 'ok', pruneReason: null, pruneDeletedCount: 1,
        pruneDeleted: [{ category: 'daily-bots', backupId: 'pack_fixture1', botId: 'bot_fixture' }],
        pruneSkipped: [], pruneFailed: null,
      },
    },
  });
  const retryHtml = panel.render(makeApp('en', retryUnresolved));
  assert.match(retryHtml, /data-backup-retry-error/);
  assert.match(retryHtml, /Published pack rollback unresolved|lock loss stopped its rollback/);
  assert.match(retryHtml, /Category unknown · backup unknown · bot unknown/);
  assert.match(retryHtml, /data-backup-run-details="retry-error"/);
  assert.match(retryHtml, /data-backup-run-bots/);
  assert.match(retryHtml, /data-bot-outcome="incomplete"/);
  assert.match(retryHtml, /data-backup-omissions-truncated/);
  assert.match(retryHtml, /omission list was truncated by the server/);
  assert.match(retryHtml, /data-backup-retention/);
  assert.match(retryHtml, /Kept-version cleanup: ok · removed 2, kept 5/);
  assert.match(retryHtml, /daily-bots · pack_fixture1 · bot bot_fixture/);
  assert.equal(retryHtml.includes('X:\\Synthetic\\Paths'), false, 'retry unresolved identifiers and reasons never leak raw paths');
  assert.equal(retryHtml.includes('/synthetic-absolute'), false);

  const retrySafe = baseBackup({
    retryNotice: {
      code: 'backup-ok', dueKey: '2026-12-21', at: '2026-12-21T03:00:00.000Z',
      bots: [
        { botId: 'bot_fixture', dueKey: '2026-12-21', outcome: 'ok', code: 'backup-ok', reason: null, omissions: [], omissionsTruncated: false, at: '2026-12-21T03:00:00.000Z' },
        { botId: '', dueKey: '2026-12-21', outcome: 'skipped', code: 'backup-skipped', reason: 'X:\\Synthetic\\Paths\\owner', omissions: [], omissionsTruncated: false, at: 'bad date' },
      ],
      retention: {
        cleanerCode: 'ok', cleanerReason: null, cleanerDeletedCount: 2, cleanerKeptCount: 5,
        pruneCode: 'ok', pruneReason: null, pruneDeletedCount: 1,
        pruneDeleted: [
          { category: 'daily-bots', backupId: 'pack_fixture1', botId: 'X:\\Synthetic\\Paths\\owner\\bot' },
          { category: 'X:\\Synthetic\\Paths\\owner', backupId: 'bad\\id', botId: '/synthetic-absolute/bot' },
        ],
        pruneSkipped: [{ category: 'daily-bots', backupId: 'pack_fixture2', reason: 'busy' }],
        pruneFailed: { category: 'pre-change', backupId: 'pack_fixture3', reason: 'lock-lost' },
      },
    },
  });
  const retrySafeHtml = panel.render(makeApp('en', retrySafe));
  assert.match(retrySafeHtml, /data-backup-retry-notice/);
  assert.match(retrySafeHtml, /data-backup-run-details="retry-notice"/);
  assert.match(retrySafeHtml, /data-backup-run-bots/);
  assert.match(retrySafeHtml, /daily-bots · pack_fixture1/);
  assert.match(retrySafeHtml, /Skipped backup packs/);
  assert.match(retrySafeHtml, /daily-bots · pack_fixture2 · busy/);
  assert.match(retrySafeHtml, /Retention check failed: pre-change · pack_fixture3 · lock-lost/);
  assert.equal(retrySafeHtml.includes('X:\\Synthetic\\Paths'), false, 'retry success details never leak raw paths');
  assert.equal(retrySafeHtml.includes('/synthetic-absolute'), false);
  assert.match(retrySafeHtml, /Run backup now<\/button>/);

  // Zero displayable omission rows still show the server truncation warning.
  const truncatedOnly = baseBackup({
    schedule: {
      state: 'idle', dueKey: '2026-12-21', lastOutcome: null,
      bots: [{
        botId: 'bot_fixture', dueKey: '2026-12-21', outcome: 'incomplete', code: 'pack-partial',
        reason: 'changed-during-read', omissions: [], omissionsTruncated: true,
        at: '2026-12-21T03:00:00.000Z', lastCompleteDay: null,
      }],
      retention: null, unresolvedPublication: null,
    },
  });
  const truncatedHtml = panel.render(makeApp('en', truncatedOnly));
  assert.match(truncatedHtml, /data-backup-omissions-truncated/);
  assert.match(truncatedHtml, /omission list was truncated by the server/);
  assert.equal(truncatedHtml.includes('data-backup-no-omissions'), false, 'a truncated empty list is never reported as complete/empty');

  // Status approval feedback is rendered in the status card.
  const statusApproval = baseBackup({
    statusApprovalNotice: { code: 'secret-approved', path: 'secret-notes.md', lineNumbers: [2, 3] },
    statusApprovalError: { code: 'busy', reason: '', status: 409, warnings: [], locations: [], marker: null },
  });
  const statusApprovalHtml = panel.render(makeApp('en', statusApproval));
  assert.match(statusApprovalHtml, /data-backup-status-approval-notice/);
  assert.match(statusApprovalHtml, /Secret exception approved for secret-notes\.md line\(s\) 2, 3/);
  assert.match(statusApprovalHtml, /data-backup-status-approval-error/);
  assert.match(statusApprovalHtml, /backup or write is running/);

  // OABC client notification preference defaults stay OFF.
  const oabcDefault = oabcUi.renderReadOnlyPage('settings', 'en', undefined, undefined, undefined, undefined, {
    settings: { category: 'notifications' },
  });
  assert.equal(/data-settings-notification="backupFailure"[^>]*checked/.test(oabcDefault), false, 'backupFailure notification default is OFF');
  assert.equal(/data-settings-notification="windowsNotifications"[^>]*checked/.test(oabcDefault), false, 'OABC Windows notification switch default is OFF');
  assert.match(oabcDefault, /data-settings-notification="windowsNotifications"/);
  assert.match(oabcDefault, /Default: off/);
  assert.match(oabcDefault, /Backup failure alerts and Windows notifications default off; the verified quota stop remains on\./);
  assert.equal(oabcDefault.includes('All notification switches default off'), false, 'OABC copy no longer claims every switch defaults off');
  const oabcDefaultTh = oabcUi.renderReadOnlyPage('settings', 'th', undefined, undefined, undefined, undefined, {
    settings: { category: 'notifications' },
  });
  assert.match(oabcDefaultTh, /การหยุดเมื่อยืนยันโควตายังเปิดอยู่/);
  assert.equal(oabcDefaultTh.includes('ค่าเริ่มต้นปิดทุกการแจ้งเตือน'), false, 'Thai OABC copy matches the truthful default');
});

test('Group 3 preview diff: matched secret lines stay hidden, omissions show only safe names and lines, eligible approval button appears', () => {
  const previewRaw = {
    ok: true,
    kind: 'restore',
    binding: { kind: 'restore', localBotId: 'bot_fixture', physicalHome: 'X:\\Synthetic\\Paths\\Owner\\home', packDigest: 'a'.repeat(64) },
    diff: [
      {
        path: 'SOUL.md', status: 'replace', bytes: 123, sha256: 'a'.repeat(64),
        before: { kind: 'file', bytes: 100, sha256: 'b'.repeat(64), identity: 'X:\\Synthetic\\Paths\\Owner' },
        secretText: SECRET_VALUE, content: `password: ${SECRET_VALUE}`, lines: [{ number: 2, text: SECRET_VALUE }], approved: true,
        lineDiff: {
          available: true, truncated: false, redactedLines: 1,
          hunks: [{
            oldStart: 1, oldLines: 3, newStart: 1, newLines: 3,
            lines: [
              { type: 'context', oldLine: 1, newLine: 1, text: 'header' },
              { type: 'remove', oldLine: 2, newLine: null, redacted: true, text: SECRET_VALUE },
              { type: 'add', oldLine: null, newLine: 2, redacted: true, text: SECRET_VALUE },
              { type: 'context', oldLine: 3, newLine: 3, text: 'footer <tag> & "quote"' },
              { type: 'add', oldLine: null, newLine: 4, text: 'tail', textTruncated: true },
            ],
          }],
        },
      },
      {
        path: 'notes.md', status: 'create', bytes: 10, sha256: 'c'.repeat(64), before: { kind: 'absent' },
        lineDiff: { available: false, reason: 'binary', hunks: [], truncated: false, redactedLines: 0 },
      },
      {
        path: 'old.md', status: 'remove', bytes: 0, sha256: null, before: { kind: 'file', bytes: 2, sha256: 'd'.repeat(64) },
        lineDiff: {
          available: true, truncated: false, redactedLines: 0,
          hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: [{ type: 'remove', oldLine: 1, newLine: null, text: 'old line' }] }],
        },
      },
    ],
    newer: ['SOUL.md'],
    diffTruncated: true,
    omissionsTruncated: false,
    manifestTruncated: false,
    removable: [{ path: 'old.md', expected: { kind: 'file' } }],
    omissions: [
      { path: 'notes.md', folder: null, reason: 'unapproved-secret', lines: [2, 3], secretText: `password: ${SECRET_VALUE}`, value: SECRET_VALUE, approved: true },
      { path: null, folder: 'data', reason: 'name-secret', unrecordable: true, value: SECRET_VALUE },
      { path: 'bad\\path.md', folder: null, reason: 'binary', value: SECRET_VALUE },
    ],
    secretFindings: [{ kind: 'text', path: 'notes.md', lines: [2, 3], approved: true, value: SECRET_VALUE }],
  };
  const normalized = panel.normalizeBackupPreviewReply(previewRaw);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.canConfirm, true);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'binding'), false, 'normalized preview drops raw binding');
  const normalizedJson = JSON.stringify(normalized);
  assert.equal(normalizedJson.includes('X:\\\\Synthetic'), false);
  assert.equal(normalizedJson.includes(SECRET_VALUE), false);
  assert.equal(JSON.stringify(normalized.diff.map((entry: any) => entry.path)), JSON.stringify(['SOUL.md', 'notes.md', 'old.md']));
  assert.equal(normalized.omissions.length, 3);
  assert.equal(normalized.omissions[2].path, null, 'unsafe omission path is dropped');
  assert.equal(normalized.diff[0].lineDiff.available, true);
  assert.equal(normalized.diff[0].lineDiff.redactedLines, 1);
  assert.equal(normalized.diff[0].lineDiff.hunks[0].lines[0].text, 'header');
  assert.equal(normalized.diff[0].lineDiff.hunks[0].lines[1].redacted, true);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.diff[0].lineDiff.hunks[0].lines[1], 'text'), false, 'redacted line text is dropped at normalization');
  assert.equal(Object.prototype.hasOwnProperty.call(normalized.diff[0].lineDiff.hunks[0].lines[2], 'text'), false, 'add redacted line text is dropped at normalization');
  assert.equal(normalized.diff.length, 3);
  assert.equal(normalized.diffTruncated, true);
  assert.equal(normalized.diff[1].lineDiff.available, false);
  assert.equal(normalized.diff[1].lineDiff.reason, 'binary');
  assert.equal(normalizedJson.includes(SECRET_VALUE), false, 'redacted line text is never kept in normalized state');
  assert.equal(panel.normalizeLineDiff({ available: true, hunks: [], truncated: false, redactedLines: 0 }).available, true);
  assert.equal(panel.normalizeLineDiff({ available: false, reason: 'X:\\Synthetic\\Paths' }).reason, 'unknown');

  const backup = baseBackup({
    preview: previewRaw,
    previewRequest: { kind: 'restore', localBotId: 'bot_fixture' },
  });
  const html = panel.render(makeApp('en', backup));
  assert.match(html, /data-backup-diff/);
  assert.match(html, /data-backup-diff-row data-diff-status="replace"/);
  assert.match(html, /<code>SOUL.md<\/code>/);
  assert.match(html, /<code>notes\.md<\/code>/);
  assert.match(html, /data-backup-newer/);
  assert.match(html, /data-backup-omissions/);
  assert.match(html, /data-backup-approval-notice|data-approve-secret/);
  assert.match(html, /data-approve-secret/);
  assert.match(html, /data-backup-path="notes\.md"/);
  assert.match(html, /data-backup-lines="2,3"/);
  assert.match(html, /Approve secret lines 2, 3/);
  assert.match(html, /notes\.md/);
  assert.match(html, /line\(s\) 2, 3/);
  assert.match(html, /Secret-like file name \(cannot be approved\)/);
  assert.equal(/data-approve-secret[^>]*data-backup-path="data"/.test(html), false, 'name matches have no approval button');
  assert.match(html, /data-confirm-backup-write/);
  assert.equal(/data-confirm-backup-write[^>]*disabled/.test(html), false, 'confirm is offered with a live preview binding');
  assert.match(html, /Matched secret values are never displayed or stored/);
  assert.match(html, /File-level change summary/);
  assert.match(html, /data-backup-diff-truncated/);
  assert.match(html, /The preview diff was truncated by the server/);
  assert.match(html, /data-backup-line-diff data-line-diff-available="true"/);
  assert.match(html, /data-line-diff-hunk/);
  assert.match(html, /data-line-type="context"/);
  assert.match(html, /data-line-type="add"/);
  assert.match(html, /data-line-type="remove"/);
  assert.match(html, /data-line-redacted="true"/);
  assert.match(html, /\[redacted line hidden\]/);
  assert.match(html, /data-backup-line-diff-redacted-count/);
  assert.match(html, /1 redacted line\(s\) hidden from this diff\./);
  assert.match(html, /data-line-text-truncated/);
  assert.match(html, /footer &lt;tag&gt; &amp; &quot;quote&quot;/);
  assert.match(html, /data-backup-line-diff-unavailable="binary"/);
  assert.match(html, /Binary or non-text file — no line diff\./);
  assert.match(html, /data-backup-preview-bounded-note/);
  assert.match(html, /Line diffs and omission lists are bounded/);
  assert.match(html, /data-backup-line-diff-note/);
  assert.equal(/data-backup-preview-truncation-note/.test(html), false, 'old missing-truncation-flag disclosure is removed');
  assert.equal(/data-backup-line-diff-unavailable="unknown"/.test(html), false, 'entries with line diffs are not shown as unavailable');
  assert.equal(html.includes(SECRET_VALUE), false, 'matched secret values must never be rendered');
  assert.equal(html.includes('password:'), false, 'matched secret lines must be completely hidden');
  assert.equal(html.includes('X:\\Synthetic\\Paths'), false, 'raw physicalHome/binding paths are never rendered');
  assert.equal(html.includes('Synthetic'), false, 'hostile fixture path segment is never rendered');

  const emptyTruncated = baseBackup({
    preview: { ...previewRaw, diff: [], omissions: [], omissionsTruncated: true, manifestTruncated: true },
    previewRequest: { kind: 'rules', localBotId: 'bot_fixture' },
  });
  const emptyTruncatedHtml = panel.render(makeApp('en', emptyTruncated));
  assert.match(emptyTruncatedHtml, /data-backup-omissions-truncated/);
  assert.match(emptyTruncatedHtml, /data-backup-manifest-truncated/);
  assert.equal(emptyTruncatedHtml.includes('data-backup-no-omissions'), false, 'zero displayable rows with truncation never claim no omissions');

  // Reason labels for unavailable line diffs are bilingual.
  const limited = baseBackup({
    preview: {
      ...previewRaw,
      diffTruncated: true,
      diff: [{
        path: 'big.md', status: 'replace', bytes: 50, sha256: 'e'.repeat(64), before: { kind: 'file', bytes: 10, sha256: 'f'.repeat(64) },
        lineDiff: { available: false, reason: 'limit', hunks: [], truncated: true, redactedLines: 0 },
      }],
    },
    previewRequest: { kind: 'rules', localBotId: 'bot_fixture' },
  });
  assert.match(panel.render(makeApp('en', limited)), /Line diff limit reached/);
  assert.match(panel.render(makeApp('th', limited)), /ถึงขีดจำกัด diff แบบบรรทัด/);

  // A preview without a binding cannot be confirmed.
  const noBinding = baseBackup({ preview: { ...previewRaw, binding: null } });
  assert.match(panel.render(makeApp('en', noBinding)), /data-confirm-backup-write disabled/);

  // Stale/busy preview errors stay clear and bilingual.
  const stale = baseBackup({ previewError: { code: 'STALE_PREVIEW', reason: '', status: 409, warnings: [], locations: [], marker: null } });
  assert.match(panel.render(makeApp('en', stale)), /preview changed\. Review the fresh diff/);
  assert.match(panel.render(makeApp('th', stale)), /ตัวอย่างการเปลี่ยนแปลงเปลี่ยนไปแล้ว/);
  const busy = baseBackup({ previewError: { code: 'busy', reason: '', status: 409, warnings: [], locations: [], marker: null } });
  assert.match(panel.render(makeApp('en', busy)), /backup or write is running/);

  // New 409 preview refusals are mapped in EN/TH.
  const unsafe = baseBackup({ previewError: { code: 'unsafe-label', reason: '', status: 409, warnings: [], locations: [], marker: null } });
  const unsafeEn = panel.render(makeApp('en', unsafe));
  assert.match(unsafeEn, /data-backup-preview-error/);
  assert.match(unsafeEn, /looks like secret material, so nothing was changed/);
  const unsafeTh = panel.render(makeApp('th', unsafe));
  assert.match(unsafeTh, /ดูเหมือนข้อมูลลับ/);
  assert.equal(THAI.test(unsafeEn), false, 'EN unsafe-label refusal is Thai-free');
  const soulChanged = baseBackup({ previewError: { code: 'soul-changed', reason: '', status: 409, warnings: [], locations: [], marker: null } });
  const soulEn = panel.render(makeApp('en', soulChanged));
  assert.match(soulEn, /SOUL\.md changed while the preview was being prepared/);
  assert.match(panel.render(makeApp('th', soulChanged)), /SOUL\.md เปลี่ยนไประหว่างเตรียมตัวอย่าง/);
  assert.equal(THAI.test(soulEn), false, 'EN soul-changed refusal is Thai-free');
});

test('Group 4 preview card and form interactions call the routes, clear the owner password and never persist it', async () => {
  // Settings form submission: password is sent once and cleared before the reply.
  const captured: any[] = [];
  let resolveSave: (value: any) => void = () => {};
  const fakeApp: any = makeApp('en', baseBackup({ settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\Backup', extraSharedRoots: [] } }));
  fakeApp.saveBackupSettings = (patch: any, password: string, options: any) => {
    captured.push({ patch, password, options });
    return new Promise((resolve) => { resolveSave = resolve; });
  };
  fakeApp.modal = () => Promise.resolve(null);
  const root: any = {};
  panel.bind(root, fakeApp);
  const { form, fields, errorBox } = fakeSettingsForm({
    enabled: true, time: '04:15', cadence: 'weekly', retentionDays: '21', folder: 'X:\\Synthetic\\Backup', password: OWNER_SECRET,
  });
  let prevented = false;
  root.onsubmit({ target: form, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(fields['[data-backup-settings-password]'].value, '', 'owner password is cleared from the DOM immediately');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].password, OWNER_SECRET);
  assert.equal(JSON.stringify(captured[0].patch), JSON.stringify({ enabled: true, time: '04:15', cadence: 'weekly', retentionDays: 21, folder: 'X:\\Synthetic\\Backup' }));
  assert.equal(captured[0].options.confirmCreate, false);
  assert.equal(JSON.stringify(fakeApp.backup).includes(OWNER_SECRET), false, 'owner password is never stored in app backup state');
  resolveSave({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errorBox.textContent, '');

  // Empty password fails closed with no request.
  captured.length = 0;
  const emptyPw = fakeSettingsForm({ enabled: false, time: '03:00', cadence: 'daily', retentionDays: '14', folder: '', password: '' });
  root.onsubmit({ target: emptyPw.form, preventDefault() {} });
  assert.equal(captured.length, 0, 'empty owner password sends nothing');
  assert.match(emptyPw.errorBox.textContent, /Enter the owner password/);

  // Folder creation confirmation sends confirmCreate true.
  const createForm = fakeSettingsForm({ enabled: true, time: '03:00', cadence: 'daily', retentionDays: '14', folder: 'X:\\Synthetic\\New', password: OWNER_SECRET });
  const createButton = fakeClosableButton({ 'data-confirm-backup-create': true }, { selector: '[data-backup-settings-form]', value: createForm.form });
  root.onclick({ target: createButton });
  assert.equal(createForm.fields['[data-backup-settings-password]'].value, '');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].options.confirmCreate, true);
  assert.equal(captured[0].patch.enabled, true);
  resolveSave({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));

  // Preview button sends the typed local bot id and category/backup id; no password needed.
  const previewCalls: any[] = [];
  fakeApp.previewBackupWrite = (payload: any) => { previewCalls.push(payload); return Promise.resolve({ ok: true }); };
  fakeApp.backup.previewForm = null;
  const previewForm = fakePreviewForm({ localBotId: 'bot_fixture', category: 'pre-change', backupId: 'pack_fixture1' });
  const previewButton = fakeClosableButton({ 'data-preview-backup-restore': true }, { selector: '[data-backup-preview-form]', value: previewForm.form });
  root.onclick({ target: previewButton });
  assert.equal(previewCalls.length, 1);
  assert.equal(JSON.stringify(previewCalls[0]), JSON.stringify({ kind: 'restore', localBotId: 'bot_fixture', pack: { category: 'pre-change', backupId: 'pack_fixture1' } }));
  assert.equal(JSON.stringify(fakeApp.backup.previewForm), JSON.stringify({ localBotId: 'bot_fixture', category: 'pre-change', backupId: 'pack_fixture1' }));

  // Owner confirmation modal: item 363's clearPasswords clears the modal field.
  let modalOptions: any = null;
  let modalResolve: (value: any) => void = () => {};
  const approvalCalls: any[] = [];
  const modalApp: any = makeApp('en', baseBackup({
    preview: { ok: true, kind: 'restore', binding: { kind: 'restore' }, diff: [{ path: 'notes.md', status: 'replace', bytes: 1, sha256: 'a'.repeat(64), before: { kind: 'file', bytes: 1, sha256: 'b'.repeat(64) } }], omissions: [] },
    previewRequest: { kind: 'restore', localBotId: 'bot_fixture' },
  }));
  modalApp.modal = (options: any) => { modalOptions = options; return new Promise((resolve) => { modalResolve = resolve; }); };
  modalApp.setSecretApproval = (request: any, password: string, options: any) => {
    approvalCalls.push({ request, password, options });
    return Promise.resolve({ ok: true });
  };
  modalApp.loadBackup = () => Promise.resolve(modalApp.backup);
  const modalRoot: any = {};
  panel.bind(modalRoot, modalApp);
  const approveButton = fakeClosableButton({
    'data-approve-secret': true, 'data-backup-bot': 'bot_fixture', 'data-backup-path': 'notes.md', 'data-backup-lines': '2,3',
  });
  modalRoot.onclick({ target: approveButton });
  assert.ok(modalOptions, 'owner password modal opens before approval');
  const modalInput = { value: OWNER_SECRET, focused: 0, focus() { this.focused += 1; } };
  const modalError = { textContent: '', classes: new Set<string>(['hidden']), classList: { add() {}, remove() {} } };
  const modalDialog = {
    querySelector: (selector: string) => {
      if (selector.startsWith('#backup-owner-password-')) return modalInput;
      if (selector === '[data-backup-owner-password-error]') return modalError;
      return null;
    },
    querySelectorAll: (selector: string) => (selector === 'input[type="password"]' ? [modalInput] : []),
  };
  // Empty password keeps the modal open with an inline error.
  modalInput.value = '';
  assert.equal(modalOptions.beforeClose('ok', modalDialog), false);
  assert.match(modalError.textContent, /Enter the current owner password/);
  // Valid password is returned once and cleared from the DOM.
  modalInput.value = OWNER_SECRET;
  assert.equal(modalOptions.beforeClose('ok', modalDialog), OWNER_SECRET);
  assert.equal(modalInput.value, '', 'modal password is cleared by the shared clearPasswords mechanism');
  modalResolve(OWNER_SECRET);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.stringify(approvalCalls), JSON.stringify([{
    request: { localBotId: 'bot_fixture', path: 'notes.md', lineNumbers: [2, 3], action: 'approve' },
    password: OWNER_SECRET,
    options: { target: 'preview' },
  }]));
  assert.equal(JSON.stringify(modalApp.backup).includes(OWNER_SECRET), false, 'modal password is never persisted');

  // A status-card omission passes the status target so the app refreshes status.
  const statusApproveButton = fakeClosableButton({
    'data-approve-secret': true, 'data-approval-target': 'status',
    'data-backup-bot': 'bot_fixture', 'data-backup-path': 'notes.md', 'data-backup-lines': '2,3',
  });
  modalRoot.onclick({ target: statusApproveButton });
  modalInput.value = OWNER_SECRET;
  assert.equal(modalOptions.beforeClose('ok', modalDialog), OWNER_SECRET);
  modalResolve(OWNER_SECRET);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(approvalCalls.length, 2);
  assert.equal(JSON.stringify(approvalCalls[1].options), JSON.stringify({ target: 'status' }));
  assert.equal(approvalCalls[1].request.path, 'notes.md');

  // App API layer: settings save, folder-missing pending creation, password never stored.
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const sandbox = createAppSandbox(async (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (url === '/api/oabc/backup/settings' && method === 'POST') {
      if (body && body.confirmCreate === true) {
        return jsonResponse(200, {
          ok: true,
          settings: { enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\Backup', extraSharedRoots: [] },
          folder: { state: 'ok', folder: 'X:\\Synthetic\\Backup', warnings: [] },
        });
      }
      return jsonResponse(409, { ok: false, code: 'folder-missing', error: 'the backup folder does not exist' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  const first = await sandbox.App.saveBackupSettings({ enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\Backup' }, OWNER_SECRET);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'folder-missing');
  assert.equal(sandbox.App.backup.pendingCreate.folder, 'X:\\Synthetic\\Backup');
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false);
  assert.equal(JSON.stringify(sandbox.storage.store).includes(OWNER_SECRET), false);
  assert.equal(calls[0].body.settings.currentPassword, undefined, 'password only travels as the top-level currentPassword field');
  assert.equal(calls[0].body.currentPassword, OWNER_SECRET);
  assert.equal(JSON.stringify(calls[0].body.settings).includes(OWNER_SECRET), false);
  const second = await sandbox.App.saveBackupSettings({ enabled: true, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\Backup' }, OWNER_SECRET, { confirmCreate: true });
  assert.equal(second.ok, true);
  assert.equal(calls[1].body.confirmCreate, true);
  assert.equal(calls[1].body.currentPassword, OWNER_SECRET);
  assert.equal(sandbox.App.backup.pendingCreate, null);
  assert.equal(sandbox.App.backup.folder.state, 'ok');
});

test('Group 4/5 app API load and interrupted recovery shape stay safe', async () => {
  const sandbox = createAppSandbox(async (url, init) => {
    const method = (init && init.method) || 'GET';
    if (url === '/api/oabc/backup/settings') {
      return jsonResponse(200, {
        ok: true,
        settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: false },
        folder: { state: 'unset', folder: null, warnings: [] },
      });
    }
    if (url === '/api/oabc/backup/status') {
      return jsonResponse(200, {
        ok: true,
        status: {
          events: [{ seq: 1, kind: 'failed', dueKey: '2026-12-21', botId: 'X:\\Synthetic\\Paths\\owner\\bot', code: 'X:\\Synthetic\\Paths\\owner\\code', at: 'not-a-date' }],
          windowsNotificationsEnabled: false,
        },
        schedule: { state: 'idle', dueKey: null, lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
      });
    }
    if (url === '/api/oabc/write/interrupted') {
      return jsonResponse(200, {
        ok: true,
        markers: [{
          status: 'unreadable', botId: 'bot_fixture', fileName: 'bot_fixture.json', checkpointStatus: 'unknown', kept: [],
        }],
      });
    }
    if (url === '/api/oabc/write/keep' && method === 'POST') {
      return jsonResponse(200, { ok: true, code: 'done', marker: null, text: 'ok' });
    }
    if (url === '/api/oabc/backup/retry' && method === 'POST') {
      return jsonResponse(409, {
        ok: false, code: 'busy', reason: 'publish-unresolved', error: 'A backup or write is running.',
        unresolvedPublication: { category: 'daily-bots', backupId: 'pack_fixture1', botId: 'bot_fixture' },
        dueKey: '2026-12-21', at: '2026-12-21T03:00:00.000Z',
        bots: [{
          botId: 'bot_fixture', dueKey: '2026-12-21', outcome: 'incomplete', code: 'pack-partial',
          reason: 'changed-during-read', at: '2026-12-21T03:00:00.000Z', omissionsTruncated: false,
          omissions: [{ path: 'secret-notes.md', folder: null, reason: 'unapproved-secret', lines: [2, 3], value: SECRET_VALUE }],
        }],
        retention: {
          cleanerCode: 'ok', cleanerReason: null, cleanerDeletedCount: 1, cleanerKeptCount: 4,
          pruneCode: 'ok', pruneReason: null, pruneDeletedCount: 1,
          pruneDeleted: [{ category: 'pre-change', backupId: 'pack_fixture0', botId: 'bot_fixture' }],
          pruneSkipped: [], pruneFailed: null,
        },
      });
    }
    if (url === '/api/oabc/write/recover/preview' && method === 'POST') {
      const body = init && init.body ? JSON.parse(init.body) : {};
      if (!body.currentPassword) return jsonResponse(403, { ok: false, code: 'OWNER_PASSWORD_REQUIRED', error: 'owner password required' });
      return jsonResponse(200, {
        ok: true,
        mode: body.mode,
        binding: { mode: body.mode, localBotId: 'bot_fixture', physicalHome: 'X:\\Synthetic\\Paths\\home' },
        diff: [{ path: 'notes.md', status: 'replace', bytes: 12, sha256: 'a'.repeat(64), before: { kind: 'file', bytes: 10, sha256: 'b'.repeat(64) } }],
        newer: [],
        removable: ['absent.md'],
        omissions: [],
      });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  let renders = 0;
  sandbox.App.renderView = () => { renders += 1; };
  await sandbox.App.loadBackup();
  assert.equal(sandbox.App.backup.loaded, true);
  const retryResult = await sandbox.App.retryBackup(OWNER_SECRET);
  assert.equal(retryResult.ok, false);
  assert.equal(retryResult.code, 'busy');
  assert.equal(retryResult.reason, 'publish-unresolved');
  assert.equal(JSON.stringify(sandbox.App.backup.retryError.unresolvedPublication), JSON.stringify({
    category: 'daily-bots', backupId: 'pack_fixture1', botId: 'bot_fixture',
  }));
  assert.equal(sandbox.App.backup.retryError.dueKey, '2026-12-21');
  assert.equal(sandbox.App.backup.retryError.at, '2026-12-21T03:00:00.000Z');
  assert.equal(sandbox.App.backup.retryError.bots.length, 1);
  assert.equal(sandbox.App.backup.retryError.bots[0].outcome, 'incomplete');
  assert.equal(sandbox.App.backup.retryError.bots[0].omissions.length, 1);
  assert.equal(sandbox.App.backup.retryError.bots[0].omissions[0].path, 'secret-notes.md');
  assert.equal(JSON.stringify(sandbox.App.backup.retryError.bots[0].omissions[0].lines), JSON.stringify([2, 3]));
  assert.equal(JSON.stringify(sandbox.App.backup.retryError.retention.pruneDeleted), JSON.stringify([
    { category: 'pre-change', backupId: 'pack_fixture0', botId: 'bot_fixture' },
  ]));
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false, 'retry password is never stored');
  assert.equal(JSON.stringify(sandbox.App.backup).includes(SECRET_VALUE), false, 'matched secret values in retry details are never stored');
  assert.equal(sandbox.App.backup.statusLoaded, true);
  assert.equal(sandbox.App.backup.statusLoaded, true);
  assert.equal(sandbox.App.backup.markersLoaded, true);
  assert.equal(sandbox.App.backup.markers.length, 1);
  assert.ok((sandbox.App.getBackupState() as any).settings.notifyWindowsOnFailure === false);
  const loadedHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.equal(loadedHtml.includes('X:\\Synthetic\\Paths\\owner'), false, 'loaded status does not leak hostile raw paths');
  assert.match(loadedHtml, /data-backup-marker data-marker-status="unreadable"/);
  assert.match(loadedHtml, /Restore named copy<\/button>|data-recover-named/);
  assert.match(loadedHtml, /data-recover-named[^>]*disabled|data-recover-named data-backup-bot="bot_fixture" disabled/);
  assert.equal(/data-keep-interrupted data-backup-bot="bot_fixture"(?![^>]*disabled)/.test(loadedHtml), true, 'keep stays available for unreadable marker');

  // Keep requires a fresh owner password via the modal and never stores it.
  let modalOptions: any = null;
  const keepCalls: Array<{ botId: string; password: string }> = [];
  sandbox.App.modal = (options: any) => { modalOptions = options; return Promise.resolve('ignored'); };
  sandbox.App.keepInterruptedWrite = async (botId: string, password: string) => {
    keepCalls.push({ botId, password });
    return { ok: true, cleared: true };
  };
  sandbox.App.loadBackup = async () => sandbox.App.getBackupState();
  const root: any = {};
  panel.bind(root, sandbox.App);
  const keepButton = fakeClosableButton({ 'data-keep-interrupted': true, 'data-backup-bot': 'bot_fixture' });
  root.onclick({ target: keepButton });
  assert.ok(modalOptions, 'keep asks for the owner password');
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false);

  // Recovery preview call needs a fresh owner password and keeps the binding in state only.
  const preview = await sandbox.App.previewRecoverWrite({ localBotId: 'bot_fixture', mode: 'restore-named' }, OWNER_SECRET);
  assert.equal(preview.ok, true);
  const recoveryHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(recoveryHtml, /data-backup-recovery-preview/);
  assert.match(recoveryHtml, /data-recovery-remove-path="notes\.md"|data-recovery-remove-path="absent\.md"|data-confirm-backup-recovery/);
  assert.equal(recoveryHtml.includes('X:\\Synthetic\\Paths'), false, 'recovery binding paths are never rendered');

});

test('Group 2/4 Windows notification switch: persisted via backup settings POST with owner password and survives refresh', async () => {
  // Panel interaction: toggle asks for the owner password, saves the persisted setting and never stores the password.
  const saves: Array<{ patch: any; password: string }> = [];
  const fakeApp: any = makeApp('en', baseBackup());
  let modalOptions: any = null;
  let renders = 0;
  fakeApp.renderView = () => { renders += 1; };
  fakeApp.modal = (options: any) => { modalOptions = options; return Promise.resolve(OWNER_SECRET); };
  fakeApp.saveBackupSettings = (patch: any, password: string) => {
    saves.push({ patch, password });
    fakeApp.backup.settings = { ...fakeApp.backup.settings, notifyWindowsOnFailure: patch.notifyWindowsOnFailure === true };
    return Promise.resolve({ ok: true });
  };
  const root: any = {};
  panel.bind(root, fakeApp);
  const toggle = { matches: (selector: string) => selector === '[data-backup-windows-notifications]', checked: true as boolean };
  root.onchange({ target: toggle });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(modalOptions, 'toggling the persisted switch asks for the owner password');
  assert.match(String(modalOptions.bodyHtml), /Windows notification setting/);
  assert.equal(saves.length, 1);
  assert.equal(JSON.stringify(saves[0].patch), JSON.stringify({ notifyWindowsOnFailure: true }));
  assert.equal(saves[0].password, OWNER_SECRET);
  assert.equal(fakeApp.backup.windowsNotifyNotice, 'saved');
  assert.equal(fakeApp.backup.windowsNotifyError, null);
  assert.equal(fakeApp.backup.windowsNotifySaving, false);
  assert.equal(JSON.stringify(fakeApp.backup).includes(OWNER_SECRET), false, 'switch owner password is never stored');
  assert.ok(renders >= 1, 'the panel re-renders with the saved setting');
  const savedHtml = panel.render(fakeApp);
  assert.match(savedHtml, /data-backup-windows-notifications checked/);
  assert.match(savedHtml, /data-backup-windows-notify-notice/);
  assert.match(savedHtml, /Windows notification setting saved\./);

  // Cancel and failure paths revert the checkbox and keep the persisted value.
  const canceledApp: any = makeApp('en', baseBackup());
  let cancelSaves = 0;
  canceledApp.modal = () => Promise.resolve(null);
  canceledApp.saveBackupSettings = () => { cancelSaves += 1; return Promise.resolve({ ok: true }); };
  const cancelRoot: any = {};
  panel.bind(cancelRoot, canceledApp);
  const cancelToggle = { matches: (selector: string) => selector === '[data-backup-windows-notifications]', checked: true as boolean };
  cancelRoot.onchange({ target: cancelToggle });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancelSaves, 0, 'canceling the owner password modal sends no request');
  assert.equal(cancelToggle.checked, false, 'canceling reverts the switch to the persisted OFF value');

  const failedApp: any = makeApp('en', baseBackup());
  failedApp.modal = () => Promise.resolve(OWNER_SECRET);
  failedApp.saveBackupSettings = () => Promise.resolve({ ok: false, code: 'OWNER_REAUTH_INVALID', reason: '' });
  const failRoot: any = {};
  panel.bind(failRoot, failedApp);
  failRoot.onchange({ target: { matches: (selector: string) => selector === '[data-backup-windows-notifications]', checked: true } });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(failedApp.backup.windowsNotifyNotice, null);
  assert.equal(failedApp.backup.windowsNotifyError.code, 'OWNER_REAUTH_INVALID');
  const failedHtml = panel.render(failedApp);
  assert.match(failedHtml, /data-backup-windows-notify-error/);
  assert.match(failedHtml, /owner password is incorrect/);
  assert.equal(/data-backup-windows-notifications checked/.test(failedHtml), false, 'failed save leaves the switch at the persisted OFF value');

  // App API: POST persists notifyWindowsOnFailure; a fresh load/refresh reads it back from backup settings GET.
  let persisted = false;
  const persistedSettings = () => ({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14,
    folder: null, extraSharedRoots: [], notifyWindowsOnFailure: persisted,
  });
  const sandbox = createAppSandbox(async (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (url === '/api/oabc/backup/settings' && method === 'GET') {
      return jsonResponse(200, { ok: true, settings: persistedSettings(), folder: { state: 'unset', folder: null, warnings: [] } });
    }
    if (url === '/api/oabc/backup/settings' && method === 'POST') {
      if (body.currentPassword !== OWNER_SECRET) return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_INVALID', error: 'owner reauth invalid' });
      persisted = body.settings && body.settings.notifyWindowsOnFailure === true;
      return jsonResponse(200, { ok: true, settings: persistedSettings(), folder: { state: 'unset', folder: null, warnings: [] } });
    }
    if (url === '/api/oabc/backup/status') {
      return jsonResponse(200, {
        ok: true,
        status: { events: [], windowsNotificationsEnabled: persisted },
        schedule: baseBackup().schedule,
      });
    }
    if (url === '/api/oabc/write/interrupted') return jsonResponse(200, { ok: true, markers: [] });
    if (url === '/api/oabc/bots') return jsonResponse(200, { ok: true, bots: [] });
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  await sandbox.App.loadBackup();
  assert.equal(sandbox.App.getBackupState().settings.notifyWindowsOnFailure, false);
  assert.equal(sandbox.App.getBackupState().status.windowsNotificationsEnabled, false);
  const saved = await sandbox.App.saveBackupSettings({ notifyWindowsOnFailure: true }, OWNER_SECRET);
  assert.equal(saved.ok, true);
  assert.equal(persisted, true);
  assert.equal(sandbox.fetchCalls[sandbox.fetchCalls.length - 1].body.currentPassword, OWNER_SECRET);
  assert.equal(sandbox.fetchCalls[sandbox.fetchCalls.length - 1].body.settings.notifyWindowsOnFailure, true);
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false, 'save password is never stored');
  // Refresh (new GETs) reads the persisted value back from settings and status.
  await sandbox.App.loadBackup();
  assert.equal(sandbox.App.backup.settings.notifyWindowsOnFailure, true, 'settings refresh reads the persisted switch');
  assert.equal(sandbox.App.backup.status.windowsNotificationsEnabled, true);
  const refreshedHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(refreshedHtml, /data-backup-windows-notifications checked/);
  assert.match(refreshedHtml, /Native Windows toast delivery is not wired yet/);
});

test('Group 2/5 local bots and verified backup pack selectors: safe states, selection and folder fallbacks', async () => {
  const bots = [
    { botId: 'bot_fixture', name: 'FixtureBot', status: 'resolved' },
    { botId: null, name: 'MissingBot', status: 'unresolved', reason: 'missing-home' },
    { botId: 'X:\\Synthetic\\Paths\\evil', name: '<img src=x>', status: 'unresolved', reason: 'X:\\Synthetic\\Paths\\bad' },
  ];
  const packs = [
    {
      backupId: 'pack_complete1', botId: 'bot_fixture', category: 'daily-bots',
      createdAt: '2026-12-20T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'a'.repeat(64),
    },
    {
      backupId: 'pack_partial1', botId: 'bot_fixture', category: 'pre-change',
      createdAt: '2026-12-21T03:00:00.000Z', complete: false, partial: true, manifestSha256: 'b'.repeat(64),
    },
    { backupId: 'X:\\Synthetic\\Paths\\bad', botId: 'bot_fixture', category: 'daily-bots', createdAt: 'bad', complete: true, partial: false, manifestSha256: 'c'.repeat(64) },
  ];
  const skipped = [
    { category: 'daily-bots', backupId: 'pack_bad1', reason: 'unverified' },
    { category: 'pre-change', backupId: null, reason: 'unexpected-entry' },
    { category: 'update', backupId: 'pack_bad2', reason: 'X:\\Synthetic\\Paths\\leak' },
  ];
  const normalizedBots = panel.normalizeLocalBots(bots);
  assert.equal(normalizedBots.length, 3);
  assert.equal(normalizedBots[0].status, 'resolved');
  assert.equal(normalizedBots[1].status, 'unresolved');
  assert.equal(normalizedBots[1].reason, 'missing-home');
  assert.equal(normalizedBots[2].botId, null, 'hostile bot id is dropped');
  assert.equal(normalizedBots[2].name, '<img src=x>', 'display names stay text and are escaped at render');
  assert.equal(normalizedBots[2].reason, 'unknown', 'hostile reason token is dropped');
  const normalizedPacks = panel.normalizeVerifiedPacks(packs);
  assert.equal(normalizedPacks.length, 2);
  assert.equal(normalizedPacks[0].complete, true);
  assert.equal(normalizedPacks[1].partial, true);
  const normalizedSkipped = skipped.map((entry) => panel.normalizeSkippedPack(entry));
  assert.equal(normalizedSkipped[2].reason, 'unknown');
  assert.equal(normalizedSkipped[2].backupId, 'pack_bad2');

  const marker = { status: 'present', botId: 'bot_fixture', fileName: 'bot_fixture.json', checkpointStatus: 'verified', kept: [] };
  const backup = baseBackup({
    markers: [marker],
    localBots: bots,
    localBotsLoaded: true,
    verifiedPacks: packs,
    verifiedPacksSkipped: skipped,
    verifiedPacksLoaded: true,
    verifiedPacksFor: { botId: 'bot_fixture', category: null },
  });
  const html = panel.render(makeApp('en', backup));
  assert.match(html, /data-backup-bots-select/);
  assert.match(html, /<option value="bot_fixture" data-bot-status="resolved">FixtureBot · bot_fixture — Resolved<\/option>/);
  assert.match(html, /<option value="" disabled data-bot-status="unresolved" data-bot-reason="missing-home">MissingBot · Unresolved \(The bot home folder does not exist, so this bot cannot be used\.\)<\/option>/);
  assert.equal(html.includes('<img'), false, 'hostile local bot name is escaped');
  assert.equal(html.includes('X:\\Synthetic\\Paths'), false, 'hostile bot/pack values are never rendered');
  assert.match(html, /data-backup-packs-select/);
  assert.match(html, /<option value="daily-bots\|pack_complete1"[^>]*>daily-bots · pack_complete1 · 2026-12-20T03:00:00\.000Z · Complete<\/option>/);
  assert.match(html, /<option value="pre-change\|pack_partial1"[^>]*>pre-change · pack_partial1 · 2026-12-21T03:00:00\.000Z · Partial<\/option>/);
  assert.match(html, /data-backup-packs-skipped="3"/);
  assert.match(html, /daily-bots · pack_bad1 · Not verified/);
  assert.match(html, /pre-change · unknown copy · Unexpected entry/);
  assert.match(html, /update · pack_bad2 · Skipped/);
  assert.match(html, /data-load-backup-packs data-backup-bot="bot_fixture"/);

  // Selecting a local bot fills the preview input; selecting a pack fills its marker's category and copy ID.
  const fakeApp: any = makeApp('en', backup);
  const previewForm: any = {
    querySelector: (selector: string) => selector === '[data-backup-preview-bot]' ? previewForm.botInput : (selector === '[data-backup-preview-form-error]' ? previewForm.error : null),
    botInput: { value: '' },
    error: { textContent: 'stale error', classList: { toggle() {} } },
  };
  const botSelect = { value: 'bot_fixture', closest: (selector: string) => selector === '[data-backup-preview-form]' ? previewForm : null };
  const root: any = {};
  panel.bind(root, fakeApp);
  root.onchange({ target: { matches: (selector: string) => selector === '[data-backup-bots-select]', value: botSelect.value, closest: botSelect.closest } });
  assert.equal(previewForm.botInput.value, 'bot_fixture');
  assert.equal(previewForm.error.textContent, '');
  const markerContainer: any = {
    category: { value: 'daily-bots' },
    backupId: { value: '' },
    querySelector: (selector: string) => selector === '[data-recovery-category]' ? markerContainer.category : (selector === '[data-recovery-backup-id]' ? markerContainer.backupId : null),
  };
  const packSelect = { value: 'pre-change|pack_partial1', closest: (selector: string) => selector === '[data-backup-marker]' ? markerContainer : null };
  root.onchange({ target: { matches: (selector: string) => selector === '[data-backup-packs-select]', value: packSelect.value, closest: packSelect.closest } });
  assert.equal(markerContainer.category.value, 'pre-change');
  assert.equal(markerContainer.backupId.value, 'pack_partial1');
  // Invalid pack selection is ignored.
  markerContainer.category.value = 'daily-bots';
  markerContainer.backupId.value = 'keepme';
  root.onchange({ target: { matches: (selector: string) => selector === '[data-backup-packs-select]', value: 'bogus|bad', closest: packSelect.closest } });
  assert.equal(markerContainer.category.value, 'daily-bots');
  assert.equal(markerContainer.backupId.value, 'keepme');

  // Folder unset / invalid / Git-checkout refusals and disabled packs states are shown safely.
  for (const [code, enCopy, thCopy] of [
    ['folder-unset', /No backup folder is chosen\. Choose a folder in backup settings before listing verified copies\./, /ยังไม่ได้เลือกโฟลเดอร์สำรองข้อมูล/],
    ['folder-invalid', /backup folder is not valid\. Choose another folder\./, /โฟลเดอร์สำรองข้อมูลไม่ถูกต้อง/],
    ['folder-unavailable', /protected backup folders could not be verified/, /ไม่สามารถตรวจสอบโฟลเดอร์สำรองข้อมูลที่ควรป้องกันได้/],
  ] as const) {
    const withError = baseBackup({
      markers: [marker],
      verifiedPacksFor: { botId: 'bot_fixture', category: null },
      verifiedPacksError: { code, reason: '', status: 409, warnings: [], locations: [], marker: null },
    });
    const errorHtml = panel.render(makeApp('en', withError));
    assert.match(errorHtml, /data-backup-packs-error/);
    assert.match(errorHtml, enCopy, `${code} EN message`);
    assert.equal(THAI.test(errorHtml), false, `${code} EN render is Thai-free`);
    assert.match(panel.render(makeApp('th', withError)), thCopy, `${code} TH message`);
  }
  const checkout = baseBackup({
    markers: [marker],
    verifiedPacksFor: { botId: 'bot_fixture', category: null },
    verifiedPacksError: { code: 'checkout-refused', reason: '', status: 409, warnings: [], locations: [], marker: null },
  });
  assert.match(panel.render(makeApp('en', checkout)), /always refuses a folder inside a Git checkout/);
  const packsOff = baseBackup({
    markers: [marker],
    verifiedPacksFor: { botId: 'bot_fixture', category: null },
    verifiedPacksDisabled: true,
  });
  assert.match(panel.render(makeApp('en', packsOff)), /data-backup-packs-disabled/);
  assert.match(panel.render(makeApp('en', packsOff)), /Listing verified local backup copies is disabled/);
  const botsDisabled = baseBackup({ localBotsDisabled: true, localBotsLoaded: false });
  assert.match(panel.render(makeApp('en', botsDisabled)), /data-backup-bots-disabled/);
  const botsError = baseBackup({
    localBotsLoaded: false,
    localBotsError: { code: 'BOT_LIST_FAILED', reason: '', status: 502, warnings: [], locations: [], marker: null },
  });
  const botsErrorHtml = panel.render(makeApp('en', botsError));
  assert.match(botsErrorHtml, /data-backup-bots-error/);
  assert.match(botsErrorHtml, /local bot list could not be read/);

  // App API: loadOabcBots and loadOabcBackupPacks call the new routes with safe query params and state transitions.
  const calls: Array<{ url: string; method: string }> = [];
  let packsMode: 'ok' | 'unset' | 'disabled' = 'ok';
  const sandbox = createAppSandbox(async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' });
    if (url === '/api/oabc/bots') {
      if (packsMode === 'disabled') return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, { ok: true, bots });
    }
    if (url.indexOf('/api/oabc/backup/packs') === 0) {
      if (packsMode === 'disabled') return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      if (packsMode === 'unset') return jsonResponse(409, { ok: false, code: 'folder-unset', error: 'no backup folder is configured' });
      return jsonResponse(200, { ok: true, packs, skipped });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  const loadBots = await sandbox.App.loadOabcBots();
  assert.equal(loadBots.ok, true);
  assert.equal(calls[0].url, '/api/oabc/bots');
  assert.equal(sandbox.App.backup.localBotsLoaded, true);
  assert.equal(sandbox.App.backup.localBots.length, 3);
  const loadPacks = await sandbox.App.loadOabcBackupPacks({ botId: 'bot_fixture', category: 'pre-change' });
  assert.equal(loadPacks.ok, true);
  assert.equal(calls[1].url, '/api/oabc/backup/packs?botId=bot_fixture&category=pre-change');
  assert.equal(sandbox.App.backup.verifiedPacksLoaded, true);
  assert.equal(JSON.stringify(sandbox.App.backup.verifiedPacksFor), JSON.stringify({ botId: 'bot_fixture', category: 'pre-change' }));
  assert.equal(sandbox.App.backup.verifiedPacks.length, 3);
  assert.equal(sandbox.App.backup.verifiedPacksSkipped.length, 3);
  const invalid = await sandbox.App.loadOabcBackupPacks({ botId: 'X:\\Synthetic\\Paths\\bad' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_INPUT');
  assert.equal(calls.length, 2, 'invalid query params send no request');
  packsMode = 'unset';
  const unset = await sandbox.App.loadOabcBackupPacks({ botId: 'bot_fixture' });
  assert.equal(unset.ok, false);
  assert.equal(unset.code, 'folder-unset');
  assert.equal(sandbox.App.backup.verifiedPacksError.code, 'folder-unset');
  assert.equal(sandbox.App.backup.verifiedPacksLoaded, false);
  // The panel renders the safe folder-unset fallback from app state.
  sandbox.App.backup.markers = [marker];
  const unsetHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(unsetHtml, /data-backup-packs-error/);
  assert.match(unsetHtml, /No backup folder is chosen/);
  packsMode = 'disabled';
  await sandbox.App.loadOabcBots();
  assert.equal(sandbox.App.backup.localBotsDisabled, true);
  const disabledPacks = await sandbox.App.loadOabcBackupPacks({ botId: 'bot_fixture' });
  assert.equal(disabledPacks.ok, false);
  assert.equal(disabledPacks.code, 'FEATURE_DISABLED');
  assert.equal(sandbox.App.backup.verifiedPacksDisabled, true);
  assert.match(panel.render(makeApp('en', sandbox.App.backup)), /data-backup-packs-disabled/);

  // The recovery card button triggers loadOabcBackupPacks with its marker bot id.
  const clickCalls: any[] = [];
  const clickApp: any = makeApp('en', backup);
  clickApp.loadOabcBackupPacks = (options: any) => { clickCalls.push(options); return Promise.resolve({ ok: true }); };
  clickApp.loadOabcBots = () => { clickCalls.push('bots'); return Promise.resolve({ ok: true }); };
  const clickRoot: any = {};
  panel.bind(clickRoot, clickApp);
  clickRoot.onclick({ target: fakeClosableButton({ 'data-load-backup-packs': true, 'data-backup-bot': 'bot_fixture' }) });
  assert.equal(JSON.stringify(clickCalls[0]), JSON.stringify({ botId: 'bot_fixture' }));
  clickRoot.onclick({ target: fakeClosableButton({ 'data-refresh-backup-bots': true }) });
  assert.equal(clickCalls[1], 'bots');
});

test('Group 1/4 app API scopes feature flags per capability and refreshes status after approval', async () => {
  const mode = {
    settingsDisabled: false, statusDisabled: false, restoreDisabled: false,
    rulesDisabled: false, retryDisabled: false, approvalDisabled: false,
  };
  let statusReads = 0;
  const approvalBodies: any[] = [];
  const sandbox = createAppSandbox(async (url, init) => {
    const method = (init && init.method) || 'GET';
    const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (url === '/api/oabc/backup/settings') {
      if (method === 'GET') {
        if (mode.settingsDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
        return jsonResponse(200, {
          ok: true,
          settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: false },
          folder: { state: 'unset', folder: null, warnings: [] },
        });
      }
      if (mode.settingsDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, { ok: true, settings: baseBackup().settings, folder: { state: 'unset', folder: null, warnings: [] } });
    }
    if (url === '/api/oabc/backup/status') {
      statusReads += 1;
      if (mode.statusDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, {
        ok: true,
        status: { events: [], windowsNotificationsEnabled: false },
        schedule: { state: 'idle', dueKey: null, lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
      });
    }
    if (url === '/api/oabc/write/interrupted') {
      if (mode.restoreDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, { ok: true, markers: [] });
    }
    if (url === '/api/oabc/write/preview' && method === 'POST') {
      if (body.kind === 'rules' && mode.rulesDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      if (body.kind === 'restore' && mode.restoreDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, {
        ok: true, kind: body.kind, binding: { kind: body.kind, localBotId: body.localBotId },
        diff: [{ path: 'SOUL.md', status: 'replace', bytes: 1, sha256: 'a'.repeat(64), before: { kind: 'file', bytes: 1, sha256: 'b'.repeat(64) } }],
        newer: [], removable: [], omissions: [],
      });
    }
    if (url === '/api/oabc/backup/retry' && method === 'POST') {
      if (mode.retryDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, { ok: true, code: 'backup-ok', dueKey: '2026-12-21', at: '2026-12-21T03:00:00.000Z', bots: [], retention: null });
    }
    if (url === '/api/oabc/write/secret-approval' && method === 'POST') {
      approvalBodies.push(body);
      if (mode.approvalDisabled) return jsonResponse(403, { ok: false, code: 'FEATURE_DISABLED', error: 'disabled' });
      return jsonResponse(200, { ok: true, action: 'approve', path: 'secret-notes.md', lineNumbers: [2, 3] });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};

  mode.settingsDisabled = true;
  await sandbox.App.loadBackup();
  assert.equal(sandbox.App.backup.settingsDisabled, true);
  assert.equal(sandbox.App.backup.statusDisabled, false, 'a disabled settings read does not disable status');
  assert.equal(sandbox.App.backup.restoreDisabled, false, 'a disabled settings read does not disable restore');
  mode.settingsDisabled = false;
  mode.statusDisabled = true;
  mode.restoreDisabled = true;
  await sandbox.App.loadBackup();
  assert.equal(sandbox.App.backup.settingsDisabled, false, 'successful settings read clears only its own flag');
  assert.equal(sandbox.App.backup.statusDisabled, true);
  assert.equal(sandbox.App.backup.restoreDisabled, true);
  mode.statusDisabled = false;
  mode.restoreDisabled = false;
  await sandbox.App.loadBackup();
  assert.equal(sandbox.App.backup.statusDisabled, false);
  assert.equal(sandbox.App.backup.restoreDisabled, false);

  mode.rulesDisabled = true;
  const rulesBlocked = await sandbox.App.previewBackupWrite({ kind: 'rules', localBotId: 'bot_fixture', templateId: 'systems' });
  assert.equal(rulesBlocked.ok, false);
  assert.equal(rulesBlocked.code, 'FEATURE_DISABLED');
  assert.equal(sandbox.App.backup.rulesDisabled, true);
  assert.equal(sandbox.App.backup.restoreDisabled, false, 'rules preview failure never disables restore');
  assert.equal(sandbox.App.backup.settingsDisabled, false);
  assert.equal(sandbox.App.backup.statusDisabled, false);
  const restoreAllowed = await sandbox.App.previewBackupWrite({ kind: 'restore', localBotId: 'bot_fixture', pack: { category: 'pre-change', backupId: 'pack_fixture1' } });
  assert.equal(restoreAllowed.ok, true);
  assert.equal(sandbox.App.backup.restoreDisabled, false);
  mode.rulesDisabled = false;
  await sandbox.App.previewBackupWrite({ kind: 'rules', localBotId: 'bot_fixture', templateId: 'systems' });
  assert.equal(sandbox.App.backup.rulesDisabled, false);
  const rulesPreviewFile = sandbox.fetchCalls.filter((call) => call.url === '/api/oabc/write/preview').pop();
  assert.ok(rulesPreviewFile, 'rules preview request was sent');
  assert.equal(rulesPreviewFile.body.templateId, 'systems', 'app forwards templateId in the rules preview request');
  await sandbox.App.confirmBackupWrite({ kind: 'rules', localBotId: 'bot_fixture', templateId: 'systems' }, ['SOUL.md'], OWNER_SECRET);
  const rulesConfirmFile = sandbox.fetchCalls.filter((call) => call.url === '/api/oabc/write/confirm').pop();
  assert.ok(rulesConfirmFile, 'rules confirm request was sent');
  assert.equal(rulesConfirmFile.body.binding.templateId, 'systems', 'app forwards templateId in the rules confirm binding');

  mode.retryDisabled = true;
  const retryBlocked = await sandbox.App.retryBackup(OWNER_SECRET);
  assert.equal(retryBlocked.code, 'FEATURE_DISABLED');
  assert.equal(sandbox.App.backup.retryDisabled, true);
  assert.equal(sandbox.App.backup.approvalDisabled, false, 'retry failure never disables approval');
  assert.equal(sandbox.App.backup.restoreDisabled, false);
  mode.retryDisabled = false;
  const retryOk = await sandbox.App.retryBackup(OWNER_SECRET);
  assert.equal(retryOk.ok, true);
  assert.equal(sandbox.App.backup.retryDisabled, false);
  assert.equal(sandbox.App.backup.retryNotice.dueKey, '2026-12-21');

  const readsBefore = statusReads;
  const approved = await sandbox.App.setSecretApproval({
    localBotId: 'bot_fixture', path: 'secret-notes.md', lineNumbers: [2, 3], action: 'approve',
  }, OWNER_SECRET, { target: 'status' });
  assert.equal(approved.ok, true);
  assert.equal(approved.target, 'status');
  assert.equal(statusReads, readsBefore + 1, 'status is refreshed after a status-card approval');
  assert.equal(sandbox.App.backup.statusApprovalNotice.code, 'secret-approved');
  assert.equal(sandbox.App.backup.statusApprovalNotice.path, 'secret-notes.md');
  assert.equal(JSON.stringify(sandbox.App.backup.statusApprovalNotice.lineNumbers), JSON.stringify([2, 3]));
  assert.equal(sandbox.App.backup.previewNotice, null, 'status approval does not write a preview notice');
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false, 'approval password is never stored');
  assert.equal(approvalBodies[approvalBodies.length - 1].currentPassword, OWNER_SECRET);
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false);

  mode.approvalDisabled = true;
  const denied = await sandbox.App.setSecretApproval({
    localBotId: 'bot_fixture', path: 'secret-notes.md', lineNumbers: [2, 3], action: 'approve',
  }, OWNER_SECRET, { target: 'preview' });
  assert.equal(denied.code, 'FEATURE_DISABLED');
  assert.equal(sandbox.App.backup.approvalDisabled, true);
  assert.equal(sandbox.App.backup.settingsDisabled, false, 'approval failure never disables settings');
  assert.equal(sandbox.App.backup.statusDisabled, false);
  assert.equal(sandbox.App.backup.retryDisabled, false);
  assert.equal(sandbox.App.backup.restoreDisabled, false);
  assert.equal(sandbox.App.backup.previewError.code, 'FEATURE_DISABLED');
});

test('Group 1/4 app API queues a post-approval status refresh behind an in-flight load', async () => {
  let statusGets = 0;
  const releaseHeldStatus: Array<() => void> = [];
  const approvalBodies: any[] = [];
  const sandbox = createAppSandbox(async (url, init) => {
    const method = (init && init.method) || 'GET';
    if (url === '/api/oabc/backup/settings') {
      return jsonResponse(200, {
        ok: true,
        settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: null, extraSharedRoots: [], notifyWindowsOnFailure: false },
        folder: { state: 'unset', folder: null, warnings: [] },
      });
    }
    if (url === '/api/oabc/write/interrupted') {
      return jsonResponse(200, { ok: true, markers: [] });
    }
    if (url === '/api/oabc/backup/status') {
      statusGets += 1;
      if (statusGets === 1) {
        return jsonResponse(200, {
          ok: true,
          status: { events: [], windowsNotificationsEnabled: false },
          schedule: { state: 'idle', dueKey: null, lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
        });
      }
      if (statusGets === 2) {
        return new Promise((resolve) => {
          releaseHeldStatus.push(() => resolve(jsonResponse(200, {
            ok: true,
            status: {
              events: [{ seq: 1, kind: 'incomplete', dueKey: '2026-12-21', botId: 'bot_fixture', code: 'pack-partial', at: '2026-12-21T03:00:00.000Z' }],
              windowsNotificationsEnabled: false,
            },
            schedule: { state: 'idle', dueKey: '2026-12-21', lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
          })));
        });
      }
      if (statusGets === 3) {
        return jsonResponse(200, {
          ok: true,
          status: {
            events: [{ seq: 2, kind: 'failed', dueKey: '2026-12-22', botId: 'bot_fixture', code: 'pack-failed', at: '2026-12-22T03:00:00.000Z' }],
            windowsNotificationsEnabled: false,
          },
          schedule: { state: 'idle', dueKey: '2026-12-22', lastOutcome: null, bots: [], retention: null, unresolvedPublication: null },
        });
      }
      throw new Error(`unexpected status GET ${statusGets}`);
    }
    if (url === '/api/oabc/write/secret-approval' && method === 'POST') {
      approvalBodies.push(init && typeof init.body === 'string' ? JSON.parse(init.body) : {});
      return jsonResponse(200, { ok: true, action: 'approve', path: 'notes.md', lineNumbers: [2, 3] });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};

  await sandbox.App.loadBackup();
  assert.equal(statusGets, 1, 'initial load reads status once');
  assert.equal(sandbox.App.backup.statusLoaded, true);
  assert.equal(sandbox.App.backup.schedule.dueKey, null);

  const inFlightLoad = sandbox.App.loadBackup();
  assert.equal(statusGets, 2, 'the second load issues its status GET');
  assert.equal(sandbox.App.backup.loading, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releaseHeldStatus.length, 1, 'the second status GET is held in flight');

  const approved = await sandbox.App.setSecretApproval({
    localBotId: 'bot_fixture', path: 'notes.md', lineNumbers: [2, 3], action: 'approve',
  }, OWNER_SECRET, { target: 'status' });
  assert.equal(approved.ok, true);
  assert.equal(approved.target, 'status');
  assert.equal(statusGets, 2, 'approval does not issue a second overlapping status GET');
  assert.equal(sandbox.App.backup.statusApprovalNotice.code, 'secret-approved');
  assert.equal(sandbox.App.backup.loading, true, 'the first load is still settling');
  assert.equal(approvalBodies.length, 1);
  assert.equal(approvalBodies[0].currentPassword, OWNER_SECRET);

  releaseHeldStatus[0]();
  await inFlightLoad;
  assert.equal(statusGets, 3, 'exactly one queued post-approval status GET runs after the held GET settles');
  assert.equal(sandbox.App.backup.loading, false);
  assert.equal(sandbox.App.backup.statusLoaded, true);
  assert.equal(sandbox.App.backup.status.events.length, 1);
  assert.equal(sandbox.App.backup.status.events[0].code, 'pack-failed');
  assert.equal(sandbox.App.backup.status.events[0].dueKey, '2026-12-22');
  assert.equal(sandbox.App.backup.schedule.dueKey, '2026-12-22', 'the refreshed status is applied after the queued read');
  assert.equal(sandbox.App.backup.statusApprovalNotice.code, 'secret-approved');
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false, 'approval password is never stored');
});

test('Group 5 interrupted writes: all three choices, unreadable markers/copies and recovery diff', () => {
  const markers = [
    { status: 'present', botId: 'bot_fixture', fileName: 'bot_fixture.json', checkpointStatus: 'verified', kept: [{ relativePath: '.oabc-kept/x/f0/a.part', path: 'notes.md', status: 'present' }] },
    { status: 'unreadable', botId: 'bot_second', fileName: 'bot_second.json', checkpointStatus: 'unknown', kept: [] },
    { status: 'present', botId: 'bot_third', fileName: 'bot_third.json', checkpointStatus: 'unreadable', kept: [{ relativePath: '.oabc-kept/x/f0/b.part', path: null, status: 'unknown-reference' }] },
    { status: 'invalid-bot-id', botId: null, fileName: '../unsafe name.json', checkpointStatus: 'unknown', kept: [] },
  ];
  const backup = baseBackup({
    markers,
    markersLoaded: true,
    recovery: {
      ok: true,
      mode: 'restore-other',
      binding: { mode: 'restore-other', localBotId: 'bot_fixture' },
      diff: [
        {
          path: 'notes.md', status: 'replace', bytes: 12, sha256: 'a'.repeat(64), before: { kind: 'file', bytes: 10, sha256: 'b'.repeat(64) },
          lineDiff: {
            available: true, truncated: true, redactedLines: 1,
            hunks: [{
              oldStart: 1, oldLines: 2, newStart: 1, newLines: 2,
              lines: [
                { type: 'remove', oldLine: 1, newLine: null, redacted: true, text: SECRET_VALUE },
                { type: 'add', oldLine: null, newLine: 1, text: 'restored line' },
              ],
            }],
          },
        },
        {
          path: 'absent.md', status: 'remove', bytes: 0, sha256: null, before: { kind: 'file', bytes: 3, sha256: 'c'.repeat(64) },
          lineDiff: {
            available: true, truncated: false, redactedLines: 0,
            hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: [{ type: 'remove', oldLine: 1, newLine: null, text: 'old line' }] }],
          },
        },
      ],
      diffTruncated: true,
      removable: ['absent.md'],
      newer: [],
      omissions: [{ path: 'notes.md', folder: null, reason: 'unapproved-secret', lines: [4], value: SECRET_VALUE }],
    },
    recoveryRequest: { localBotId: 'bot_fixture', mode: 'restore-other', source: { category: 'daily-bots', backupId: 'pack_fixture1' } },
  });
  const html = panel.render(makeApp('en', backup));
  assert.match(html, /Interrupted writes &amp; recovery/);
  assert.match(panel.backupCopy.chooseOtherHint.th, /ในเครื่องนี้/);
  assert.equal(panel.backupCopy.chooseOtherHint.th.includes('เครื่องอื่น'), false, 'Thai alternate-copy hint says another local copy, not another machine');
  assert.match(html, /data-backup-marker data-marker-status="present"/);
  assert.match(html, /data-backup-marker data-marker-status="unreadable"/);
  assert.match(html, /data-checkpoint-status="verified"/);
  assert.match(html, /data-checkpoint-status="unreadable"/);
  // Verified named copy: all three actions available.
  assert.match(html, /data-recover-named data-backup-bot="bot_fixture">Restore named copy<\/button>/);
  assert.match(html, /data-keep-interrupted data-backup-bot="bot_fixture">Keep files as they are<\/button>/);
  assert.match(html, /data-recover-other data-backup-bot="bot_fixture">Choose another verified copy<\/button>/);
  // Unreadable marker/copy: named restore disabled, other two remain available.
  assert.match(html, /data-recover-named data-backup-bot="bot_second" disabled aria-disabled="true">Restore named copy<\/button>/);
  assert.match(html, /data-keep-interrupted data-backup-bot="bot_second">Keep files as they are<\/button>/);
  assert.match(html, /data-recover-other data-backup-bot="bot_second">Choose another verified copy<\/button>/);
  assert.match(html, /data-recover-named data-backup-bot="bot_third" disabled aria-disabled="true">Restore named copy<\/button>/);
  assert.match(html, /data-keep-interrupted data-backup-bot="bot_third">Keep files as they are<\/button>/);
  assert.match(html, /data-recover-other data-backup-bot="bot_third">Choose another verified copy<\/button>/);
  assert.match(html, /bot home root|Original name unavailable/);
  assert.match(html, /notes\.md/);
  // Hostile invalid marker filename is not rendered raw and has no actions.
  assert.equal(html.includes('../unsafe name.json'), false);
  assert.match(html, /marker file=|Marker file: marker/);
  assert.match(html, /data-backup-marker data-marker-status="invalid-bot-id"/);
  assert.match(html, /Restore named copy/);
  assert.match(html, /Choose another verified copy/);
  assert.match(html, /Keep files as they are/);
  // Recovery diff offers removal only as an unchecked explicit choice.
  assert.match(html, /data-recovery-remove-path="absent\.md"/);
  assert.equal(/data-recovery-remove-path="absent\.md"[^>]*checked/.test(html), false, 'explicit removal is not pre-selected');
  assert.match(html, /data-confirm-backup-recovery/);
  assert.equal(/data-confirm-backup-recovery[^>]*disabled/.test(html), false);
  assert.match(html, /data-backup-line-diff data-line-diff-available="true"/);
  assert.match(html, /data-line-redacted="true"/);
  assert.match(html, /data-backup-line-diff-truncated/);
  assert.match(html, /data-backup-diff-truncated/);
  assert.match(html, /restored line/);
  assert.match(html, /old line/);
  assert.equal(html.includes(SECRET_VALUE), false, 'recovery redacted line text never renders');

  // Recovery preview without binding cannot be confirmed.
  const noBinding = baseBackup({
    markers,
    recovery: { ...backup.recovery, binding: null },
  });
  assert.match(panel.render(makeApp('en', noBinding)), /data-confirm-backup-recovery disabled/);

  // Clear/absent markers states.
  const none = baseBackup({ markers: [] });
  assert.match(panel.render(makeApp('en', none)), /data-backup-no-markers/);
  assert.match(panel.render(makeApp('en', none)), /No interrupted writes are waiting for recovery/);

  // Keep success and failure notices.
  const kept = baseBackup({ recoveryActionNotice: { code: 'keep-cleared', cleared: true } });
  assert.match(panel.render(makeApp('en', kept)), /The notice was cleared\. Files were left as they are/);
  const keepFailed = baseBackup({
    recoveryActionError: { code: 'marker-removal-failed', reason: '', status: 409, warnings: [], locations: [], marker: null },
  });
  assert.match(panel.render(makeApp('en', keepFailed)), /The notice could not be cleared\. Files were left unchanged/);
  const markerError = baseBackup({
    markersLoaded: false,
    markersError: { code: 'FEATURE_DISABLED', reason: '', status: 403, warnings: [], locations: [], marker: null },
  });
  assert.match(panel.render(makeApp('en', markerError)), /data-backup-markers-error/);
});

test('Item 405: backup error banner maps same-disk, disk-probe and checkout refusals in EN/TH with safe fallback', async () => {
  const cases = [
    {
      name: 'same-physical-disk reason (folder-invalid)',
      error: { code: 'folder-invalid', reason: 'same-physical-disk', status: 409, warnings: [], locations: [], marker: null },
      en: /same physical disk as the bots/,
      th: /ดิสก์เดียวกับบอท/,
    },
    {
      name: 'same-physical-disk direct code',
      error: { code: 'same-physical-disk', reason: 'same-physical-disk', status: 409, warnings: [], locations: [], marker: null },
      en: /same physical disk as the bots/,
      th: /ดิสก์เดียวกับบอท/,
    },
    {
      name: 'disk-probe-unavailable reason (folder-invalid)',
      error: { code: 'folder-invalid', reason: 'disk-probe-unavailable', status: 409, warnings: [], locations: [], marker: null },
      en: /Could not verify physical disk separation.*timed out/,
      th: /ตรวจสอบดิสก์จริงของโฟลเดอร์นี้ไม่สำเร็จหรือหมดเวลา/,
    },
    {
      name: 'disk-probe-unavailable direct code',
      error: { code: 'disk-probe-unavailable', reason: '', status: 409, warnings: [], locations: [], marker: null },
      en: /Could not verify physical disk separation.*timed out/,
      th: /ตรวจสอบดิสก์จริงของโฟลเดอร์นี้ไม่สำเร็จหรือหมดเวลา/,
    },
    {
      name: 'checkout-refused',
      error: { code: 'checkout-refused', reason: '', status: 409, warnings: [], locations: [], marker: null },
      en: /Folder inside a Git checkout is not allowed.*always refuses a folder inside a Git checkout/,
      th: /ห้ามใช้โฟลเดอร์ใน Git checkout/,
    },
    {
      name: 'checkout-refused reason (folder-invalid)',
      error: { code: 'folder-invalid', reason: 'checkout-refused', status: 409, warnings: [], locations: [], marker: null },
      en: /Folder inside a Git checkout is not allowed/,
      th: /ห้ามใช้โฟลเดอร์ใน Git checkout/,
    },
  ];
  for (const entry of cases) {
    const enHtml = panel.render(makeApp('en', baseBackup({ saveError: entry.error })));
    assert.match(enHtml, /data-backup-settings-error-box/, `${entry.name} EN error box`);
    assert.match(enHtml, entry.en, `${entry.name} EN reason`);
    assert.equal(THAI.test(enHtml), false, `${entry.name} EN must be Thai-free`);
    const thHtml = panel.render(makeApp('th', baseBackup({ saveError: entry.error })));
    assert.match(thHtml, /data-backup-settings-error-box/, `${entry.name} TH error box`);
    assert.match(thHtml, entry.th, `${entry.name} TH reason`);
  }

  // Existing specific codes stay intact.
  const invalid = baseBackup({ saveError: { code: 'folder-invalid', reason: 'protected-scope-overlap', status: 409, warnings: [], locations: [], marker: null } });
  assert.match(panel.render(makeApp('en', invalid)), /The backup folder is not valid\. Choose another folder\./);
  const owner = baseBackup({ saveError: { code: 'OWNER_REAUTH_INVALID', reason: '', status: 403, warnings: [], locations: [], marker: null } });
  assert.match(panel.render(makeApp('en', owner)), /owner password is incorrect/i);
  assert.match(panel.render(makeApp('th', owner)), /รหัสผ่านเจ้าของไม่ถูกต้อง/);
  const folderNotice = baseBackup({ folder: { state: 'folder-invalid', folder: 'X:\\Synthetic\\Backup', warnings: [], reason: 'same-physical-disk' } });
  assert.match(panel.render(makeApp('en', folderNotice)), /same physical disk as the bots/);
  assert.match(panel.render(makeApp('th', folderNotice)), /ดิสก์เดียวกับบอท/);
  const inheritedReason = baseBackup({
    saveError: { code: 'folder-invalid', reason: 'constructor', status: 409, warnings: [], locations: [], marker: null },
  });
  assert.match(panel.render(makeApp('en', inheritedReason)), /The backup folder is not valid\. Choose another folder\./);
  assert.match(panel.render(makeApp('th', inheritedReason)), /โฟลเดอร์สำรองข้อมูลไม่ถูกต้อง/);

  // Unknown response text never renders verbatim, even when token-shaped.
  const unknownCases = [
    { name: 'unknown reason', error: { code: 'some-new-reason', reason: 'some-new-reason', status: 409, warnings: [], locations: [], marker: null }, forbidden: 'some-new-reason' },
    { name: 'credential-shaped unknown reason', error: { code: 'unknown-code', reason: 'sk-live-SYNTHETIC_SECRET_8841', status: 409, warnings: [], locations: [], marker: null }, forbidden: 'SYNTHETIC_SECRET_8841' },
    { name: 'relative filename unknown reason', error: { code: 'unknown-code', reason: 'backup.json', status: 409, warnings: [], locations: [], marker: null }, forbidden: 'backup.json' },
  ];
  for (const entry of unknownCases) {
    const enHtml = panel.render(makeApp('en', baseBackup({ saveError: entry.error })));
    const thHtml = panel.render(makeApp('th', baseBackup({ saveError: entry.error })));
    assert.equal(enHtml.includes(entry.forbidden), false, `${entry.name} EN must not echo unknown text`);
    assert.equal(thHtml.includes(entry.forbidden), false, `${entry.name} TH must not echo unknown text`);
    assert.match(enHtml, /The backup action could not be completed\. Please try again\./);
    assert.match(thHtml, /ไม่สามารถทำการสำรองข้อมูลให้เสร็จได้ กรุณาลองอีกครั้ง/);
  }
  const hostile = baseBackup({
    saveError: { code: 'X:\\Synthetic\\Private\\secret-token', reason: 'X:\\Synthetic\\Private\\secret-token', status: 500, warnings: [], locations: [], marker: null },
  });
  const hostileHtml = panel.render(makeApp('en', hostile));
  assert.equal(hostileHtml.includes('Synthetic\\Private'), false, 'raw path is never rendered');
  assert.equal(hostileHtml.includes('secret-token'), false, 'secret-like raw path is never rendered');
  assert.match(hostileHtml, /backup action could not be completed/);

  // The response adapter drops unrecognized token-shaped response fields too.
  const sandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/backup/settings' && init.method === 'POST') {
      return jsonResponse(409, { ok: false, code: 'unknown-code', reason: 'sk-live-SYNTHETIC_SECRET_8841', error: 'unknown failure' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  await sandbox.App.saveBackupSettings({ enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\Backup' }, OWNER_SECRET);
  assert.equal(sandbox.App.backup.saveError.code, 'save-failed');
  assert.equal(sandbox.App.backup.saveError.reason, '');
  const adapterHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.equal(adapterHtml.includes('SYNTHETIC_SECRET_8841'), false, 'adapter never keeps a credential-shaped token');
  assert.match(adapterHtml, /The backup action could not be completed\. Please try again\./);
});

test('Item 405: failed backup settings save preserves the typed destination folder across re-renders', async () => {
  const typedFolder = 'X:\\Synthetic\\SameDisk\\backup';
  const app: any = makeApp('en', baseBackup({
    settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:\\Synthetic\\OldBackup', extraSharedRoots: [] },
  }));
  app.saveBackupSettings = (patch: any) => {
    app.backup.saveError = { code: 'folder-invalid', reason: 'same-physical-disk', status: 409, warnings: [], locations: [], marker: null };
    return Promise.resolve({ ok: false, code: 'folder-invalid', reason: 'same-physical-disk', warnings: [] });
  };
  const root: any = {};
  panel.bind(root, app);
  const { form, fields, errorBox } = fakeSettingsForm({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: '14', folder: typedFolder, password: OWNER_SECRET,
  });
  root.onsubmit({ target: form, preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fields['[data-backup-folder]'].value, typedFolder, 'typed folder stays in the mounted input');
  assert.match(errorBox.textContent, /same physical disk as the bots/);
  assert.equal(app.backup.saveDraftFolder, typedFolder, 'draft is kept for the error-state re-render');
  const rerendered = panel.render(app);
  assert.match(rerendered, /data-backup-folder value="X:\\Synthetic\\SameDisk\\backup"/);
  assert.match(rerendered, /same physical disk as the bots/);
  assert.equal(rerendered.includes('X:\\Synthetic\\OldBackup'), false, 'old saved folder does not replace the typed value');

  // Real app API layer: a 409 refusal keeps the draft for the settings re-render.
  const sandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/backup/settings' && init.method === 'POST') {
      return jsonResponse(409, { ok: false, code: 'folder-invalid', reason: 'disk-probe-unavailable', error: 'backup folder is invalid' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  const failed = await sandbox.App.saveBackupSettings(
    { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: typedFolder },
    OWNER_SECRET,
    { draftFolder: typedFolder },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'folder-invalid');
  assert.equal(failed.reason, 'disk-probe-unavailable');
  assert.equal(sandbox.App.backup.saveDraftFolder, typedFolder);
  const appHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(appHtml, /data-backup-folder value="X:\\Synthetic\\SameDisk\\backup"/);
  assert.match(appHtml, /Could not verify physical disk separation/);
  assert.equal(JSON.stringify(sandbox.App.backup).includes(OWNER_SECRET), false, 'owner password is never stored with the draft');
});

test('Item 405: failed save preserves a leading-tab destination exactly on re-render', async () => {
  const typedFolder = '\tX:/Synthetic/Backup ';
  const app: any = makeApp('en', baseBackup({
    settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:/Synthetic/OldBackup', extraSharedRoots: [] },
  }));
  app.saveBackupSettings = () => {
    app.backup.saveError = { code: 'folder-invalid', reason: 'same-physical-disk', status: 409, warnings: [], locations: [], marker: null };
    return Promise.resolve({ ok: false, code: 'folder-invalid', reason: 'same-physical-disk', warnings: [] });
  };
  const root: any = {};
  panel.bind(root, app);
  const { form } = fakeSettingsForm({
    enabled: false, time: '03:00', cadence: 'daily', retentionDays: '14', folder: typedFolder, password: OWNER_SECRET,
  });
  root.onsubmit({ target: form, preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.backup.saveDraftFolder, typedFolder, 'draft keeps the leading tab and trailing space');
  const rerendered = panel.render(app);
  assert.equal(rerendered.includes('data-backup-folder value="' + typedFolder + '"'), true, 'escaped input keeps the exact typed draft');
  assert.equal(rerendered.includes('data-backup-folder value=""'), false, 'draft input is not cleared');
});

test('Item 405: notification-only save success keeps an earlier failed destination draft', async () => {
  let postCount = 0;
  const sandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/backup/settings' && init.method === 'POST') {
      postCount += 1;
      const body = init && init.body ? JSON.parse(init.body) : {};
      if (Object.prototype.hasOwnProperty.call(body.settings || {}, 'folder')) {
        return jsonResponse(409, { ok: false, code: 'folder-invalid', reason: 'same-physical-disk', error: 'backup folder is invalid' });
      }
      return jsonResponse(200, {
        ok: true,
        settings: { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: 'X:/Synthetic/Persisted', extraSharedRoots: [], notifyWindowsOnFailure: true },
        folder: { state: 'ok', folder: 'X:/Synthetic/Persisted', warnings: [] },
      });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  const typedFolder = '\tX:/Synthetic/Backup ';
  const failed = await sandbox.App.saveBackupSettings(
    { enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14, folder: typedFolder.trim() },
    OWNER_SECRET,
    { draftFolder: typedFolder },
  );
  assert.equal(failed.ok, false);
  assert.equal(sandbox.App.backup.saveDraftFolder, typedFolder);
  const saved = await sandbox.App.saveBackupSettings({ notifyWindowsOnFailure: true }, OWNER_SECRET);
  assert.equal(saved.ok, true);
  assert.equal(postCount, 2, 'notification-only save posted once after the failed folder save');
  assert.equal(sandbox.App.backup.saveDraftFolder, typedFolder, 'notification-only success leaves the folder draft intact');
  const html = panel.render(makeApp('en', sandbox.App.backup));
  assert.equal(html.includes('data-backup-folder value="' + typedFolder + '"'), true, 'failed destination draft still renders');
  assert.equal(html.includes('data-backup-folder value="X:/Synthetic/Persisted"'), false, 'persisted folder does not replace the failed draft');
});

test('Item 407: owner reauth on local bot list and preview prompts or shows accurate TH/EN copy, never bot-list-failed', async () => {
  const forbidden = 'อ่านรายการบอทในเครื่องไม่ได้';
  const readReauthTh = /ปลดล็อกการอ่านและตัวอย่างข้อมูลสำรองในเครื่อง/;
  const readReauthEn = /Enter the owner password to unlock local backup reads and previews/;

  const requiredBackup = baseBackup({
    localBotsLoaded: false,
    localBotsError: { code: 'OWNER_REAUTH_REQUIRED', reason: '', status: 403, warnings: [], locations: [], marker: null },
  });
  const requiredEn = panel.render(makeApp('en', requiredBackup));
  assert.match(requiredEn, readReauthEn);
  assert.equal(THAI.test(requiredEn), false);
  const requiredTh = panel.render(makeApp('th', requiredBackup));
  assert.match(requiredTh, readReauthTh);
  assert.equal(requiredTh.includes(forbidden), false, 'reauth error is not the bot list read failure');
  assert.equal(requiredTh.includes('local bot list could not be read'), false);

  const invalidBackup = baseBackup({
    localBotsLoaded: false,
    localBotsError: { code: 'OWNER_REAUTH_INVALID', reason: '', status: 403, warnings: [], locations: [], marker: null },
  });
  const invalidEn = panel.render(makeApp('en', invalidBackup));
  assert.match(invalidEn, /owner password is incorrect/i);
  assert.match(invalidEn, /unlock local backup reads and previews/i);
  const invalidTh = panel.render(makeApp('th', invalidBackup));
  assert.match(invalidTh, /รหัสผ่านเจ้าของเครื่องไม่ถูกต้อง/);
  assert.equal(invalidTh.includes(forbidden), false);

  const previewRequired = baseBackup({
    previewError: { code: 'OWNER_REAUTH_REQUIRED', reason: '', status: 403, warnings: [], locations: [], marker: null },
  });
  const previewRequiredTh = panel.render(makeApp('th', previewRequired));
  assert.match(previewRequiredTh, readReauthTh);
  assert.equal(previewRequiredTh.includes(forbidden), false);

  const pcOnly = baseBackup({
    localBotsError: { code: 'PC_ONLY_ACTION', reason: '', status: 403, warnings: [], locations: [], marker: null },
  });
  assert.match(panel.render(makeApp('en', pcOnly)), /owner PC only/);
  assert.match(panel.render(makeApp('th', pcOnly)), /เฉพาะเครื่องของเจ้าของ/);

  const realFailure = baseBackup({
    localBotsError: { code: 'BOT_LIST_FAILED', reason: '', status: 502, warnings: [], locations: [], marker: null },
  });
  assert.match(panel.render(makeApp('en', realFailure)), /local bot list could not be read/);
  assert.match(panel.render(makeApp('th', realFailure)), new RegExp(forbidden));

  const aliasBackup = baseBackup({
    previewError: { code: 'alias-collision', reason: '', status: 409, warnings: [], locations: [], marker: null },
  });
  const aliasEn = panel.render(makeApp('en', aliasBackup));
  assert.match(aliasEn, /alias collision/i);
  assert.equal(THAI.test(aliasEn), false);
  const aliasTh = panel.render(makeApp('th', aliasBackup));
  assert.match(aliasTh, /alias collision/);
  assert.equal(aliasTh.includes(forbidden), false);

  // App flow: cancelling the owner password prompt during the local read group
  // and during rules preview leaves clear reauth errors, not BOT_LIST_FAILED.
  let readPrompts = 0;
  const cancelSandbox = createAppSandbox(async (url) => {
    if (url === '/api/oabc/backup/settings' || url === '/api/oabc/backup/status'
      || url === '/api/oabc/write/interrupted' || url === '/api/oabc/bots'
      || url === '/api/oabc/write/preview') {
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  cancelSandbox.App.authenticated = true;
  cancelSandbox.App.tab = 'profile';
  cancelSandbox.App.renderView = () => {};
  cancelSandbox.App.requestOwnerPassword = async () => { readPrompts += 1; return null; };
  await cancelSandbox.App.loadBackup();
  assert.equal(readPrompts, 1, 'the owner password prompt is shown once for the read group');
  assert.equal(cancelSandbox.App.backup.localBotsError.code, 'OWNER_REAUTH_REQUIRED');
  assert.notEqual(cancelSandbox.App.backup.localBotsError.code, 'BOT_LIST_FAILED');
  const cancelHtmlTh = panel.render(makeApp('th', cancelSandbox.App.backup));
  assert.match(cancelHtmlTh, readReauthTh);
  assert.equal(cancelHtmlTh.includes(forbidden), false);
  const canceledPreview = await cancelSandbox.App.previewBackupWrite({ kind: 'rules', localBotId: 'bot_fixture', templateId: 'systems' });
  assert.equal(canceledPreview.ok, false);
  assert.equal(canceledPreview.code, 'OWNER_REAUTH_REQUIRED');
  assert.equal(readPrompts, 2, 'rules preview asks for the owner password');
  assert.equal(cancelSandbox.App.backup.previewError.code, 'OWNER_REAUTH_REQUIRED');
  const cancelPreviewHtml = panel.render(makeApp('th', cancelSandbox.App.backup));
  assert.match(cancelPreviewHtml, readReauthTh);
  assert.equal(cancelPreviewHtml.includes(forbidden), false);

  // App flow: a wrong owner password at grant minting surfaces the incorrect
  // password copy, never the bot list read failure.
  const wrongSandbox = createAppSandbox(async (url) => {
    if (url === '/api/oabc/owner-reauth') {
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_INVALID', error: 'owner password is incorrect' });
    }
    if (url === '/api/oabc/backup/settings' || url === '/api/oabc/backup/status'
      || url === '/api/oabc/write/interrupted' || url === '/api/oabc/bots') {
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  wrongSandbox.App.authenticated = true;
  wrongSandbox.App.tab = 'profile';
  wrongSandbox.App.renderView = () => {};
  let wrongPrompts = 0;
  wrongSandbox.App.requestOwnerPassword = async () => { wrongPrompts += 1; return 'Wrong-Owner-Password-1'; };
  await wrongSandbox.App.loadBackup();
  assert.equal(wrongPrompts, 1);
  assert.equal(wrongSandbox.App.backup.localBotsError.code, 'OWNER_REAUTH_INVALID');
  const wrongHtml = panel.render(makeApp('en', wrongSandbox.App.backup));
  assert.match(wrongHtml, /owner password is incorrect/i);
  assert.match(wrongHtml, /unlock local backup reads and previews/i);
  assert.equal(wrongHtml.includes('local bot list could not be read'), false);

  // App flow: an unallowlisted preview code would collapse to generic; the
  // target-resolution reasons stay distinct and localized.
  const aliasSandbox = createAppSandbox(async (url) => {
    if (url === '/api/oabc/write/preview') {
      return jsonResponse(409, { ok: false, code: 'alias-collision', error: 'local bot home spelling does not match the on-disk name' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  aliasSandbox.App.authenticated = true;
  aliasSandbox.App.tab = 'profile';
  aliasSandbox.App.renderView = () => {};
  const aliasPreview = await aliasSandbox.App.previewBackupWrite({ kind: 'rules', localBotId: 'bot_fixture', templateId: 'systems' });
  assert.equal(aliasPreview.ok, false);
  assert.equal(aliasPreview.code, 'alias-collision');
  assert.equal(aliasSandbox.App.backup.previewError.code, 'alias-collision');
  const aliasAppHtml = panel.render(makeApp('en', aliasSandbox.App.backup));
  assert.match(aliasAppHtml, /alias collision/i);
  assert.doesNotMatch(aliasAppHtml, /The preview could not be prepared\./);
});

test('Item 412 A M-1: rejected owner unlock is never cached across reads, password change or leaving Legacy', async () => {
  const grant = 'b'.repeat(43);
  const mintBodies: any[] = [];
  const ownerFetch = (mintLog: any[], extra?: (url: string, init: any) => any) => async (url: string, init: any) => {
    if (url === '/api/oabc/owner-reauth') {
      const body = init && init.body ? JSON.parse(init.body) : {};
      mintLog.push(body);
      if (body.currentPassword === 'Wrong-Owner-Pass-1' || body.currentPassword === 'Cached-Before-Change-1'
        || body.currentPassword === 'Cached-Before-Change-2' || body.currentPassword === 'Cached-Before-Leave-1') {
        return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_INVALID', error: 'owner password is incorrect' });
      }
      return jsonResponse(200, { ok: true, grant, operation: body.operation, expiresAt: '2026-12-22T00:00:00.000Z' });
    }
    if (url === '/api/oabc/bots') {
      const headers = (init && init.headers) || {};
      if (headers['x-oabc-reauth'] === grant) return jsonResponse(200, { ok: true, bots: [] });
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
    }
    if (extra) {
      const handled = extra(url, init);
      if (handled) return handled;
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  };

  // Cached invalid password: submitted once, cleared immediately, and the next
  // read prompts again without replaying the cached value.
  const cachedSandbox = createAppSandbox(ownerFetch(mintBodies));
  cachedSandbox.App.authenticated = true;
  cachedSandbox.App.tab = 'profile';
  cachedSandbox.App.renderView = () => {};
  cachedSandbox.App.rememberOwnerPassword('Wrong-Owner-Pass-1');
  let prompts = 0;
  cachedSandbox.App.requestOwnerPassword = async () => { prompts += 1; return null; };
  const first = await cachedSandbox.App.loadOabcBots();
  assert.equal(first.ok, false);
  assert.equal(prompts, 1);
  assert.equal(mintBodies.length, 1);
  assert.equal(mintBodies[0].currentPassword, 'Wrong-Owner-Pass-1');
  await cachedSandbox.App.loadOabcBots();
  assert.equal(mintBodies.length, 1, 'the rejected cached password is never resubmitted');
  assert.equal(prompts, 2, 'the second read asks the owner again');

  // Fresh-prompt wrong password: the mint rejection must clear the value the
  // prompt just stored, so a later read does not submit it again.
  const freshMint: any[] = [];
  const fresh = createAppSandbox(ownerFetch(freshMint));
  fresh.App.authenticated = true;
  fresh.App.tab = 'profile';
  fresh.App.renderView = () => {};
  let freshPrompts = 0;
  fresh.App.requestOwnerPassword = async () => {
    freshPrompts += 1;
    return freshPrompts === 1 ? 'Wrong-Owner-Pass-1' : null;
  };
  await fresh.App.loadOabcBots();
  assert.equal(freshMint.length, 1);
  assert.equal(fresh.App.backup.localBotsError.code, 'OWNER_REAUTH_INVALID');
  await fresh.App.loadOabcBots();
  assert.equal(freshPrompts, 2);
  assert.equal(freshMint.length, 1, 'fresh wrong password is not cached');
  assert.equal(JSON.stringify(fresh.App.backup).includes('Wrong-Owner-Pass-1'), false);
  assert.equal(JSON.stringify(fresh.storage.store).includes('Wrong-Owner-Pass-1'), false);

  // changePassword clears the cache regardless of signOutAllDevices.
  const changeMint: any[] = [];
  const changeSandbox = createAppSandbox(ownerFetch(changeMint, (url, init) => {
    if (url === '/api/change-password' && init.method === 'POST') return jsonResponse(200, { ok: true });
    return null;
  }));
  changeSandbox.App.authenticated = true;
  changeSandbox.App.tab = 'profile';
  changeSandbox.App.renderView = () => {};
  changeSandbox.App.rememberOwnerPassword('Cached-Before-Change-1');
  await changeSandbox.App.changePassword({ currentPassword: 'Old-Pass-1', newPassword: 'New-Pass-1', signOutAllDevices: false });
  changeSandbox.App.requestOwnerPassword = async () => null;
  await changeSandbox.App.loadOabcBots();
  assert.equal(changeMint.length, 0, 'changePassword clears the cached owner password');

  const signOutMint: any[] = [];
  const signOutSandbox = createAppSandbox(ownerFetch(signOutMint, (url, init) => {
    if (url === '/api/change-password' && init.method === 'POST') return jsonResponse(200, { ok: true });
    return null;
  }));
  signOutSandbox.App.authenticated = true;
  signOutSandbox.App.tab = 'profile';
  signOutSandbox.App.renderView = () => {};
  signOutSandbox.App.rememberOwnerPassword('Cached-Before-Change-2');
  await signOutSandbox.App.changePassword({ currentPassword: 'Old-Pass-1', newPassword: 'New-Pass-2', signOutAllDevices: true });
  signOutSandbox.App.requestOwnerPassword = async () => null;
  await signOutSandbox.App.loadOabcBots();
  assert.equal(signOutMint.length, 0, 'signOutAllDevices path also clears the cache');

  // Leaving Legacy for OABC: oabc.js showOabc calls clearAutopickPreview().
  const oabcSource = fs.readFileSync(path.join(projectRoot, 'public', 'oabc.js'), 'utf8');
  const showOabc = oabcSource.match(/function showOabc\(\)[\s\S]*?\n    \}/)?.[0] || '';
  assert.match(showOabc, /clearAutopickPreview/);
  const leaveMint: any[] = [];
  const leaveSandbox = createAppSandbox(ownerFetch(leaveMint));
  leaveSandbox.App.authenticated = true;
  leaveSandbox.App.tab = 'settings';
  leaveSandbox.App.renderView = () => {};
  leaveSandbox.App.rememberOwnerPassword('Cached-Before-Leave-1');
  leaveSandbox.App.clearAutopickPreview();
  leaveSandbox.App.requestOwnerPassword = async () => null;
  await leaveSandbox.App.loadOabcBots();
  assert.equal(leaveMint.length, 0, 'leaving Legacy clears the cached owner password');

  // Routine Legacy profile edits/touch keep the accepted unlock; only explicit
  // credential boundaries evict it.
  const touchMint: any[] = [];
  const touchGrant = 'c'.repeat(43);
  const touchSandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/owner-reauth') {
      const body = init && init.body ? JSON.parse(init.body) : {};
      touchMint.push(body);
      if (body.currentPassword === 'Cached-Before-Touch-1') {
        return jsonResponse(200, { ok: true, grant: touchGrant, operation: body.operation, expiresAt: '2026-12-22T00:00:00.000Z' });
      }
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_INVALID', error: 'owner password is incorrect' });
    }
    if (url === '/api/oabc/bots') {
      const headers = (init && init.headers) || {};
      if (headers['x-oabc-reauth'] === touchGrant) return jsonResponse(200, { ok: true, bots: [] });
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  touchSandbox.App.authenticated = true;
  touchSandbox.App.tab = 'profile';
  touchSandbox.App.renderView = () => {};
  const profileEditorSource = fs.readFileSync(path.join(projectRoot, 'public', 'components', 'profile-editor-state.js'), 'utf8');
  vm.runInNewContext(profileEditorSource, touchSandbox.sandbox, { filename: 'profile-editor-state.js' });
  const editorApi = touchSandbox.sandbox.OrcaProfileEditorState;
  let editorState = editorApi.createState({ language: 'en' });
  editorState = editorApi.transition(editorState, { type: 'reloadStart' }).state;
  const reloadPending = editorState.reload.pending;
  const profileDraft = { id: 'p1', name: 'P1', departments: {} };
  editorState = editorApi.transition(editorState, {
    type: 'reloadSuccess',
    requestId: reloadPending.requestId,
    targetKey: reloadPending.key,
    profiles: [{ id: 'p1', label: 'P1', profile: profileDraft, revision: 'r1' }],
    selection: { known: true, activeId: 'p1', activeLabel: 'P1', revision: 'r1' },
    valid: true,
  }).state;
  touchSandbox.App.editor = editorState;
  touchSandbox.App.profile = profileDraft;
  touchSandbox.sandbox.OrcaRenderGate = {
    draw(root: any, paint: () => void) { if (typeof paint === 'function') paint(); },
    cancel() {},
    clearPasswords() { return false; },
  };
  touchSandbox.App.rememberOwnerPassword('Cached-Before-Touch-1');
  touchSandbox.App.touch();
  let touchPrompts = 0;
  touchSandbox.App.requestOwnerPassword = async () => { touchPrompts += 1; return null; };
  const touchLoaded = await touchSandbox.App.loadOabcBots();
  assert.equal(touchLoaded.ok, true, 'routine profile edit keeps the accepted owner unlock');
  assert.equal(touchMint.length, 1);
  assert.equal(touchMint[0].currentPassword, 'Cached-Before-Touch-1');
  assert.equal(touchPrompts, 0, 'no re-prompt after an ordinary profile edit');
});

test('Item 412 A M-2: rejected settings save retains every submitted draft field', async () => {
  const typedFolder = 'X:\\Synthetic\\DraftBackup';
  const rawTime = '\t04:15';
  const rawRetention = ' 30 ';
  const app: any = makeApp('en', baseBackup({
    settings: {
      enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14,
      folder: 'X:\\Synthetic\\OldBackup', extraSharedRoots: [], notifyWindowsOnFailure: false,
    },
  }));
  let capturedPatch: any = null;
  app.saveBackupSettings = (patch: any) => {
    capturedPatch = patch;
    app.backup.saveError = { code: 'folder-invalid', reason: 'same-physical-disk', status: 409, warnings: [], locations: [], marker: null };
    return Promise.resolve({ ok: false, code: 'folder-invalid', reason: 'same-physical-disk', warnings: [] });
  };
  const root: any = {};
  panel.bind(root, app);
  const { form } = fakeSettingsForm({
    enabled: true, time: rawTime, cadence: 'weekly', retentionDays: rawRetention, folder: typedFolder, password: OWNER_SECRET,
  });
  root.onsubmit({ target: form, preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(capturedPatch.time, '04:15', 'request payload uses the normalized time');
  assert.equal(capturedPatch.retentionDays, 30, 'request payload uses the normalized day count');
  assert.equal(JSON.stringify(app.backup.saveDraft), JSON.stringify({
    enabled: true, time: rawTime, cadence: 'weekly', retentionDays: rawRetention, folder: typedFolder,
  }));
  assert.equal(app.backup.saveDraftFolder, typedFolder);
  const rerendered = panel.render(app);
  assert.match(rerendered, /data-backup-enabled checked/);
  assert.equal(rerendered.includes('value="\t04:15"'), true, 'raw leading-tab time survives re-render');
  assert.match(rerendered, /<option value="weekly" selected>/);
  assert.equal(rerendered.includes('value=" 30 "'), true, 'raw retention input survives re-render');
  assert.match(rerendered, /data-backup-folder value="X:\\Synthetic\\DraftBackup"/);
  assert.match(rerendered, /same physical disk as the bots/);
  assert.equal(rerendered.includes('value="03:00"'), false, 'saved time does not replace the draft');
  assert.equal(rerendered.includes('value="14"'), false, 'saved retention does not replace the draft');

  // Real app API: rejected POST keeps the full draft, and a notification-only
  // save success does not wipe the unrelated failed settings draft.
  let postCount = 0;
  const sandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/backup/settings' && init.method === 'POST') {
      postCount += 1;
      const body = init && init.body ? JSON.parse(init.body) : {};
      if (Object.prototype.hasOwnProperty.call(body.settings || {}, 'folder')) {
        return jsonResponse(409, { ok: false, code: 'folder-invalid', reason: 'same-physical-disk', error: 'backup folder is invalid' });
      }
      return jsonResponse(200, {
        ok: true,
        settings: {
          enabled: false, time: '03:00', cadence: 'daily', retentionDays: 14,
          folder: 'X:/Synthetic/Persisted', extraSharedRoots: [], notifyWindowsOnFailure: true,
        },
        folder: { state: 'ok', folder: 'X:/Synthetic/Persisted', warnings: [] },
      });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  const failed = await sandbox.App.saveBackupSettings(
    { enabled: true, time: '04:15', cadence: 'weekly', retentionDays: 30, folder: typedFolder },
    OWNER_SECRET,
    { draftFolder: typedFolder, draft: { enabled: true, time: rawTime, cadence: 'weekly', retentionDays: rawRetention, folder: typedFolder } },
  );
  assert.equal(failed.ok, false);
  const draftAfterFailure = JSON.parse(JSON.stringify(sandbox.App.backup.saveDraft));
  assert.deepEqual(draftAfterFailure, {
    enabled: true, time: rawTime, cadence: 'weekly', retentionDays: rawRetention, folder: typedFolder,
  });
  const saved = await sandbox.App.saveBackupSettings({ notifyWindowsOnFailure: true }, OWNER_SECRET);
  assert.equal(saved.ok, true);
  assert.equal(postCount, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.App.backup.saveDraft)), draftAfterFailure);
  const appHtml = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(appHtml, /data-backup-enabled checked/);
  assert.equal(appHtml.includes('value="\t04:15"'), true, 'raw time draft survives the notification-only save');
  assert.match(appHtml, /<option value="weekly" selected>/);
  assert.equal(appHtml.includes('value=" 30 "'), true, 'raw retention draft survives the notification-only save');
  assert.match(appHtml, /data-backup-folder value="X:\\Synthetic\\DraftBackup"/);
});

test('Item 412 B M-2: main restore preview offers the verified pack selector with free-text fallback', () => {
  const packs = [
    {
      backupId: 'pack_complete1', botId: 'bot_fixture', category: 'daily-bots',
      createdAt: '2026-12-20T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'a'.repeat(64),
    },
    {
      backupId: 'pack_partial1', botId: 'bot_fixture', category: 'pre-change',
      createdAt: '2026-12-21T03:00:00.000Z', complete: false, partial: true, manifestSha256: 'b'.repeat(64),
    },
  ];
  const loaded = baseBackup({
    verifiedPacks: packs,
    verifiedPacksLoaded: true,
    verifiedPacksFor: { botId: 'bot_fixture', category: null },
    previewForm: { localBotId: 'bot_fixture', category: 'daily-bots', backupId: '' },
  });
  const html = panel.render(makeApp('en', loaded));
  const previewCard = html.slice(html.indexOf('data-backup-preview'), html.indexOf('data-backup-recovery'));
  assert.match(previewCard, /data-backup-packs-select/);
  assert.match(previewCard, /<option value="daily-bots\|pack_complete1"/);
  assert.match(previewCard, /<option value="pre-change\|pack_partial1"/);
  assert.match(previewCard, /data-backup-preview-category/);
  assert.match(previewCard, /data-backup-preview-backup-id/);
  assert.match(previewCard, /data-load-backup-packs/);
  assert.equal(THAI.test(html), false);

  const noPacks = panel.render(makeApp('en', baseBackup()));
  const noPacksPreview = noPacks.slice(noPacks.indexOf('data-backup-preview'), noPacks.indexOf('data-backup-recovery'));
  assert.match(noPacksPreview, /data-backup-preview-backup-id/);
  assert.match(noPacksPreview, /data-load-backup-packs/);
  assert.equal(noPacksPreview.includes('data-backup-packs-select'), false, 'no selector when no packs are loaded');

  // Packs fetched for bot_alpha are never offered while the target is bot_bravo.
  const crossBot = panel.render(makeApp('en', baseBackup({
    verifiedPacks: packs.map((pack) => ({ ...pack, botId: 'bot_alpha' })),
    verifiedPacksLoaded: true,
    verifiedPacksFor: { botId: 'bot_alpha', category: null },
    previewForm: { localBotId: 'bot_bravo', category: 'daily-bots', backupId: '' },
  })));
  const crossBotPreview = crossBot.slice(crossBot.indexOf('data-backup-preview'), crossBot.indexOf('data-backup-recovery'));
  assert.equal(crossBotPreview.includes('data-backup-packs-select'), false, 'packs for another bot are not offered');
  assert.equal(crossBotPreview.includes('pack_complete1'), false);
  assert.equal(crossBotPreview.includes('pack_partial1'), false);
  assert.match(crossBotPreview, /data-backup-preview-backup-id/);
  assert.match(crossBotPreview, /data-load-backup-packs/);

  // Choosing a pack in the main preview form fills the free-text fields.
  const previewForm: any = {
    category: { value: 'daily-bots' },
    backupId: { value: '' },
    querySelector: (selector: string) => selector === '[data-backup-preview-category]' ? previewForm.category
      : (selector === '[data-backup-preview-backup-id]' ? previewForm.backupId : null),
  };
  const select = {
    value: 'pre-change|pack_partial1',
    closest: (selector: string) => selector === '[data-backup-preview-form]' ? previewForm : null,
  };
  const app: any = makeApp('en', loaded);
  const root: any = {};
  panel.bind(root, app);
  root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-packs-select]',
      value: select.value,
      closest: select.closest,
    },
  });
  assert.equal(previewForm.category.value, 'pre-change');
  assert.equal(previewForm.backupId.value, 'pack_partial1');
  assert.equal(app.backup.previewForm.category, 'pre-change');
  assert.equal(app.backup.previewForm.backupId, 'pack_partial1');
});

test('Item 412 B M-2 round 2: mounted preview target change invalidates stale packs and pending queries clear old rows', async () => {
  const alphaPacks = [{
    backupId: 'pack_alpha1', botId: 'bot_alpha', category: 'daily-bots',
    createdAt: '2026-12-20T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'a'.repeat(64),
  }];
  const bravoPacks = [{
    backupId: 'pack_bravo1', botId: 'bot_bravo', category: 'daily-bots',
    createdAt: '2026-12-22T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'b'.repeat(64),
  }];
  const makeMounted = () => {
    const backup = baseBackup({
      verifiedPacks: alphaPacks,
      verifiedPacksLoaded: true,
      verifiedPacksFor: { botId: 'bot_alpha', category: null },
      previewForm: { localBotId: 'bot_alpha', category: 'daily-bots', backupId: '' },
      localBots: [
        { botId: 'bot_alpha', name: 'Alpha', status: 'resolved' },
        { botId: 'bot_bravo', name: 'Bravo', status: 'resolved' },
      ],
      localBotsLoaded: true,
    });
    const app: any = makeApp('en', backup);
    const packSelect: any = {
      value: 'daily-bots|pack_alpha1',
      disabled: false,
      options: [{ value: 'daily-bots|pack_alpha1' }],
      attrs: {} as Record<string, string>,
      setAttribute(name: string, value: string) { this.attrs[name] = value; },
      remove(index: number) { this.options.splice(index, 1); },
    };
    const packsContainer: any = {
      innerHTML: '<select data-backup-packs-select><option value="daily-bots|pack_alpha1">alpha</option></select>',
      querySelector: (selector: string) => selector === '[data-backup-packs-select]' ? packSelect : null,
    };
    const botInput: any = { value: 'bot_alpha' };
    const categoryField: any = { value: 'daily-bots' };
    const backupIdField: any = { value: '' };
    const errorBox: any = { textContent: '', classList: { toggle() {} } };
    const form: any = {
      querySelector: (selector: string) => {
        if (selector === '[data-backup-preview-bot]') return botInput;
        if (selector === '[data-backup-preview-category]') return categoryField;
        if (selector === '[data-backup-preview-backup-id]') return backupIdField;
        if (selector === '[data-backup-packs]') return packsContainer;
        if (selector === '[data-backup-packs-select]') return packSelect;
        if (selector === '[data-backup-preview-form-error]') return errorBox;
        return null;
      },
      querySelectorAll: () => [],
    };
    const root: any = {};
    panel.bind(root, app);
    return { app, root, form, botInput, categoryField, backupIdField, packSelect, packsContainer };
  };

  // Dropdown change: the mounted stale selector is invalidated immediately and
  // a stale pack value is refused even if the handler still carries it.
  const mounted = makeMounted();
  const formClosest = (selector: string) => selector === '[data-backup-preview-form]' ? mounted.form : null;
  mounted.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-bots-select]',
      value: 'bot_bravo',
      closest: formClosest,
    },
  });
  assert.equal(mounted.botInput.value, 'bot_bravo');
  assert.equal(mounted.app.backup.previewForm.localBotId, 'bot_bravo');
  assert.equal(mounted.packSelect.disabled, true, 'stale pack select is disabled after dropdown change');
  assert.equal(mounted.packSelect.value, '');
  assert.equal(mounted.packSelect.options.length, 0, 'stale pack options are cleared');
  assert.equal(mounted.packsContainer.innerHTML.includes('pack_alpha1'), false, 'stale pack id is gone from the mounted selector');
  assert.match(mounted.packsContainer.innerHTML, /data-load-backup-packs data-backup-bot="bot_bravo"/);
  mounted.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-packs-select]',
      value: 'daily-bots|pack_alpha1',
      closest: formClosest,
    },
  });
  assert.equal(mounted.categoryField.value, 'daily-bots');
  assert.equal(mounted.backupIdField.value, '', 'stale pack id is refused after dropdown target change');
  assert.equal(mounted.app.backup.previewForm.backupId, '');

  // Direct input edit (input and change events) also invalidates the mounted selector.
  const typed = makeMounted();
  const typedClosest = (selector: string) => selector === '[data-backup-preview-form]' ? typed.form : null;
  typed.root.oninput({
    target: {
      matches: (selector: string) => selector === '[data-backup-preview-bot]',
      value: 'bot_bravo',
      closest: typedClosest,
    },
  });
  assert.equal(typed.app.backup.previewForm.localBotId, 'bot_bravo');
  assert.equal(typed.packSelect.disabled, true, 'stale pack select is disabled after direct input edit');
  assert.equal(typed.packSelect.options.length, 0);
  assert.equal(typed.packsContainer.innerHTML.includes('pack_alpha1'), false);
  typed.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-packs-select]',
      value: 'daily-bots|pack_alpha1',
      closest: typedClosest,
    },
  });
  assert.equal(typed.backupIdField.value, '', 'stale pack id is refused after direct input edit');
  assert.equal(typed.app.backup.previewForm.backupId, '');

  const changed = makeMounted();
  const changedClosest = (selector: string) => selector === '[data-backup-preview-form]' ? changed.form : null;
  changed.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-preview-bot]',
      value: 'bot_bravo',
      closest: changedClosest,
    },
  });
  assert.equal(changed.packSelect.disabled, true, 'direct target change event also invalidates the selector');
  assert.equal(changed.packsContainer.innerHTML.includes('pack_alpha1'), false);

  // App API: starting a query for bot_bravo clears bot_alpha rows and the loaded
  // flag before awaiting, so an intermediate render never shows old packs.
  let resolveBravo: (value: any) => void = () => {};
  const sandbox = createAppSandbox(async (url: string) => {
    if (url.indexOf('/api/oabc/backup/packs') === 0) {
      if (url.indexOf('botId=bot_alpha') !== -1) return jsonResponse(200, { ok: true, packs: alphaPacks, skipped: [] });
      if (url.indexOf('botId=bot_bravo') !== -1) {
        return new Promise((resolve) => { resolveBravo = resolve; });
      }
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  const alphaLoaded = await sandbox.App.loadOabcBackupPacks({ botId: 'bot_alpha' });
  assert.equal(alphaLoaded.ok, true);
  assert.equal(sandbox.App.backup.verifiedPacks.length, 1);
  sandbox.App.backup.previewForm = { localBotId: 'bot_bravo', category: 'daily-bots', backupId: '' };
  const pending = sandbox.App.loadOabcBackupPacks({ botId: 'bot_bravo' });
  assert.equal(sandbox.App.backup.verifiedPacksLoading, true);
  assert.equal(sandbox.App.backup.verifiedPacksLoaded, false, 'pending query drops the stale loaded flag');
  assert.equal(sandbox.App.backup.verifiedPacks.length, 0, 'pending query clears stale rows');
  assert.equal(JSON.stringify(sandbox.App.backup.verifiedPacksFor), JSON.stringify({ botId: 'bot_bravo', category: null }));
  const pendingHtml = panel.render(makeApp('en', sandbox.App.backup));
  const pendingPreview = pendingHtml.slice(pendingHtml.indexOf('data-backup-preview'), pendingHtml.indexOf('data-backup-recovery'));
  assert.equal(pendingPreview.includes('pack_alpha1'), false, 'pending render never shows previous bot packs');
  assert.equal(pendingPreview.includes('data-backup-packs-select'), false);
  resolveBravo(jsonResponse(200, { ok: true, packs: bravoPacks, skipped: [] }));
  const bravoLoaded = await pending;
  assert.equal(bravoLoaded.ok, true);
  assert.equal(sandbox.App.backup.verifiedPacksLoaded, true);
  assert.equal(sandbox.App.backup.verifiedPacks.length, 1);
  const bravoHtml = panel.render(makeApp('en', sandbox.App.backup));
  const bravoPreview = bravoHtml.slice(bravoHtml.indexOf('data-backup-preview'), bravoHtml.indexOf('data-backup-recovery'));
  assert.match(bravoPreview, /pack_bravo1/);
  assert.equal(bravoPreview.includes('pack_alpha1'), false);
});

test('Item 412 B M-2 round 3: selected pack ID clears on target change while manual entry stays', async () => {
  const alphaPacks = [{
    backupId: 'pack_alpha1', botId: 'bot_alpha', category: 'daily-bots',
    createdAt: '2026-12-20T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'a'.repeat(64),
  }];
  const makeMounted = () => {
    const backup = baseBackup({
      verifiedPacks: alphaPacks,
      verifiedPacksLoaded: true,
      verifiedPacksFor: { botId: 'bot_alpha', category: null },
      previewForm: { localBotId: 'bot_alpha', category: 'daily-bots', backupId: '', selectedPackBotId: null },
      localBots: [
        { botId: 'bot_alpha', name: 'Alpha', status: 'resolved' },
        { botId: 'bot_bravo', name: 'Bravo', status: 'resolved' },
      ],
      localBotsLoaded: true,
    });
    const app: any = makeApp('en', backup);
    const previewCalls: any[] = [];
    app.previewBackupWrite = (payload: any) => { previewCalls.push(payload); return Promise.resolve({ ok: true }); };
    const packSelect: any = {
      value: '', disabled: false, options: [{ value: 'daily-bots|pack_alpha1' }],
      setAttribute() {},
      remove(index: number) { this.options.splice(index, 1); },
    };
    const packsContainer: any = {
      innerHTML: '',
      querySelector: (selector: string) => selector === '[data-backup-packs-select]' ? packSelect : null,
    };
    const botInput: any = { value: 'bot_alpha' };
    const categoryField: any = { value: 'daily-bots' };
    const backupIdField: any = { value: '' };
    const errorBox: any = { textContent: '', classList: { toggle() {} } };
    const form: any = {
      querySelector: (selector: string) => {
        if (selector === '[data-backup-preview-bot]') return botInput;
        if (selector === '[data-backup-preview-category]') return categoryField;
        if (selector === '[data-backup-preview-backup-id]') return backupIdField;
        if (selector === '[data-backup-packs]') return packsContainer;
        if (selector === '[data-backup-packs-select]') return packSelect;
        if (selector === '[data-backup-preview-form-error]') return errorBox;
        return null;
      },
      querySelectorAll: () => [],
    };
    const root: any = {};
    panel.bind(root, app);
    return { app, root, form, botInput, categoryField, backupIdField, errorBox, packSelect, packsContainer, previewCalls };
  };
  const selectPack = (mounted: any) => {
    mounted.root.onchange({
      target: {
        matches: (selector: string) => selector === '[data-backup-packs-select]',
        value: 'daily-bots|pack_alpha1',
        closest: (selector: string) => selector === '[data-backup-preview-form]' ? mounted.form : null,
      },
    });
  };
  const clickRestore = async (mounted: any) => {
    mounted.root.onclick({
      target: fakeClosableButton({ 'data-preview-backup-restore': true }, { selector: '[data-backup-preview-form]', value: mounted.form }),
    });
    await new Promise((resolve) => setImmediate(resolve));
  };

  // Select pack_alpha1 for bot_alpha, then switch via the local-bot dropdown.
  const dropdown = makeMounted();
  selectPack(dropdown);
  assert.equal(dropdown.backupIdField.value, 'pack_alpha1');
  assert.equal(dropdown.app.backup.previewForm.backupId, 'pack_alpha1');
  assert.equal(dropdown.app.backup.previewForm.selectedPackBotId, 'bot_alpha');
  dropdown.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-bots-select]',
      value: 'bot_bravo',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? dropdown.form : null,
    },
  });
  assert.equal(dropdown.botInput.value, 'bot_bravo');
  assert.equal(dropdown.backupIdField.value, '', 'visible backup id clears after dropdown target switch');
  assert.equal(dropdown.app.backup.previewForm.backupId, '', 'previewForm backup id clears after dropdown target switch');
  assert.equal(dropdown.app.backup.previewForm.selectedPackBotId, null);
  await clickRestore(dropdown);
  assert.equal(dropdown.previewCalls.length, 0, 'restore preview does not send bot_bravo with pack_alpha1');

  // Select pack_alpha1 for bot_alpha, then edit the target input directly.
  const typed = makeMounted();
  selectPack(typed);
  assert.equal(typed.app.backup.previewForm.selectedPackBotId, 'bot_alpha');
  typed.botInput.value = 'bot_bravo';
  typed.botInput.matches = (selector: string) => selector === '[data-backup-preview-bot]';
  typed.botInput.closest = (selector: string) => selector === '[data-backup-preview-form]' ? typed.form : null;
  typed.root.oninput({ target: typed.botInput });
  assert.equal(typed.backupIdField.value, '', 'visible backup id clears after direct target edit');
  assert.equal(typed.app.backup.previewForm.backupId, '', 'previewForm backup id clears after direct target edit');
  assert.equal(typed.app.backup.previewForm.selectedPackBotId, null);
  await clickRestore(typed);
  assert.equal(typed.previewCalls.length, 0, 'restore preview does not send bot_bravo with pack_alpha1 after direct edit');

  // Manual free-text backup ID entry is preserved when the target changes.
  const manual = makeMounted();
  selectPack(manual);
  manual.backupIdField.value = 'manual_pack_1';
  manual.backupIdField.matches = (selector: string) => selector === '[data-backup-preview-backup-id]';
  manual.root.oninput({ target: manual.backupIdField });
  assert.equal(manual.app.backup.previewForm.selectedPackBotId, null, 'manual entry clears the dropdown origin marker');
  assert.equal(manual.app.backup.previewForm.backupId, 'manual_pack_1');
  manual.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-bots-select]',
      value: 'bot_bravo',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? manual.form : null,
    },
  });
  assert.equal(manual.backupIdField.value, 'manual_pack_1', 'manual backup id is preserved across target change');
  assert.equal(manual.app.backup.previewForm.backupId, 'manual_pack_1');
});

test('Item 412 B M-2 round 4: restore submit rejects mismatched pack origin and rules preview preserves selection', async () => {
  const alphaPacks = [{
    backupId: 'pack_alpha1', botId: 'bot_alpha', category: 'daily-bots',
    createdAt: '2026-12-20T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'a'.repeat(64),
  }];
  const makeMounted = (previewForm?: any) => {
    const backup = baseBackup({
      verifiedPacks: alphaPacks,
      verifiedPacksLoaded: true,
      verifiedPacksFor: { botId: 'bot_alpha', category: null },
      previewForm: previewForm || { localBotId: 'bot_alpha', category: 'daily-bots', backupId: '', selectedPackBotId: null },
      localBots: [
        { botId: 'bot_alpha', name: 'Alpha', status: 'resolved' },
        { botId: 'bot_bravo', name: 'Bravo', status: 'resolved' },
      ],
      localBotsLoaded: true,
    });
    const app: any = makeApp('en', backup);
    const previewCalls: any[] = [];
    app.previewBackupWrite = (payload: any) => { previewCalls.push(payload); return Promise.resolve({ ok: true }); };
    const packSelect: any = {
      value: '', disabled: false, options: [{ value: 'daily-bots|pack_alpha1' }],
      setAttribute() {},
      remove(index: number) { this.options.splice(index, 1); },
    };
    const packsContainer: any = {
      innerHTML: '',
      querySelector: (selector: string) => selector === '[data-backup-packs-select]' ? packSelect : null,
    };
    const botInput: any = { value: backup.previewForm.localBotId };
    const templateField: any = { value: '' };
    const categoryField: any = { value: backup.previewForm.category || 'daily-bots' };
    const backupIdField: any = { value: backup.previewForm.backupId || '' };
    const errorBox: any = { textContent: '', classList: { toggle() {} } };
    const form: any = {
      querySelector: (selector: string) => {
        if (selector === '[data-backup-preview-bot]') return botInput;
        if (selector === '[data-backup-preview-template]') return templateField;
        if (selector === '[data-backup-preview-category]') return categoryField;
        if (selector === '[data-backup-preview-backup-id]') return backupIdField;
        if (selector === '[data-backup-packs]') return packsContainer;
        if (selector === '[data-backup-packs-select]') return packSelect;
        if (selector === '[data-backup-preview-form-error]') return errorBox;
        return null;
      },
      querySelectorAll: () => [],
    };
    const root: any = {};
    panel.bind(root, app);
    return { app, root, form, botInput, templateField, categoryField, backupIdField, errorBox, packSelect, packsContainer, previewCalls };
  };
  const clickPreview = async (mounted: any, attribute: string) => {
    mounted.root.onclick({
      target: fakeClosableButton({ [attribute]: true }, { selector: '[data-backup-preview-form]', value: mounted.form }),
    });
    await new Promise((resolve) => setImmediate(resolve));
  };

  // Direct submit guard: selectedPackBotId disagrees with the live target bot.
  const mismatch = makeMounted({
    localBotId: 'bot_alpha', category: 'daily-bots', backupId: 'pack_alpha1', selectedPackBotId: 'bot_alpha',
  });
  mismatch.botInput.value = 'bot_bravo';
  await clickPreview(mismatch, 'data-preview-backup-restore');
  assert.equal(mismatch.previewCalls.length, 0, 'mismatched pack origin never sends a restore preview');
  assert.equal(mismatch.backupIdField.value, '', 'visible backup id is cleared on mismatched restore submit');
  assert.equal(mismatch.app.backup.previewForm.backupId, '', 'previewForm backup id is cleared on mismatched restore submit');
  assert.equal(mismatch.app.backup.previewForm.selectedPackBotId, null);
  assert.match(mismatch.errorBox.textContent, /belongs to a different bot/i);

  // Select Alpha pack -> Rules preview -> switch to Bravo -> Restore preview.
  const flow = makeMounted();
  flow.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-packs-select]',
      value: 'daily-bots|pack_alpha1',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? flow.form : null,
    },
  });
  assert.equal(flow.app.backup.previewForm.backupId, 'pack_alpha1');
  assert.equal(flow.app.backup.previewForm.selectedPackBotId, 'bot_alpha');
  await clickPreview(flow, 'data-preview-backup-rules');
  assert.equal(flow.previewCalls.length, 0, 'rules preview requires an explicit template selection');
  assert.match(flow.errorBox.textContent, /Choose a rules template/);
  flow.templateField.value = 'systems';
  flow.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-preview-template]',
      value: 'systems',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? flow.form : null,
    },
  });
  assert.equal(flow.app.backup.previewForm.templateId, 'systems');
  await clickPreview(flow, 'data-preview-backup-rules');
  assert.equal(flow.previewCalls.length, 1);
  assert.equal(JSON.stringify(flow.previewCalls[0]), JSON.stringify({ kind: 'rules', localBotId: 'bot_alpha', templateId: 'systems' }));
  assert.equal(flow.app.backup.previewForm.backupId, 'pack_alpha1', 'rules preview preserves the mounted restore pack id');
  assert.equal(flow.app.backup.previewForm.selectedPackBotId, 'bot_alpha', 'rules preview preserves the pack origin marker');
  assert.equal(flow.backupIdField.value, 'pack_alpha1');
  flow.root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-bots-select]',
      value: 'bot_bravo',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? flow.form : null,
    },
  });
  assert.equal(flow.backupIdField.value, '', 'target switch after rules preview clears the visible backup id');
  assert.equal(flow.app.backup.previewForm.backupId, '');
  assert.equal(flow.app.backup.previewForm.selectedPackBotId, null);
  await clickPreview(flow, 'data-preview-backup-restore');
  assert.equal(flow.previewCalls.length, 1, 'restore preview after the switch sends no stale pack request');
  assert.equal(JSON.stringify(flow.previewCalls).includes('pack_alpha1'), false);
});

test('Item 412 B M-2 round 5: rules preview preserves a non-default restore category across redraw', async () => {
  const preChangePack = {
    backupId: 'pack_prechange1', botId: 'bot_alpha', category: 'pre-change',
    createdAt: '2026-12-20T03:00:00.000Z', complete: true, partial: false, manifestSha256: 'a'.repeat(64),
  };
  const backup = baseBackup({
    verifiedPacks: [preChangePack],
    verifiedPacksLoaded: true,
    verifiedPacksFor: { botId: 'bot_alpha', category: null },
    previewForm: { localBotId: 'bot_alpha', category: 'pre-change', backupId: '', selectedPackBotId: null },
    localBots: [{ botId: 'bot_alpha', name: 'Alpha', status: 'resolved' }],
    localBotsLoaded: true,
  });
  const app: any = makeApp('en', backup);
  const previewCalls: any[] = [];
  app.previewBackupWrite = (payload: any) => { previewCalls.push(payload); return Promise.resolve({ ok: true }); };
  const packSelect: any = {
    value: '', disabled: false, options: [{ value: 'pre-change|pack_prechange1' }],
    setAttribute() {},
    remove(index: number) { this.options.splice(index, 1); },
  };
  const packsContainer: any = {
    innerHTML: '',
    querySelector: (selector: string) => selector === '[data-backup-packs-select]' ? packSelect : null,
  };
  const botInput: any = { value: 'bot_alpha' };
  const templateField: any = { value: '' };
  const categoryField: any = { value: 'pre-change' };
  const backupIdField: any = { value: '' };
  const errorBox: any = { textContent: '', classList: { toggle() {} } };
  const form: any = {
    querySelector: (selector: string) => {
      if (selector === '[data-backup-preview-bot]') return botInput;
      if (selector === '[data-backup-preview-template]') return templateField;
      if (selector === '[data-backup-preview-category]') return categoryField;
      if (selector === '[data-backup-preview-backup-id]') return backupIdField;
      if (selector === '[data-backup-packs]') return packsContainer;
      if (selector === '[data-backup-packs-select]') return packSelect;
      if (selector === '[data-backup-preview-form-error]') return errorBox;
      return null;
    },
    querySelectorAll: () => [],
  };
  const root: any = {};
  panel.bind(root, app);
  root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-packs-select]',
      value: 'pre-change|pack_prechange1',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? form : null,
    },
  });
  assert.equal(app.backup.previewForm.category, 'pre-change');
  assert.equal(app.backup.previewForm.backupId, 'pack_prechange1');
  assert.equal(app.backup.previewForm.selectedPackBotId, 'bot_alpha');
  templateField.value = 'research';
  root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-preview-template]',
      value: 'research',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? form : null,
    },
  });
  assert.equal(app.backup.previewForm.templateId, 'research');
  root.onclick({
    target: fakeClosableButton({ 'data-preview-backup-rules': true }, { selector: '[data-backup-preview-form]', value: form }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(previewCalls.length, 1);
  assert.equal(JSON.stringify(previewCalls[0]), JSON.stringify({ kind: 'rules', localBotId: 'bot_alpha', templateId: 'research' }));
  assert.equal(app.backup.previewForm.category, 'pre-change', 'rules preview preserves the pre-change category');
  assert.equal(app.backup.previewForm.backupId, 'pack_prechange1');
  assert.equal(app.backup.previewForm.selectedPackBotId, 'bot_alpha');
  assert.equal(app.backup.previewForm.templateId, 'research');

  // Redraw from stored state keeps the pre-change category selected with the pack ID.
  const redrawn = panel.render(makeApp('en', app.backup));
  const redrawnPreview = redrawn.slice(redrawn.indexOf('data-backup-preview'), redrawn.indexOf('data-backup-recovery'));
  assert.match(redrawnPreview, /<option value="pre-change" selected>pre-change<\/option>/);
  assert.match(redrawnPreview, /<option value="research" selected>research<\/option>/);
  assert.match(redrawnPreview, /data-backup-preview-backup-id value="pack_prechange1"/);

  // Restore preview after the redraw submits the preserved pre-change category and ID.
  categoryField.value = 'pre-change';
  backupIdField.value = 'pack_prechange1';
  root.onclick({
    target: fakeClosableButton({ 'data-preview-backup-restore': true }, { selector: '[data-backup-preview-form]', value: form }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(previewCalls.length, 2);
  assert.equal(JSON.stringify(previewCalls[1]), JSON.stringify({
    kind: 'restore', localBotId: 'bot_alpha', pack: { category: 'pre-change', backupId: 'pack_prechange1' },
  }));
});

test('Item 190 R3: changing the Rules template invalidates the outstanding Rules preview and blocks stale confirmation', async () => {
  const makeRulesPreview = (templateId: string) => ({
    ok: true,
    kind: 'rules',
    binding: { kind: 'rules', localBotId: 'bot_alpha', templateId },
    diff: [{ path: 'SOUL.md', status: 'replace', bytes: 12, sha256: 'a'.repeat(64), before: { kind: 'file', bytes: 10, sha256: 'b'.repeat(64) } }],
    newer: [],
    removable: [],
    omissions: [],
  });
  const makeMounted = (templateId: string, preview?: any) => {
    const backup = baseBackup({
      localBots: [{ botId: 'bot_alpha', name: 'Alpha', status: 'resolved' }],
      localBotsLoaded: true,
      previewForm: { localBotId: 'bot_alpha', category: 'daily-bots', backupId: '', templateId },
      preview: preview || null,
      previewRequest: preview ? { kind: 'rules', localBotId: 'bot_alpha', templateId } : null,
    });
    const app: any = makeApp('en', backup);
    const previewCalls: any[] = [];
    const confirmCalls: any[] = [];
    let modalCalls = 0;
    let renders = 0;
    app.renderView = () => { renders += 1; };
    app.modal = () => { modalCalls += 1; return Promise.resolve(null); };
    app.previewBackupWrite = (payload: any) => {
      previewCalls.push(payload);
      app.backup.preview = makeRulesPreview(payload.templateId);
      app.backup.previewRequest = payload;
      return Promise.resolve({ ok: true, preview: app.backup.preview });
    };
    app.confirmBackupWrite = (binding: any, selection: any, password: string) => {
      confirmCalls.push({ binding, selection, password });
      return Promise.resolve({ ok: true, code: 'done' });
    };
    const botInput: any = { value: 'bot_alpha' };
    const templateField: any = { value: templateId };
    const categoryField: any = { value: 'daily-bots' };
    const backupIdField: any = { value: '' };
    const errorBox: any = { textContent: '', classList: { toggle() {} } };
    const form: any = {
      querySelector: (selector: string) => {
        if (selector === '[data-backup-preview-bot]') return botInput;
        if (selector === '[data-backup-preview-template]') return templateField;
        if (selector === '[data-backup-preview-category]') return categoryField;
        if (selector === '[data-backup-preview-backup-id]') return backupIdField;
        if (selector === '[data-backup-preview-form-error]') return errorBox;
        return null;
      },
      querySelectorAll: () => [],
    };
    const root: any = {};
    panel.bind(root, app);
    return {
      app, root, form, templateField, previewCalls, confirmCalls,
      getModalCalls: () => modalCalls, getRenders: () => renders,
    };
  };
  const selectTemplate = (mounted: any, value: string) => {
    mounted.templateField.value = value;
    mounted.root.onchange({
      target: {
        matches: (selector: string) => selector === '[data-backup-preview-template]',
        value,
        closest: (selector: string) => selector === '[data-backup-preview-form]' ? mounted.form : null,
      },
    });
  };
  const clickPreviewRules = async (mounted: any) => {
    mounted.root.onclick({
      target: fakeClosableButton({ 'data-preview-backup-rules': true }, { selector: '[data-backup-preview-form]', value: mounted.form }),
    });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const clickConfirm = async (mounted: any) => {
    mounted.root.onclick({
      target: fakeClosableButton({ 'data-confirm-backup-write': true }, { selector: '[data-backup-preview-form]', value: mounted.form }),
    });
    await new Promise((resolve) => setImmediate(resolve));
  };

  // Preview systems, then switch to research: preview cleared, confirm removed, no write.
  const research = makeMounted('systems');
  await clickPreviewRules(research);
  assert.equal(research.previewCalls.length, 1);
  assert.equal(JSON.stringify(research.previewCalls[0]), JSON.stringify({ kind: 'rules', localBotId: 'bot_alpha', templateId: 'systems' }));
  assert.equal(research.app.backup.preview.binding.templateId, 'systems');
  assert.equal(research.app.backup.previewRequest.templateId, 'systems');
  const afterPreviewHtml = panel.render(makeApp('en', research.app.backup));
  assert.match(afterPreviewHtml, /data-backup-diff/);
  assert.equal(/data-confirm-backup-write[^>]*disabled/.test(afterPreviewHtml), false, 'matching Rules preview is confirmable');

  selectTemplate(research, 'research');
  assert.equal(research.app.backup.previewForm.templateId, 'research');
  assert.equal(research.app.backup.preview, null, 'changing the Rules template clears the outstanding preview');
  assert.equal(research.app.backup.previewRequest, null, 'changing the Rules template clears the preview request binding');
  assert.equal(research.getRenders(), 1, 'template change redraws to remove the stale preview card');
  const afterResearchHtml = panel.render(makeApp('en', research.app.backup));
  assert.equal(afterResearchHtml.includes('data-confirm-backup-write'), false, 'stale Confirm write button is removed');
  assert.equal(afterResearchHtml.includes('data-backup-diff'), false);
  await clickConfirm(research);
  assert.equal(research.confirmCalls.length, 0, 'stale Systems preview cannot confirm after switching to research');
  assert.equal(research.getModalCalls(), 0, 'no owner prompt is opened for an invalidated preview');

  // Preview systems, then return the selector to the empty placeholder: invalidated as well.
  const cleared = makeMounted('systems', makeRulesPreview('systems'));
  selectTemplate(cleared, '');
  assert.equal(cleared.app.backup.previewForm.templateId, undefined);
  assert.equal(cleared.app.backup.preview, null, 'empty placeholder clears the outstanding Rules preview');
  assert.equal(cleared.app.backup.previewRequest, null);
  const afterEmptyHtml = panel.render(makeApp('en', cleared.app.backup));
  assert.equal(afterEmptyHtml.includes('data-confirm-backup-write'), false, 'empty selector leaves no Confirm write button');
  await clickConfirm(cleared);
  assert.equal(cleared.confirmCalls.length, 0, 'prior template cannot confirm after returning to the placeholder');
  assert.equal(cleared.getModalCalls(), 0);

  // Defense in depth: even a stale rendered preview with a mismatched selector cannot confirm or write.
  const stale = makeMounted('research', makeRulesPreview('systems'));
  const staleHtml = panel.render(makeApp('en', stale.app.backup));
  assert.match(staleHtml, /data-confirm-backup-write disabled/, 'mismatched preview/selector disables Confirm write');
  await clickConfirm(stale);
  assert.equal(stale.confirmCalls.length, 0, 'mismatched preview/selector writes nothing');
  assert.equal(stale.getModalCalls(), 0);
  assert.equal(stale.app.backup.preview, null, 'stale preview is cleared on refused confirmation');
});

test('Item 190 R4: a deferred stale Rules preview response is discarded after switching templates', async () => {
  const pending: Array<{ templateId: string; resolve: () => void }> = [];
  const sandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/write/preview' && init && init.method === 'POST') {
      const body = JSON.parse(init.body);
      return await new Promise((resolve) => {
        pending.push({
          templateId: body.templateId,
          resolve: () => resolve(jsonResponse(200, {
            ok: true,
            kind: 'rules',
            binding: { kind: 'rules', localBotId: body.localBotId, templateId: body.templateId },
            diff: [{
              path: body.templateId === 'systems' ? 'SOUL.md' : 'AGENTS.md',
              status: 'replace', bytes: 12, sha256: 'a'.repeat(64),
              before: { kind: 'file', bytes: 10, sha256: 'b'.repeat(64) },
            }],
            newer: [], removable: [], omissions: [],
          })),
        });
      });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.canManage = () => true;
  let renders = 0;
  sandbox.App.renderView = () => { renders += 1; };
  sandbox.App.backup = baseBackup({
    localBots: [{ botId: 'bot_alpha', name: 'Alpha', status: 'resolved' }],
    localBotsLoaded: true,
    previewForm: { localBotId: 'bot_alpha', category: 'daily-bots', backupId: '', templateId: 'systems' },
  });
  const templateField: any = { value: 'systems' };
  const botInput: any = { value: 'bot_alpha' };
  const categoryField: any = { value: 'daily-bots' };
  const backupIdField: any = { value: '' };
  const errorBox: any = { textContent: '', classList: { toggle() {} } };
  const form: any = {
    querySelector: (selector: string) => {
      if (selector === '[data-backup-preview-bot]') return botInput;
      if (selector === '[data-backup-preview-template]') return templateField;
      if (selector === '[data-backup-preview-category]') return categoryField;
      if (selector === '[data-backup-preview-backup-id]') return backupIdField;
      if (selector === '[data-backup-preview-form-error]') return errorBox;
      return null;
    },
    querySelectorAll: () => [],
  };
  const root: any = {};
  panel.bind(root, sandbox.App);

  root.onclick({
    target: fakeClosableButton({ 'data-preview-backup-rules': true }, { selector: '[data-backup-preview-form]', value: form }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending.length, 1, 'systems preview request is in flight');
  assert.equal(pending[0].templateId, 'systems');
  assert.equal(sandbox.App.backup.previewLoading, true);
  assert.equal(sandbox.App.backup.previewRequest.templateId, 'systems');
  assert.equal(sandbox.App.backup.preview, null);

  templateField.value = 'research';
  root.onchange({
    target: {
      matches: (selector: string) => selector === '[data-backup-preview-template]',
      value: 'research',
      closest: (selector: string) => selector === '[data-backup-preview-form]' ? form : null,
    },
  });
  assert.equal(sandbox.App.backup.previewForm.templateId, 'research');
  assert.equal(sandbox.App.backup.previewRequest, null, 'template change invalidates the pending request');
  assert.equal(sandbox.App.backup.previewLoading, false, 'template change clears the pending preview loading state');
  assert.equal(renders, 1);

  pending[0].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sandbox.App.backup.preview, null, 'late systems response does not repopulate the preview');
  assert.equal(sandbox.App.backup.previewRequest, null, 'late systems response does not restore the stale request');
  assert.equal(sandbox.App.backup.previewError, null, 'late systems response does not set a stale error');
  assert.equal(sandbox.App.backup.previewForm.templateId, 'research');
  const html = panel.render(makeApp('en', sandbox.App.backup));
  assert.equal(html.includes('data-backup-diff'), false, 'stale systems diff does not reappear under research');
  assert.equal(html.includes('data-confirm-backup-write'), false, 'stale Confirm write does not reappear under research');
});

test('Item 190 R5: a stale Rules OWNER_REAUTH_REQUIRED neither prompts nor retries after switching templates', async () => {
  const mountPreview = (sandbox: any) => {
    sandbox.App.authenticated = true;
    sandbox.App.tab = 'profile';
    sandbox.App.canManage = () => true;
    sandbox.App.renderView = () => {};
    sandbox.App.backup = baseBackup({
      localBots: [{ botId: 'bot_alpha', name: 'Alpha', status: 'resolved' }],
      localBotsLoaded: true,
      previewForm: { localBotId: 'bot_alpha', category: 'daily-bots', backupId: '', templateId: 'systems' },
    });
    const templateField: any = { value: 'systems' };
    const botInput: any = { value: 'bot_alpha' };
    const categoryField: any = { value: 'daily-bots' };
    const backupIdField: any = { value: '' };
    const errorBox: any = { textContent: '', classList: { toggle() {} } };
    const form: any = {
      querySelector: (selector: string) => {
        if (selector === '[data-backup-preview-bot]') return botInput;
        if (selector === '[data-backup-preview-template]') return templateField;
        if (selector === '[data-backup-preview-category]') return categoryField;
        if (selector === '[data-backup-preview-backup-id]') return backupIdField;
        if (selector === '[data-backup-preview-form-error]') return errorBox;
        return null;
      },
      querySelectorAll: () => [],
    };
    const root: any = {};
    panel.bind(root, sandbox.App);
    const selectTemplate = (value: string) => {
      templateField.value = value;
      root.onchange({
        target: {
          matches: (selector: string) => selector === '[data-backup-preview-template]',
          value,
          closest: (selector: string) => selector === '[data-backup-preview-form]' ? form : null,
        },
      });
    };
    return { selectTemplate };
  };

  // Late 403 after the template selector changed: no owner prompt, no retry.
  const deferredFetches: Array<(response: any) => void> = [];
  const sandbox = createAppSandbox(async (url) => {
    if (url === '/api/oabc/write/preview') {
      return await new Promise((resolve) => { deferredFetches.push(resolve); });
    }
    if (url === '/api/oabc/owner-reauth') {
      return jsonResponse(200, { ok: true, grant: 'A'.repeat(43) });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  let prompts = 0;
  sandbox.App.requestOwnerPassword = async () => { prompts += 1; return null; };
  const { selectTemplate } = mountPreview(sandbox);
  const previewResult = sandbox.App.previewBackupWrite({ kind: 'rules', localBotId: 'bot_alpha', templateId: 'systems' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(deferredFetches.length, 1, 'systems preview request is in flight');
  assert.equal(sandbox.App.backup.previewRequest.templateId, 'systems');

  selectTemplate('research');
  assert.equal(sandbox.App.backup.previewRequest, null, 'template change invalidates the pending request');
  assert.equal(sandbox.App.backup.previewLoading, false);

  deferredFetches[0](jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' }));
  const stale = await previewResult;
  assert.equal(stale.ok, true);
  assert.equal(stale.stale, true);
  assert.equal(prompts, 0, 'a stale OWNER_REAUTH_REQUIRED does not open the owner password prompt');
  assert.equal(deferredFetches.length, 1, 'a stale OWNER_REAUTH_REQUIRED does not retry the preview');
  assert.equal(sandbox.fetchCalls.filter((call) => call.url === '/api/oabc/owner-reauth').length, 0);
  assert.equal(sandbox.App.backup.preview, null);
  assert.equal(sandbox.App.backup.previewError, null);
  assert.equal(sandbox.App.backup.previewForm.templateId, 'research');

  // Template changed while the owner prompt was open: no grant mint, no retry.
  const retryFetches: Array<(response: any) => void> = [];
  let promptFetches = 0;
  let resolvePassword: (value: string | null) => void = () => {};
  const retrySandbox = createAppSandbox(async (url) => {
    if (url === '/api/oabc/write/preview') {
      promptFetches += 1;
      if (promptFetches === 1) {
        return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
      }
      return await new Promise((resolve) => { retryFetches.push(resolve); });
    }
    if (url === '/api/oabc/owner-reauth') {
      return jsonResponse(200, { ok: true, grant: 'B'.repeat(43) });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  let retryPrompts = 0;
  retrySandbox.App.requestOwnerPassword = () => {
    retryPrompts += 1;
    return new Promise<string | null>((resolve) => { resolvePassword = resolve; });
  };
  const retryMount = mountPreview(retrySandbox);
  const retryResult = retrySandbox.App.previewBackupWrite({ kind: 'rules', localBotId: 'bot_alpha', templateId: 'systems' });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retryPrompts, 1, 'the owner prompt opens while the preview is still current');
  assert.equal(retrySandbox.App.backup.previewRequest.templateId, 'systems');

  retryMount.selectTemplate('research');
  assert.equal(retrySandbox.App.backup.previewRequest, null);
  resolvePassword(OWNER_SECRET);
  const canceledStale = await retryResult;
  assert.equal(canceledStale.ok, true);
  assert.equal(canceledStale.stale, true);
  assert.equal(promptFetches, 1, 'no preview retry is sent after the template changed while prompting');
  assert.equal(retryFetches.length, 0);
  assert.equal(retrySandbox.fetchCalls.filter((call) => call.url === '/api/oabc/owner-reauth').length, 0,
    'no owner grant is minted for an invalidated preview');
  assert.equal(retrySandbox.App.backup.preview, null);
  assert.equal(retrySandbox.App.backup.previewError, null);
  assert.equal(retrySandbox.App.backup.previewForm.templateId, 'research');
});

test('Item 412 C H-2: opening Legacy Settings fires no eager protected reads or owner prompts', async () => {
  const calls: string[] = [];
  const sandbox = createAppSandbox(async (url) => {
    calls.push(url);
    if (url === '/api/oabc/backup/settings' || url === '/api/oabc/backup/status'
      || url === '/api/oabc/write/interrupted' || url === '/api/oabc/bots') {
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  let prompts = 0;
  sandbox.App.requestOwnerPassword = async () => { prompts += 1; return null; };
  sandbox.App.setTab('settings');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 0, 'opening settings issues no protected backup reads');
  assert.equal(prompts, 0, 'opening settings never prompts for the owner password');
  assert.equal(sandbox.App.backup.loading, false);

  const html = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(html, /data-backup-unlock/);
  assert.match(html, /data-load-backup/);
  assert.match(html, /Unlock and load backup data/);
  assert.equal(THAI.test(html), false);

  let loads = 0;
  const clickApp: any = makeApp('en', sandbox.App.backup);
  clickApp.loadBackup = () => { loads += 1; return Promise.resolve(clickApp.backup); };
  const root: any = {};
  panel.bind(root, clickApp);
  root.onclick({ target: fakeClosableButton({ 'data-load-backup': true }) });
  assert.equal(loads, 1, 'the explicit unlock/load action starts reads only on click');
});

test('Item 412 C L-1/L-3/M-5: canceled prompt resets refresh, fresh profile hint and legacy language sync', async () => {
  const sandbox = createAppSandbox(async (url) => {
    if (url === '/api/oabc/backup/settings' || url === '/api/oabc/backup/status'
      || url === '/api/oabc/write/interrupted' || url === '/api/oabc/bots') {
      return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  let prompts = 0;
  sandbox.App.requestOwnerPassword = async () => { prompts += 1; return null; };
  const pending = sandbox.App.loadBackup();
  assert.equal(sandbox.App.backup.loading, true);
  await pending;
  assert.equal(sandbox.App.backup.loading, false, 'loading resets after prompt cancel');
  assert.equal(prompts, 1);
  const html = panel.render(makeApp('en', sandbox.App.backup));
  assert.match(html, /data-refresh-backup>/);
  assert.doesNotMatch(html, /data-refresh-backup[^>]*disabled/);
  assert.equal(html.includes('Refreshing…'), false);

  sandbox.App.setLegacyLanguage('en', { render: false });
  assert.equal(sandbox.sandbox.document.documentElement.lang, 'en');
  assert.equal(sandbox.storage.store['orca-legacy-lang'], 'en');
  assert.equal(sandbox.storage.store['oabc-lang'], 'en');
  sandbox.App.setLegacyLanguage('th', { render: false });
  assert.equal(sandbox.sandbox.document.documentElement.lang, 'th');
  assert.equal(sandbox.storage.store['oabc-lang'], 'th');

  const profileSection = appSource.slice(appSource.indexOf('function renderProfileView'), appSource.indexOf('function profileChoices'));
  assert.match(profileSection, /data-options-setup-hint/);
  assert.match(profileSection, /class="alert info"/);
  assert.doesNotMatch(profileSection, /alert danger/);
});

test('Item 407: valid 7-bot response populates all 7 directly selectable bot options', async () => {
  const days = [
    ['490fb637-8c42-4da6-9815-50c35eca4ba4', 'Friday'],
    ['b3a3a6f0-fad0-4959-bfa0-e6cce5365dbb', 'Saturday'],
    ['8d347843-460b-4376-afd8-a40d1e073a39', 'Monday'],
    ['11ebe7cd-c1f6-4a79-8b02-5a2fe8b2a18c', 'Sunday'],
    ['f2026fa4-702a-44a5-a6ac-8c5e9b69d193', 'Tuesday'],
    ['6124b39b-e9d0-42cb-8a53-7794d6e00fb5', 'Wednesday'],
    ['7d5a881e-e1a0-451f-954f-fc430f7d7d8f', 'Thursday'],
  ] as const;
  const bots = days.map(([botId, name]) => ({ botId, name, status: 'resolved' }));
  const rendered = panel.render(makeApp('en', baseBackup({ localBots: bots, localBotsLoaded: true })));
  assert.match(rendered, /data-backup-bots-select/);
  assert.equal(rendered.includes('data-backup-bots-error'), false);
  for (const [botId, name] of days) {
    assert.match(rendered,
      new RegExp('<option value="' + botId + '" data-bot-status="resolved">' + name + ' · ' + botId + ' — Resolved</option>'));
  }
  const resolvedOptions = rendered.match(/<option value="[^"]+" data-bot-status="resolved">/g) || [];
  assert.equal(resolvedOptions.length, 7, 'all 7 bots are directly selectable options');
  assert.equal(/<option value="[^"]+" data-bot-status="resolved" disabled/.test(rendered), false);
  const renderedTh = panel.render(makeApp('th', baseBackup({ localBots: bots, localBotsLoaded: true })));
  const resolvedThOptions = renderedTh.match(/<option value="[^"]+" data-bot-status="resolved">/g) || [];
  assert.equal(resolvedThOptions.length, 7, 'Thai rendering also keeps all 7 selectable options');

  // App API: the grant prompt flow loads all 7 bots and keeps them selectable.
  const mintBodies: any[] = [];
  const grant = 'a'.repeat(43);
  const sandbox = createAppSandbox(async (url, init) => {
    if (url === '/api/oabc/owner-reauth' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      mintBodies.push(body);
      return jsonResponse(200, { ok: true, grant, operation: body.operation, expiresAt: '2026-12-22T00:00:00.000Z' });
    }
    if (url === '/api/oabc/bots') {
      const headers = (init && init.headers) || {};
      if (headers['x-oabc-reauth'] !== grant) {
        return jsonResponse(403, { ok: false, code: 'OWNER_REAUTH_REQUIRED', error: 'owner re-authentication is required for this action' });
      }
      return jsonResponse(200, { ok: true, bots });
    }
    return jsonResponse(404, { ok: false, code: 'NOT_FOUND' });
  });
  sandbox.App.authenticated = true;
  sandbox.App.tab = 'profile';
  sandbox.App.renderView = () => {};
  let prompts = 0;
  sandbox.App.requestOwnerPassword = async () => { prompts += 1; return 'Correct-Owner-Pass-1'; };
  const loaded = await sandbox.App.loadOabcBots();
  assert.equal(loaded.ok, true);
  assert.equal(prompts, 1, 'the bot list asks once for the owner password');
  assert.equal(mintBodies.length, 1);
  assert.equal(mintBodies[0].operation, 'oabc-bots');
  assert.equal(mintBodies[0].currentPassword, 'Correct-Owner-Pass-1');
  assert.equal(sandbox.App.backup.localBotsLoaded, true);
  assert.equal(sandbox.App.backup.localBots.length, 7);
  assert.equal(sandbox.App.backup.localBotsError, null);
  assert.equal(JSON.stringify(sandbox.App.backup).includes('Correct-Owner-Pass-1'), false, 'owner password is never stored');
  const appHtml = panel.render(makeApp('en', sandbox.App.backup));
  const appOptions = appHtml.match(/<option value="[^"]+" data-bot-status="resolved">/g) || [];
  assert.equal(appOptions.length, 7);
  for (const [botId, name] of days) {
    assert.match(appHtml, new RegExp('<option value="' + botId + '"[^>]*>' + name + ' · ' + botId));
  }
});

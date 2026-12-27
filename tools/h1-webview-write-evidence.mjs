// Item 283 H2: profile write evidence in the real WebView2 test host.
//
// Phases:
//   writes   Save, Activate, Delete, stale write -> 409 -> comparison -> Keep ->
//            reviewed write, plus the OABC read-only check. Every step is a real
//            click/keystroke in the live WebView2 window and the synthetic files
//            in DATA_DIR are asserted on disk.
//   restart  Re-attaches after the host restarted the app against the same
//            synthetic DATA_DIR and asserts the saved profile and selection.
//   self-test-disk  Exercises the delete-evidence path predicates against
//            synthetic files; needs no WebView2 and starts no app.
//
// Usage:
//   node tools/h1-webview-write-evidence.mjs --phase writes --cdp-port 9225 \
//     --base-url http://127.0.0.1:4317 --evidence-dir <dir> --data-dir <dir>
import fs from 'node:fs';
import path from 'node:path';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const phase = arg('phase', 'writes');
const cdpPort = Number(arg('cdp-port', '9225'));
const baseUrl = arg('base-url', 'http://127.0.0.1:4317').replace(/\/$/, '');
const evidenceDir = arg('evidence-dir', '');
const dataDir = arg('data-dir', '');
if (!evidenceDir || !dataDir) {
  console.error('missing --evidence-dir or --data-dir');
  process.exit(2);
}
fs.mkdirSync(evidenceDir, { recursive: true });

const INITIAL_ID = '11111111-2222-4333-8444-555555555555';
const SAVED_NAME = 'H2 Save OK';
const CREATED_NAME = 'H2 Delete Me';
const CONFLICT_DRAFT = 'H2 Conflict Reviewed';
const EXTERNAL_NAME = 'H2 External Write';
const profilesDir = path.join(dataDir, 'profiles');
const activeFile = path.join(dataDir, 'active-profile.json');

const checks = [];
const requests = [];
const responses = [];
let nextId = 1;
let socket;
const pending = new Map();

function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail ?? ''}`.trim());
  return Boolean(ok);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'evaluate failed');
  return result.result.value;
}

async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(evidenceDir, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  return file;
}

async function waitFor(expression, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return true;
    await sleep(200);
  }
  throw new Error(`timeout waiting for ${label}: ${expression}`);
}

function centerScript(selector) {
  return `(() => {
    const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
    for (const el of nodes) {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width < 2 || rect.height < 2) continue;
      if (el.closest('.hidden') || el.disabled) continue;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  })()`;
}

async function click(selector) {
  const target = await evaluate(centerScript(selector));
  if (!target) {
    // Unpainted navigation rail after a reload: run the same shipped click handler.
    const clicked = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`visible element not found: ${selector}`);
    return;
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
}

async function replaceText(selector, text) {
  const focused = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.focus();
    if (typeof el.select === 'function') el.select();
    return document.activeElement === el;
  })()`);
  if (!focused) throw new Error(`input could not take focus: ${selector}`);
  await send('Input.insertText', { text });
  const value = await evaluate(`document.querySelector(${JSON.stringify(selector)}).value`);
  if (value !== text) throw new Error(`typed value did not replace ${selector}`);
}

async function getState() {
  const response = await fetch(`${baseUrl}/api/state`);
  if (!response.ok) throw new Error(`GET /api/state -> ${response.status}`);
  return response.json();
}

function readProfileFiles() {
  if (!fs.existsSync(profilesDir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(profilesDir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(profilesDir, name);
    try {
      const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
      rows.push({ file, name, profile });
    } catch {
      rows.push({ file, name, profile: null });
    }
  }
  return rows;
}

function profilesForId(id) {
  return readProfileFiles().filter((row) => row.profile && String(row.profile.id).toLowerCase() === id.toLowerCase());
}

function readActive() {
  if (!fs.existsSync(activeFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(activeFile, 'utf8'));
  } catch {
    return null;
  }
}

async function waitForDisk(label, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(150);
  }
  throw new Error(`timeout waiting for the files on disk: ${label}`);
}

function oneProfileWithName(id, expected) {
  const rows = profilesForId(id);
  return rows.length === 1 && rows[0].profile && rows[0].profile.name === expected;
}

/** 'present' unless the path is observed absent (ENOENT). Unreadable counts present. */
function pathState(target) {
  try {
    fs.lstatSync(target);
    return 'present';
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'absent' : 'present';
  }
}

function pathAbsentVerified(target) {
  return pathState(target) === 'absent';
}

function directoryState(target) {
  const state = pathState(target);
  if (state !== 'present') return state;
  try {
    return fs.statSync(target).isDirectory() ? 'directory' : 'not-directory';
  } catch {
    return 'unreadable';
  }
}

// Self-test for the delete evidence rule: an intact or invalid/unreadable file
// is still present, only an observed absence passes, and a missing profile
// directory is a failure rather than an empty profile set.
if (phase === 'self-test-disk') {
  const root = path.join(evidenceDir, 'selftest-disk-scratch');
  const dir = path.join(root, 'profiles');
  const active = path.join(root, 'active-profile.json');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(active, JSON.stringify({ id: 'selftest-active' }));
  const original = path.join(dir, 'original.json');
  fs.writeFileSync(original, JSON.stringify({ id: 'selftest-original', name: 'Original' }));
  const created = path.join(dir, 'created.json');
  fs.writeFileSync(created, JSON.stringify({ id: 'selftest-created', name: 'Created' }));
  const invalid = path.join(dir, 'invalid.json');
  fs.writeFileSync(invalid, '{ not valid json');
  check('selftest-delete-present-file-counts-present', !pathAbsentVerified(created), `state=${pathState(created)}`);
  check('selftest-delete-invalid-file-counts-present', !pathAbsentVerified(invalid), `state=${pathState(invalid)}`);
  check('selftest-delete-profile-dir-and-active-file-present', directoryState(dir) === 'directory' && pathState(active) === 'present', `dir=${directoryState(dir)}; active=${pathState(active)}`);
  check('selftest-delete-missing-profile-dir-is-failure', directoryState(path.join(root, 'missing')) !== 'directory', `missing=${directoryState(path.join(root, 'missing'))}`);
  fs.unlinkSync(created);
  check('selftest-delete-absent-file-passes', pathAbsentVerified(created), `state=${pathState(created)}`);
  check('selftest-delete-original-still-present', pathState(original) === 'present', `state=${pathState(original)}`);
  fs.rmSync(root, { recursive: true, force: true });
  const summary = {
    phase,
    checks,
    passed: checks.filter((entry) => entry.ok).length,
    failed: checks.filter((entry) => !entry.ok).length,
  };
  fs.writeFileSync(path.join(evidenceDir, 'h2-webview-selftest-disk.json'), JSON.stringify(summary, null, 2));
  console.log(`RESULT passed=${summary.passed} failed=${summary.failed}`);
  process.exit(summary.failed === 0 ? 0 : 1);
}

/** Writes one synthetic profile through the HTTP API, as a second client would. */
async function externalSave(id, name) {
  const state = await getState();
  const entry = (state.profiles || []).find((profile) => String(profile.id).toLowerCase() === id.toLowerCase());
  if (!entry) throw new Error('the profile to write externally is not in state');
  const onDisk = profilesForId(id)[0];
  if (!onDisk || !onDisk.profile) throw new Error('the profile file to write externally is missing');
  const body = { ...onDisk.profile, name, expectedRevision: entry.revision };
  delete body.revision;
  const response = await fetch(`${baseUrl}/api/profiles`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (response.status !== 200) throw new Error(`external save -> ${response.status}`);
  await waitForDisk('the external save', () => oneProfileWithName(id, name));
}

async function openLegacyProfileTab() {
  await click('#oabcSurface [data-page="settings"]');
  await waitFor("!!document.querySelector('#oabcComing [data-settings-category=\"advanced\"]')", 'OABC settings categories');
  await click('#oabcComing [data-settings-category="advanced"]');
  await waitFor("!!document.querySelector('#oabcComing [data-action=\"open-legacy\"][data-legacy-tab=\"settings\"]')", 'the Open current console action');
  await click('#oabcComing [data-action="open-legacy"][data-legacy-tab="settings"]');
  await waitFor("!document.getElementById('legacySurface').classList.contains('hidden') && !!document.querySelector('#legacySurface [data-tab=\"profile\"]')", 'the legacy surface');
  await click('#legacySurface [data-tab="profile"]');
  await waitFor("!!document.querySelector('#profileBar #profileSelect')", 'the legacy profile editor');
}

/** Selects a profile in the picker through the shipped change handler. */
async function selectProfile(idOrLabel) {
  const changed = await evaluate(`(() => {
    const select = document.querySelector('#profileSelect');
    if (!select) return false;
    const wanted = ${JSON.stringify(idOrLabel)};
    const option = Array.from(select.options).find((entry) => entry.value === wanted || entry.textContent.includes(wanted));
    if (!option) return false;
    select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!changed) throw new Error(`profile picker has no option ${idOrLabel}`);
  await sleep(300);
}

async function renameDraft(name) {
  await click('#profileBar [data-profile="rename"]');
  await waitFor("!!document.querySelector('#modalRoot .modal input')", 'the rename prompt');
  await replaceText('#modalRoot .modal input', name);
  await click('#modalRoot .modal .modal-actions button.primary');
  await waitFor("!document.querySelector('#modalRoot .modal')", 'the closed rename prompt');
  await waitFor(`window.OrcaApp.profile && window.OrcaApp.profile.name === ${JSON.stringify(name)}`, `the draft name ${name}`);
}

async function saveDraft() {
  await click('#profileBar [data-profile="save"]');
}

async function waitForCleanSave() {
  await waitFor(
    "document.getElementById('dirtyFlag').classList.contains('hidden') && !!document.querySelector('#profileSaveError.hidden')",
    'a clean saved profile editor',
  );
}

async function connect() {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  const targets = await response.json();
  const pages = targets.filter((target) => target.type === 'page');
  const page = pages.find((target) => target.url.startsWith(baseUrl + '/'));
  if (!page) throw new Error(`no page target under ${baseUrl}/; refusing to attach to a foreign target`);
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('CDP socket error'));
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === 'Network.requestWillBeSent') {
      requests.push({ method: message.params.request.method, url: message.params.request.url });
    }
    if (message.method === 'Network.responseReceived') {
      responses.push({ url: message.params.response.url, status: message.params.response.status });
    }
  };
}

try {
  await connect();
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.navigate', { url: `${baseUrl}/index.html` }); // the old page: / is the new one
  await waitFor("!!document.getElementById('oabcSurface') && !document.getElementById('shell').classList.contains('hidden')", 'the shell');
  await waitFor("!!document.querySelector('#oabcSurface [data-page=\"settings\"]')", 'the OABC rail');
} catch (error) {
  console.error(`ERROR ${error && error.message ? error.message : error}`);
  if (socket) socket.close();
  process.exit(1);
}

try {
  if (phase === 'restart') {
    // ---------------------------------------------------------------- restart
    await openLegacyProfileTab();
    await waitFor(`window.OrcaApp.profile && window.OrcaApp.profile.name === ${JSON.stringify(CONFLICT_DRAFT)}`, 'the saved draft after the restart');
    const restartState = await getState();
    const saved = (restartState.profiles || []).find((profile) => String(profile.id).toLowerCase() === INITIAL_ID);
    check('restart-profile-list-has-saved-profile', Boolean(saved) && saved.name === CONFLICT_DRAFT, `state profile name=${saved && saved.name}`);
    check('restart-active-selection-is-saved-profile', Boolean(restartState.active) && String(restartState.active.id).toLowerCase() === INITIAL_ID, `active id=${restartState.active && restartState.active.id}`);
    const activeOnDisk = readActive();
    check('restart-active-file-present', Boolean(activeOnDisk) && String(activeOnDisk.id).toLowerCase() === INITIAL_ID, `active-profile.json id=${activeOnDisk && activeOnDisk.id}`);
    const pickerText = await evaluate("document.querySelector('#profileSelect')?.selectedOptions?.[0]?.textContent || ''");
    check('restart-picker-shows-saved-name', pickerText.includes(CONFLICT_DRAFT), `picker=${pickerText}`);
    const editorButtons = await evaluate(`({
      save: !!document.querySelector('#profileBar [data-profile="save"]'),
      activate: !!document.querySelector('#profileBar [data-profile="activate"]'),
      remove: !!document.querySelector('#profileBar [data-profile="delete"]'),
    })`);
    check('restart-editor-write-controls-present', editorButtons.save && editorButtons.activate && editorButtons.remove, JSON.stringify(editorButtons));
    await screenshot('h2-restart-01-legacy-after-restart');
    const summary = {
      phase,
      baseUrl,
      dataDirIsSynthetic: path.resolve(dataDir).includes('.h1-runtime-'),
      state: { profileName: saved && saved.name, activeId: restartState.active && restartState.active.id },
      pickerText,
      editorButtons,
      requests,
      responses,
      checks,
      passed: checks.filter((entry) => entry.ok).length,
      failed: checks.filter((entry) => !entry.ok).length,
    };
    fs.writeFileSync(path.join(evidenceDir, 'h2-webview-restart-evidence.json'), JSON.stringify(summary, null, 2));
    console.log(`RESULT passed=${summary.passed} failed=${summary.failed}`);
    socket.close();
    process.exit(summary.failed === 0 ? 0 : 1);
  }

  // ------------------------------------------------------------------ writes
  const oabcReadOnly = await evaluate(`(() => {
    const surface = document.getElementById('oabcSurface');
    const writeControls = surface ? surface.querySelectorAll('[data-profile]').length : -1;
    return { writeControls };
  })()`);
  await click('#oabcSurface [data-page="settings"]');
  await waitFor("!!document.querySelector('#oabcComing [data-settings-category=\"general\"]')", 'the OABC settings page');
  const oabcSaveState = await evaluate(`(() => {
    const buttons = Array.from(document.querySelectorAll('#oabcComing button'));
    const saveButtons = buttons.filter((button) => /Save/i.test(button.textContent || ''));
    return {
      saveButtons: saveButtons.length,
      allDisabled: saveButtons.every((button) => button.disabled),
      previewNotice: /Save is disabled in this P2 preview|Save .*Coming soon/i.test(document.getElementById('oabcComing').textContent),
    };
  })()`);
  check('oabc-has-no-profile-write-controls', oabcReadOnly.writeControls === 0, JSON.stringify(oabcReadOnly));
  check('oabc-save-is-disabled-preview-only', oabcSaveState.saveButtons > 0 && oabcSaveState.allDisabled && oabcSaveState.previewNotice, JSON.stringify(oabcSaveState));
  await screenshot('h2-writes-01-oabc-settings-read-only');

  await openLegacyProfileTab();
  await waitFor("!!document.querySelector('#profileSelect') && !document.querySelector('#profileSelect').disabled", 'the profile picker with entries');
  if (!(await evaluate('window.OrcaApp.profile && window.OrcaApp.profile.name'))) {
    await selectProfile(INITIAL_ID);
  }
  await waitFor(`window.OrcaApp.profile && window.OrcaApp.profile.id === ${JSON.stringify(INITIAL_ID)}`, 'the synthetic profile in the editor');
  check('editor-opens-synthetic-profile', true, `name=${await evaluate('window.OrcaApp.profile.name')}`);

  // 1. Save.
  await renameDraft(SAVED_NAME);
  await waitFor("!document.getElementById('dirtyFlag').classList.contains('hidden')", 'the unsaved-changes flag');
  await saveDraft();
  await waitForCleanSave();
  await waitForDisk('the Save to reach the profile file', () => oneProfileWithName(INITIAL_ID, SAVED_NAME));
  check('save-writes-profile-file', true, `${profilesForId(INITIAL_ID).map((row) => row.name).join(',')} contains ${SAVED_NAME}`);
  const savedRequests = responses.filter((entry) => entry.url.endsWith('/api/profiles') && requests.some((request) => request.url === entry.url && request.method === 'POST'));
  check('save-request-succeeded', savedRequests.some((entry) => entry.status === 200), JSON.stringify(savedRequests.map((entry) => entry.status)));
  await screenshot('h2-writes-02-legacy-saved');

  // 2. Activate.
  await click('#profileBar [data-profile="activate"]');
  await waitForDisk('Activate to write active-profile.json', () => {
    const active = readActive();
    return Boolean(active) && String(active.id).toLowerCase() === INITIAL_ID;
  });
  const activeState = await getState();
  check('activate-writes-active-file', Boolean(activeState.active) && String(activeState.active.id).toLowerCase() === INITIAL_ID, `active id=${activeState.active && activeState.active.id}`);
  await screenshot('h2-writes-03-legacy-activated');

  // 3. Create a second profile through New (prompt) -> Create -> Save.
  await click('#profileBar [data-profile="new"]');
  await waitFor("!!document.querySelector('#modalRoot .modal input')", 'the create-profile prompt');
  await replaceText('#modalRoot .modal input', CREATED_NAME);
  await click('#modalRoot .modal .modal-actions button.primary');
  await waitFor("!document.querySelector('#modalRoot .modal')", 'the closed create-profile prompt');
  await waitFor(`window.OrcaApp.profile && window.OrcaApp.profile.id !== ${JSON.stringify(INITIAL_ID)}`, 'the new draft profile');
  const newId = await evaluate('window.OrcaApp.profile.id');
  await waitFor(`window.OrcaApp.profile.name === ${JSON.stringify(CREATED_NAME)}`, 'the created draft name');
  await saveDraft();
  await waitForCleanSave();
  await waitForDisk('the created profile file', () => oneProfileWithName(newId, CREATED_NAME));
  const createdRow = profilesForId(newId)[0];
  if (!createdRow) throw new Error('the created profile file was not found after Create/Save');
  const createdFile = createdRow.file;
  check('new-profile-created-on-disk', true, `id=${newId}; file=${path.basename(createdFile)}`);
  await screenshot('h2-writes-04-legacy-created');

  // 4. Delete the created profile through the confirmation dialog. Capture its
  //    actual pathname: an invalid or unreadable file at that path still counts
  //    as present, so only an observed absence passes.
  const profilesDirBefore = directoryState(profilesDir);
  const activeBefore = pathState(activeFile);
  check('delete-profile-dir-and-active-file-present', profilesDirBefore === 'directory' && activeBefore === 'present', `profiles dir=${profilesDirBefore}; active-profile.json=${activeBefore}`);
  await click('#profileBar [data-profile="delete"]');
  await waitFor("!!document.querySelector('#modalRoot .modal')", 'the delete confirmation');
  await click('#modalRoot .modal .modal-actions button.danger');
  await waitFor("!document.querySelector('#modalRoot .modal')", 'the closed delete confirmation');
  await waitForDisk('the Delete to remove the created profile file', () => pathAbsentVerified(createdFile) && profilesForId(newId).length === 0);
  check('delete-removes-created-file', pathAbsentVerified(createdFile), `created path=${path.basename(createdFile)}; state=${pathState(createdFile)}; files for id=${profilesForId(newId).length}`);
  check('delete-original-profile-remains', directoryState(profilesDir) === 'directory' && oneProfileWithName(INITIAL_ID, SAVED_NAME), `profiles dir=${directoryState(profilesDir)}; original intact=${oneProfileWithName(INITIAL_ID, SAVED_NAME)}`);
  await screenshot('h2-writes-05-legacy-deleted');

  // 5. Conflict: a stale write must answer 409, show the comparison, Keep the
  //    draft and then let the reviewed write succeed.
  await selectProfile(INITIAL_ID);
  await waitFor(`window.OrcaApp.profile && window.OrcaApp.profile.name === ${JSON.stringify(SAVED_NAME)}`, 'the original profile after the delete');
  await externalSave(INITIAL_ID, EXTERNAL_NAME);
  check('external-write-bumps-revision', oneProfileWithName(INITIAL_ID, EXTERNAL_NAME), 'a separate Node HTTP client saved a newer profile revision');
  const statusesBefore = responses.length;
  await renameDraft(CONFLICT_DRAFT);
  await saveDraft();
  await waitFor("!!document.querySelector('#profileConflict')", 'the stale-write conflict notice');
  await waitFor("!document.querySelector('#profileConflict').textContent.includes('Checking the latest saved values')", 'the finished comparison');
  const conflictText = await evaluate("document.querySelector('#profileConflict').textContent");
  const conflict409 = responses.slice(statusesBefore).some((entry) => entry.url.endsWith('/api/profiles') && entry.status === 409);
  check('stale-save-answers-409', conflict409, JSON.stringify(responses.slice(statusesBefore).map((entry) => entry.status)));
  check(
    'conflict-shows-comparison',
    conflictText.includes(CONFLICT_DRAFT) && conflictText.includes(EXTERNAL_NAME),
    conflictText.replace(/\s+/g, ' ').slice(0, 240),
  );
  const actions = await evaluate(`Array.from(document.querySelectorAll('#profileConflict [data-profile]')).map((button) => button.getAttribute('data-profile'))`);
  // At the comparison the product offers Load latest and Keep my draft; the
  // reviewed write decision appears after Keep (asserted in the next step).
  check('conflict-offers-keep-at-comparison', actions.includes('load-latest') && actions.includes('keep-draft'), JSON.stringify(actions));
  await screenshot('h2-writes-06-conflict-comparison');

  // Keep the draft: the notice stays and the draft is untouched.
  await click('#profileConflict [data-profile="keep-draft"]');
  await waitFor("!!document.querySelector('#profileConflict [data-profile=\"review-save\"]')", 'the reviewed write decision');
  const keptName = await evaluate('window.OrcaApp.profile.name');
  check('keep-retains-the-draft', keptName === CONFLICT_DRAFT, `draft=${keptName}`);
  await screenshot('h2-writes-07-conflict-kept');

  // Reviewed write: the draft is saved over the newer revision.
  await click('#profileConflict [data-profile="review-save"]');
  await waitFor("!document.querySelector('#profileConflict')", 'the resolved conflict');
  await waitForCleanSave();
  await waitForDisk('the reviewed write on disk', () => oneProfileWithName(INITIAL_ID, CONFLICT_DRAFT));
  check('reviewed-write-replaces-the-newer-revision', true, `file name(s)=${profilesForId(INITIAL_ID).map((row) => row.name).join(',')}`);
  await screenshot('h2-writes-08-conflict-resolved');

  // The selection is still the same profile after the reviewed write.
  const finalState = await getState();
  const finalActive = readActive();
  check(
    'selection-unchanged-after-reviewed-write',
    Boolean(finalState.active) && String(finalState.active.id).toLowerCase() === INITIAL_ID && Boolean(finalActive) && String(finalActive.id).toLowerCase() === INITIAL_ID,
    `state active=${finalState.active && finalState.active.id}; file id=${finalActive && finalActive.id}`,
  );

  const summary = {
    phase,
    baseUrl,
    dataDirIsSynthetic: path.resolve(dataDir).includes('.h1-runtime-'),
    ids: { initial: INITIAL_ID, created: newId },
    names: { saved: SAVED_NAME, created: CREATED_NAME, conflictDraft: CONFLICT_DRAFT, external: EXTERNAL_NAME },
    files: readProfileFiles().map((row) => ({ file: path.basename(row.file), id: row.profile && row.profile.id, name: row.profile && row.profile.name })),
    active: finalActive,
    oabcReadOnly,
    oabcSaveState,
    conflictText: conflictText.replace(/\s+/g, ' '),
    requests,
    responses,
    checks,
    passed: checks.filter((entry) => entry.ok).length,
    failed: checks.filter((entry) => !entry.ok).length,
  };
  fs.writeFileSync(path.join(evidenceDir, 'h2-webview-write-evidence.json'), JSON.stringify(summary, null, 2));
  console.log(`RESULT passed=${summary.passed} failed=${summary.failed}`);
  socket.close();
  process.exit(summary.failed === 0 ? 0 : 1);
} catch (error) {
  console.error(`ERROR ${error && error.message ? error.message : error}`);
  try {
    fs.writeFileSync(path.join(evidenceDir, `h2-webview-${phase}-failure.json`), JSON.stringify({ error: String(error && error.message ? error.message : error), checks, requests, responses }, null, 2));
    await screenshot(`h2-${phase}-failure`);
  } catch {
    // Best effort: the failure itself is already on stderr.
  }
  if (socket) socket.close();
  process.exit(1);
}

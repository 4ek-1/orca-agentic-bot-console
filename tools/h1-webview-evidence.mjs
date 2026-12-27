// Item 283 H1: read-only WebView2 evidence through the test host's loopback CDP.
//
// This script never writes profiles: it only reads the rendered page, sends
// trusted keyboard/mouse input and captures screenshots. Screenshots and the
// result JSON are written to the directory passed with --evidence-dir.
//
// Usage:
//   node tools/h1-webview-evidence.mjs --cdp-port 9225 --base-url http://127.0.0.1:4317 --evidence-dir <dir>
import fs from 'node:fs';
import path from 'node:path';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const cdpPort = Number(arg('cdp-port', '9225'));
const baseUrl = arg('base-url', 'http://127.0.0.1:4317').replace(/\/$/, '');
const evidenceDir = arg('evidence-dir', '');
if (!evidenceDir) {
  console.error('missing --evidence-dir');
  process.exit(2);
}
fs.mkdirSync(evidenceDir, { recursive: true });

const checks = [];
const inputs = [];
const nonGetRequests = [];
const profileWrites = [];
const PROFILE_WRITE_PATH = /^\/api\/(?:profiles\/(?!new(?:\?|$))[^/?]+|profiles|active|backup\/import)(?:[/?]|$)/;
let nextId = 1;
let socket;
const pending = new Map();

function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail ?? ''}`.trim());
  return Boolean(ok);
}

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || 'evaluate failed');
  }
  return result.result.value;
}

async function screenshot(name) {
  const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const file = path.join(evidenceDir, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  return file;
}

function elementCenterScript(selector) {
  return `(() => {
    const nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
    for (const el of nodes) {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width < 2 || rect.height < 2) continue;
      if (el.closest('.hidden')) continue;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: (el.textContent || '').trim().slice(0, 60) };
    }
    return null;
  })()`;
}

async function click(selector) {
  const target = await evaluate(elementCenterScript(selector));
  if (!target) throw new Error(`visible element not found: ${selector}`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
  return target;
}

const activeScript = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return 'BODY';
  return [
    el.tagName,
    el.id ? '#' + el.id : '',
    el.getAttribute('aria-label') || '',
    el.getAttribute('name') || el.getAttribute('placeholder') || '',
    (el.textContent || '').trim().slice(0, 60),
  ].filter(Boolean).join(' | ');
})()`;

async function tab(steps) {
  const seen = [];
  for (let index = 0; index < steps; index += 1) {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    seen.push(await evaluate(activeScript));
  }
  return seen;
}

// Shift+Tab: CDP modifier bit 8 is Shift. These are trusted CDP input events,
// not OS-level keyboard input (see the handbook limits).
async function shiftTab() {
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: 8 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: 8 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  return evaluate(activeScript);
}

async function waitFor(expression, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

const surfaceScript = `(() => {
  const oabc = document.getElementById('oabcSurface');
  const legacy = document.getElementById('legacySurface');
  const visible = (el) => Boolean(el) && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none';
  return {
    oabcLang: oabc ? oabc.getAttribute('data-lang') : null,
    legacyLang: legacy ? legacy.getAttribute('data-lang') : null,
    oabcVisible: visible(oabc),
    legacyVisible: visible(legacy),
    shellVisible: !document.getElementById('shell').classList.contains('hidden'),
  };
})()`;

async function connect() {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
  const targets = await response.json();
  const pages = targets.filter((target) => target.type === 'page');
  // No fallback: a page outside this test host's base URL belongs to some other
  // browser that may be using the same debugging port. Fail instead of driving it.
  const page = pages.find((target) => target.url.startsWith(baseUrl + '/'));
  if (!page) {
    throw new Error(`no page target under ${baseUrl}/; refusing to attach to a foreign target (saw: ${pages.map((target) => target.url).join(', ') || 'none'})`);
  }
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
      const request = message.params.request;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        nonGetRequests.push({ method: request.method, url: request.url });
        try {
          const pathname = new URL(request.url).pathname;
          if (PROFILE_WRITE_PATH.test(pathname)) {
            profileWrites.push({ method: request.method, pathname });
          }
        } catch {
          profileWrites.push({ method: request.method, pathname: 'unparseable' });
        }
      }
    }
    if (message.method === 'Runtime.exceptionThrown') {
      inputs.push({ type: 'page-exception', text: message.params.exceptionDetails.text });
    }
  };
}

try {
  await connect();
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.navigate', { url: `${baseUrl}/index.html` }); // the old page: / is the new one
  await new Promise((resolve) => setTimeout(resolve, 500));

  const ready = await waitFor(`(() => {
    const shell = document.getElementById('shell');
    const oabc = document.getElementById('oabcSurface');
    return Boolean(shell && !shell.classList.contains('hidden') && oabc && !oabc.classList.contains('hidden'));
  })()`);
  check('shell-loaded', ready, baseUrl);

  const initial = await evaluate(surfaceScript);
  check('oabc-visible-first', initial.shellVisible && initial.oabcVisible && !initial.legacyVisible, JSON.stringify(initial));
  check('oabc-language-en', initial.oabcLang === 'en', `data-lang=${initial.oabcLang}`);

  // Synthetic fixtures: the server may read them only because they live inside
  // DATA_DIR. Assert they really loaded instead of silently failing closed.
  let apiState = null;
  try {
    apiState = await (await fetch(`${baseUrl}/api/state`)).json();
  } catch (error) {
    apiState = { error: String(error && error.message ? error.message : error) };
  }
  const optionDepartmentKeys = apiState && apiState.options && apiState.options.departments ? Object.keys(apiState.options.departments) : [];
  const thresholdsLoaded = Boolean(apiState && apiState.quota && apiState.quota.thresholdsLoaded);
  check(
    'state-options-fixture-loaded',
    Boolean(apiState) && apiState.optionsError === '' && optionDepartmentKeys.length === 1,
    `optionsError=${apiState && apiState.optionsError}; departments=${optionDepartmentKeys.join(',')}`,
  );
  check(
    'state-thresholds-fixture-loaded',
    thresholdsLoaded,
    `thresholdsLoaded=${thresholdsLoaded}; quotaError=${(apiState && apiState.quota && apiState.quota.error) || ''}`,
  );

  const oabcLiveLoaded = await evaluate(`(async () => {
    try {
      const response = await fetch('/api/oabc/snapshot', { headers: { accept: 'application/json' } });
      return { ok: response.ok, status: response.status };
    } catch (error) { return { ok: false, status: 0, error: String(error) }; }
  })()`);
  check('oabc-live-snapshot-loaded', Boolean(oabcLiveLoaded && oabcLiveLoaded.ok), JSON.stringify(oabcLiveLoaded));

  const title = await evaluate('document.title');
  check('webview2-title', title === 'Orca Console', title);

  // English OABC at 100%.
  await screenshot('01-oabc-en-100');

  // Toggle OABC to Thai with a real mouse click.
  await click('#oabcLang');
  await new Promise((resolve) => setTimeout(resolve, 250));
  const thai = await evaluate(surfaceScript);
  const thaiVisible = await evaluate(`(() => {
    const node = document.querySelector('#oabcSurface .oabc-i18n-th');
    return Boolean(node) && getComputedStyle(node).display !== 'none' && node.getBoundingClientRect().width > 0;
  })()`);
  check('oabc-language-th', thai.oabcLang === 'th' && thaiVisible, `data-lang=${thai.oabcLang}`);
  await screenshot('02-oabc-th-100');

  // Keyboard navigation: Tab key events injected through CDP move focus through
  // the page. Only Tab/Shift+Tab are exercised; Enter, Space and Escape are not.
  const oabcTabs = await tab(8);
  const oabcFocusTargets = oabcTabs.filter((entry) => entry && entry !== 'BODY');
  check(
    'keyboard-navigation-oabc',
    new Set(oabcFocusTargets).size >= 5,
    oabcTabs.join(' -> '),
  );
  const oabcBackFromShiftTab = await shiftTab();
  check(
    'keyboard-shift-tab-oabc',
    Boolean(oabcBackFromShiftTab) && oabcBackFromShiftTab !== 'BODY' && oabcBackFromShiftTab !== oabcTabs[oabcTabs.length - 1],
    `Shift+Tab from ${oabcTabs[oabcTabs.length - 1]} -> ${oabcBackFromShiftTab}`,
  );
  await screenshot('03-oabc-th-keyboard');

  // Back to English before opening Legacy, so the Legacy surface starts in EN.
  await click('#oabcLang');
  await new Promise((resolve) => setTimeout(resolve, 250));

  // Open the Legacy surface through the existing console action.
  const legacyButton = await evaluate(`(() => {
    const nodes = Array.from(document.querySelectorAll('[data-action="open-legacy"]'));
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 2 && rect.height > 2 && !el.closest('.hidden') && getComputedStyle(el).display !== 'none') return el.getAttribute('data-legacy-tab') || 'settings';
    }
    return null;
  })()`);
  if (legacyButton) {
    await click('[data-action="open-legacy"]');
  } else {
    await click('[data-page="settings"]');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await click('[data-action="open-legacy"]');
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  const legacyEn = await evaluate(surfaceScript);
  check('legacy-visible-en', legacyEn.legacyVisible && legacyEn.legacyLang === 'en', JSON.stringify(legacyEn));
  await screenshot('04-legacy-en-100');

  // The Legacy surface's own loaded state: the fixtures must have been accepted
  // (options parsed, quota thresholds loaded) rather than erroring closed.
  const legacyState = await evaluate(`(() => {
    try {
      const app = window.OrcaApp;
      if (!app || !app.state) return { ok: false, reason: 'no-orca-app-state' };
      const options = app.options || {};
      const departments = (options.departments && Object.keys(options.departments)) || [];
      const quota = app.state.quota || {};
      return { ok: true, departments, thresholdsLoaded: quota.thresholdsLoaded === true, quotaError: quota.error || '' };
    } catch (error) { return { ok: false, reason: String(error) }; }
  })()`);
  check(
    'legacy-surface-fixtures-loaded',
    Boolean(legacyState.ok) && legacyState.departments.length === 1 && legacyState.thresholdsLoaded === true,
    JSON.stringify(legacyState),
  );

  // Legacy Thai through its own EN / TH control.
  await click('#legacyLang');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const legacyTh = await evaluate(surfaceScript);
  const legacyThaiVisible = await evaluate(`(() => {
    const surface = document.getElementById('legacySurface');
    if (!surface || surface.classList.contains('hidden')) return false;
    const text = (document.getElementById('view') || surface).textContent || '';
    return /[\\u0E00-\\u0E7F]/.test(text);
  })()`);
  check('legacy-language-th', legacyTh.legacyVisible && legacyTh.legacyLang === 'th' && legacyThaiVisible, `data-lang=${legacyTh.legacyLang}`);
  await screenshot('05-legacy-th-100');

  const legacyTabs = await tab(6);
  const legacyFocusTargets = legacyTabs.filter((entry) => entry && entry !== 'BODY');
  check(
    'keyboard-navigation-legacy',
    new Set(legacyFocusTargets).size >= 4,
    legacyTabs.join(' -> '),
  );

  // Back to OABC, then capture the 150% / 200% layout.
  //
  // This is viewport emulation, not a real browser zoom: CDP page scale only
  // magnifies and leaves innerWidth unchanged, so it cannot show a reflowed
  // layout. Instead the CSS viewport is resized to the geometry a real 200%
  // browser zoom produces at the measured base size (half width, half height)
  // with device scale factor 2, then the page is measured and captured. The
  // screenshots are labelled "emulated". wry 0.57.4 keeps
  // zoom_hotkeys_enabled = false, so Ctrl+Plus is not a measurable path here
  // (CDP cannot observe browser zoom); it is stated from the source, not probed.
  await click('#oabcBackHome');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const baseMetrics = await evaluate('({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio })');
  const reflowScript = `({
    width: window.innerWidth,
    height: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    scrollWidth: document.documentElement.scrollWidth,
    scrollHeight: document.documentElement.scrollHeight,
  })`;
  async function captureReflow(factor, name) {
    const width = Math.max(320, Math.round(baseMetrics.width / factor));
    const height = Math.max(240, Math.round(baseMetrics.height / factor));
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: factor, mobile: false });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const metrics = await evaluate(reflowScript);
    await screenshot(name);
    return { factor, requestedWidth: width, requestedHeight: height, ...metrics };
  }
  const reflow150 = await captureReflow(1.5, '06-oabc-emulated-150-reflow');
  const reflow200 = await captureReflow(2, '07-oabc-emulated-200-reflow');
  check(
    'zoom-200-reflows-to-half-width',
    reflow200.width === reflow200.requestedWidth && reflow200.height === reflow200.requestedHeight && reflow200.devicePixelRatio === 2,
    `base ${JSON.stringify(baseMetrics)}; emulated 200% ${JSON.stringify(reflow200)}; emulated 150% ${JSON.stringify(reflow150)}`,
  );
  await send('Emulation.clearDeviceMetricsOverride');

  const finalSurfaces = await evaluate(surfaceScript);
  check(
    'no-profile-save-activate-delete',
    profileWrites.length === 0,
    `profile writes=${JSON.stringify(profileWrites)}; non-GET requests=${JSON.stringify(nonGetRequests)}`,
  );

  const summary = {
    baseUrl,
    initial,
    thai,
    legacyEn,
    legacyTh,
    fixtures: {
      optionsDepartments: optionDepartmentKeys,
      thresholdsLoaded,
      legacySurface: legacyState,
      oabcLiveSnapshot: oabcLiveLoaded,
    },
    zoom: {
      method: 'emulated CSS viewport reflow (device metrics), not real browser zoom',
      base: baseMetrics,
      at150: reflow150,
      at200: reflow200,
      zoomHotkeys: 'not measurable through CDP; wry default zoom_hotkeys_enabled=false',
    },
    keyboard: { method: 'CDP-injected Tab/Shift+Tab (not OS input)', oabc: oabcTabs, legacy: legacyTabs },
    nonGetRequests,
    profileWrites,
    inputs,
    checks,
    passed: checks.filter((entry) => entry.ok).length,
    failed: checks.filter((entry) => !entry.ok).length,
    finalSurfaces,
  };
  fs.writeFileSync(path.join(evidenceDir, 'h1-webview-evidence.json'), JSON.stringify(summary, null, 2));
  console.log(`RESULT passed=${summary.passed} failed=${summary.failed}`);
  socket.close();
  process.exit(summary.failed === 0 ? 0 : 1);
} catch (error) {
  console.error(`ERROR ${error && error.message ? error.message : error}`);
  if (socket) socket.close();
  process.exit(1);
}

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  removeTempRoot,
  reportCleanupFailures,
  runExitCode,
  stopChild,
  writeDiagnostic,
} from './oabc-visual-cleanup.mjs';
import { createSuiteTempDir, SUITE_TEMP_RUN_ID } from './suite-temp-dirs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const externalOutputDir = Boolean(process.env.OABC_VISUAL_OUT);
// The capture directory lives outside the per-run suite root: on a failed check
// it must survive for inspection. mkdtemp makes the default exclusive.
const outputDir = externalOutputDir
  ? path.resolve(process.env.OABC_VISUAL_OUT)
  : await mkdtemp(path.join(tmpdir(), `oabc-visual-${SUITE_TEMP_RUN_ID}-`));
if (externalOutputDir) await mkdir(outputDir, { recursive: true });
let chromePath;
let tempRoot;
try {
  chromePath = findChrome();
  tempRoot = await createSuiteTempDir('oabc-visual-runtime-');
} catch (error) {
  writeDiagnostic(`oabc-visual-check: failed-run captures kept at ${outputDir}\n`);
  throw error;
}
const dataDir = path.join(tempRoot, 'data');
const chromeProfile = path.join(tempRoot, 'chrome-profile');
let server;
let chrome;
let cdp;
// Cleanup problems found before the final shutdown (for example a temporary
// server that would not stop); they are reported together with the shutdown.
const cleanupProblems = [];

function findChrome() {
  const candidates = [
    process.env.OABC_CHROME_PATH,
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error('Chrome not found; set OABC_CHROME_PATH to a local Chrome executable.');
  return found;
}

async function waitUntil(check, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function startServerFor(serverDataDir, label) {
  const child = spawn(process.execPath, [path.join(root, 'dist', 'server.js')], {
    cwd: root,
    env: { ...process.env, DATA_DIR: serverDataDir, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  const append = (chunk) => { logs += chunk.toString(); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  const address = await waitUntil(() => {
    const match = logs.match(/Orca Console: http:\/\/127\.0\.0\.1:(\d+)/);
    return match ? `http://127.0.0.1:${match[1]}` : null;
  }, label || 'temporary fixture server');
  return { child, address };
}

async function stopServer(child, label) {
  return stopChild(child, { timeoutMs: 1500, label });
}

async function startFixtureServer() {
  const started = await startServerFor(dataDir, 'temporary fixture server');
  server = started.child;
  return started.address;
}

async function startChrome() {
  chrome = spawn(chromePath, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${chromeProfile}`, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  const activePortFile = path.join(chromeProfile, 'DevToolsActivePort');
  const port = await waitUntil(async () => {
    if (!existsSync(activePortFile)) return null;
    const [firstLine] = (await readFile(activePortFile, 'utf8')).split(/\r?\n/);
    return /^\d+$/.test(firstLine || '') ? Number(firstLine) : null;
  }, 'headless Chrome DevTools port');
  const targets = await waitUntil(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return null;
    const list = await response.json();
    return list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl) || null;
  }, 'headless Chrome page target');
  cdp = await connectCdp(targets.webSocketDebuggerUrl);
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out opening the DevTools WebSocket')), 10000);
    timer.unref?.();
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener('error', (error) => { clearTimeout(timer); reject(error); }, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Map();
  const failPending = (error) => {
    for (const [id, waiter] of pending) {
      pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id) {
      const handlers = listeners.get(message.method);
      if (handlers) for (const handler of handlers) handler(message.params || {});
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result || {});
  });
  // A browser that closes the DevTools socket without answering a command (most
  // notably `Browser.close`, which tears Chrome down before it can reply) must
  // reject the pending command instead of leaving an await that never settles.
  socket.addEventListener('close', () => failPending(new Error('CDP connection closed before the command was answered')));
  socket.addEventListener('error', () => failPending(new Error('CDP connection failed before the command was answered')));
  return {
    send(method, params = {}, timeoutMs = 30000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) {
          reject(new Error(`CDP ${method} failed: the DevTools connection is not open`));
          return;
        }
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, {
          timer,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    on(method, handler) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(handler);
      return () => listeners.get(method)?.delete(handler);
    },
    close() { socket.close(); }
  };
}

async function evaluate(expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Browser evaluation failed');
  return result.result?.value;
}

async function pressKey(key, code, keyCode, modifiers = 0) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode, modifiers
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode,
    nativeVirtualKeyCode: keyCode, modifiers
  });
}

async function clickElement(selector) {
  const point = await evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return null;
    element.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, `element ${selector} must be present`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
}

async function waitForShell() {
  await waitUntil(async () => {
    return await evaluate("document.readyState === 'complete' && !!document.querySelector('#shell:not(.hidden) #oabcSurface') && !!document.querySelector('#oabcHome .oabc-grid-home')");
  }, 'authenticated OABC Home fixture');
  await evaluate('document.fonts?.ready');
}

const REMOTE_ACCESS_MOCK_SOURCE = `(() => {
  const status = {
    mode: 'tailscale-serve',
    preferredMode: 'tailscale-funnel',
    bindHost: '127.0.0.1',
    port: 3000,
    activeUrl: 'https://oabc-demo.invalid',
    tailscale: { installed: true, installation: 'installed', version: '1.104.7', loggedIn: true, funnelEnabled: false, serveEnabled: true, dnsName: 'oabc-demo.invalid' },
    cloudflare: { installed: false, configured: false, hostname: '', tunnelName: '', accessConfigured: false, running: false },
    options: [
      { mode: 'tailscale-serve', available: true, active: true, url: 'https://oabc-demo.invalid' },
      { mode: 'tailscale-funnel', available: true, active: false, url: null },
      { mode: 'cloudflare-tunnel', available: false, active: false, reason: '' },
      { mode: 'off', available: true, active: false, url: null }
    ]
  };
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const nativeFetch = window.fetch.bind(window);
  // The design matrix captures the approved preview/offline designs, which are
  // driven by the synthetic preview fixture. The authenticated live snapshot is
  // exercised separately by test:oabc-ui and the P3 integration smoke; here it is
  // forced unavailable so the UI takes its documented fixture fallback instead
  // of replacing the accepted fixture pages with empty live DATA_DIR state.
  window.EventSource = undefined;
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/api/oabc/snapshot') === 0) return Promise.resolve(new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }));
    if (url.indexOf('/api/remote-access/mode') === 0) return Promise.resolve(json({ ok: true, status: Object.assign({}, status, { mode: 'tailscale-funnel' }) }));
    if (url.indexOf('/api/remote-access') === 0) return Promise.resolve(json({ status, canManageRemoteAccess: true }));
    return nativeFetch(input, init);
  };
})();`;

async function captureMatrix(baseUrl, cookieName, cookieValue) {
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: REMOTE_ACCESS_MOCK_SOURCE });
  await cdp.send('Network.setCookie', {
    name: cookieName, value: cookieValue, url: baseUrl, path: '/', sameSite: 'Lax'
  });
  const viewports = [
    { name: '1440', width: 1440, height: 900 },
    { name: '390', width: 390, height: 844 }
  ];
  for (const viewport of viewports) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.width < 600
    });
    for (const theme of ['light', 'dark']) {
      for (const language of ['en', 'th']) {
        await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
        await waitForShell();
        await evaluate(`localStorage.setItem('oabc-theme', ${JSON.stringify(theme)}); localStorage.setItem('oabc-lang', ${JSON.stringify(language)}); location.reload()`);
        await waitForShell();
        assert.equal(await evaluate('window.innerWidth'), viewport.width, 'viewport width must be exact');
        await capturePng(`home-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-page=\"projects\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-project-layout')"), 'Projects inventory');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`projects-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-template-kind=\"project-scaffold\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('[data-template-preview=\"project-scaffold\"]')"), 'project scaffold preview');
        await capturePng(`project-scaffold-${viewport.name}-${theme}-${language}`);
        await pressKey('Escape', 'Escape', 27);
        assert.equal(await evaluate("!!document.querySelector('[data-template-preview=\"project-scaffold\"]')"), false, 'Escape closes scaffold preview');
        await evaluate("document.querySelector('[data-page=\"bots\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-grid-bots')"), 'Bots inventory');
        await capturePng(`bots-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-bot-id=\"iris\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-bot-detail')"), 'bot detail');
        await capturePng(`bot-detail-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-bot-tab=\"backup\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing [data-restore-coming-soon]')"), 'bot backup restore card');
        const restore = await evaluate(`(() => {
          const card = document.querySelector('#oabcComing [data-restore-coming-soon]');
          const button = card && card.querySelector('button');
          if (!card || !button) return null;
          const describedBy = button.getAttribute('aria-describedby');
          const description = describedBy ? document.getElementById(describedBy) : null;
          return {
            disabled: button.disabled,
            ariaDisabled: button.getAttribute('aria-disabled'),
            name: button.textContent.trim(),
            described: !!description && description.textContent.includes('P2'),
            hasDataAction: button.hasAttribute('data-action'),
            hasLink: !!card.querySelector('a'),
            cardText: card.textContent
          };
        })()`);
        assert.ok(restore, 'restore card must render');
        assert.equal(restore.disabled, true, 'restore button must be natively disabled');
        assert.equal(restore.ariaDisabled, 'true', 'restore button must expose aria-disabled');
        assert.equal(restore.hasDataAction, false, 'restore button must have no action handler');
        assert.equal(restore.hasLink, false, 'restore card must not contain a link');
        assert.equal(restore.described, true, 'restore button must be described by the visible P2 copy');
        assert.match(restore.name, language === 'th' ? /^กู้คืน · เร็ว ๆ นี้$/ : /^Restore · Coming soon$/, 'restore button name must be localized');
        assert.match(restore.cardText, language === 'th' ? /การกู้คืนยังใช้ไม่ได้ใน P2/ : /Restore is unavailable in P2/, 'restore card must explain P2 unavailability');
        await evaluate("document.querySelector('#oabcComing [data-restore-coming-soon] button').focus()");
        assert.equal(await evaluate('document.activeElement === document.querySelector("#oabcComing [data-restore-coming-soon] button")'), false, 'disabled restore button must not accept focus');
        await clickElement('[data-restore-coming-soon] button');
        assert.equal(await evaluate("!!document.querySelector('#oabcComing [data-restore-coming-soon]')"), true, 'restore card must stay inert after a pointer click');
        assert.equal(await evaluate("document.querySelector('#oabcComing .oabc-bot-detail')?.textContent.includes('Latest backup') || document.querySelector('#oabcComing .oabc-bot-detail')?.textContent.includes('ข้อมูลสำรองล่าสุด')"), true, 'backup tab content must stay rendered');
        await capturePng(`bot-backup-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-template-kind=\"bot-template\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('[data-template-preview=\"bot-template\"]')"), 'bot template preview');
        await capturePng(`bot-template-${viewport.name}-${theme}-${language}`);
        await pressKey('Escape', 'Escape', 27);
        assert.equal(await evaluate("!!document.querySelector('[data-template-preview=\"bot-template\"]')"), false, 'Escape closes bot template preview');
        await evaluate("document.querySelector('[data-page=\"history\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-history-layout')"), 'History timeline');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`history-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-history-view=\"report\"]').click()");
        await waitUntil(async () => await evaluate("document.querySelector('[data-history-view=\"report\"]')?.getAttribute('aria-selected') === 'true' && ['Atlas pilot', 'โครงการนำร่อง Atlas'].some((title) => document.querySelector('#oabcComing .oabc-history-layout')?.textContent.includes(title))"), 'Archived report view');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`reports-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-page=\"help\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-help-report')"), 'Help report preview');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`help-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-action=\"review-help-draft\"]').click()");
        await waitUntil(async () => await evaluate("!document.querySelector('[data-help-confirm]').hidden"), 'Help local confirmation preview');
        await capturePng(`help-confirm-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-page=\"settings\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-settings-layout')"), 'Settings categories');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`settings-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-settings-category=\"models\"]').click()");
        await waitUntil(async () => await evaluate("document.querySelector('[data-settings-category=\"models\"]')?.getAttribute('aria-current') === 'page' && document.querySelectorAll('#oabcComing .oabc-settings-row').length >= 4"), 'Models & Quota settings');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`settings-models-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-settings-category=\"backup\"]').click()");
        await waitUntil(async () => await evaluate("document.querySelector('[data-settings-category=\"backup\"]')?.getAttribute('aria-current') === 'page' && document.querySelectorAll('#oabcComing .oabc-settings-row').length >= 5"), 'Backup settings');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`settings-backup-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-settings-category=\"notifications\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('[data-settings-notification=\"backupFailure\"]')"), 'notification preferences');
        assert.equal(await evaluate("document.querySelector('[data-settings-notification=\"backupFailure\"]').checked && document.querySelector('[data-settings-notification=\"quotaStop\"]').checked && !document.querySelector('[data-settings-notification=\"backupSuccess\"]').checked"), true, 'notification defaults match the accepted policy');
        await evaluate("document.querySelector('[data-settings-notification=\"backupSuccess\"]').click()");
        assert.equal(await evaluate("document.querySelector('[data-settings-notification=\"backupSuccess\"]').checked"), true, 'notification draft is interactive');
        await evaluate("document.querySelector('[data-action=\"settings-reset\"]').click()");
        await evaluate("document.querySelector('[data-settings-category=\"notifications\"]').click()");
        assert.equal(await evaluate("!document.querySelector('[data-settings-notification=\"backupSuccess\"]').checked"), true, 'reset restores preview defaults');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`settings-notifications-${viewport.name}-${theme}-${language}`);
        await evaluate("document.querySelector('[data-settings-category=\"advanced\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing [data-remote-access] [data-remote-mode]')"), 'Remote access page');
        assert.equal(await evaluate("document.querySelectorAll('[data-remote-mode]').length"), 4, 'all four remote access modes must render');
        assert.equal(await evaluate("document.querySelector('[data-remote-mode][value=\"tailscale-serve\"]').disabled"), false, 'owner PC mode controls are enabled');
        assert.equal(await evaluate("document.querySelector('[data-remote-mode][value=\"cloudflare-tunnel\"]').disabled"), true, 'unconfigured Cloudflare stays unavailable');
        assert.equal(await evaluate("!!document.querySelector('[data-action=\"save-remote-mode\"]:disabled')"), true, 'save stays disabled until the owner changes mode');
        await evaluate("document.querySelector('[data-remote-mode][value=\"tailscale-funnel\"]').click()");
        await waitUntil(async () => await evaluate("!!document.querySelector('[data-action=\"save-remote-mode\"]:not(:disabled)')"), 'selectable remote mode');
        await evaluate('window.scrollTo(0, 0)');
        await capturePng(`settings-access-${viewport.name}-${theme}-${language}`);
      }
    }
  }
}

let captureCount = 0;

async function capturePng(name) {
  const file = path.join(outputDir, `${name}.png`);
  const screenshot = await cdp.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: false
  });
  await writeFile(file, Buffer.from(screenshot.data, 'base64'));
  captureCount += 1;
  console.log(`captured ${file}`);
}

async function checkKeyboard(baseUrl) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
  await waitForShell();
  await evaluate("document.getElementById('oabcSearchButton').focus()");
  await pressKey('Tab', 'Tab', 9);
  assert.equal(await evaluate('document.activeElement.id'), 'oabcTheme', 'Tab from search should reach theme');
  await evaluate("document.getElementById('oabcSearchButton').focus()");
  await pressKey('k', 'KeyK', 75, 2);
  assert.equal(await evaluate("document.getElementById('oabcPalette').hidden"), false, 'Ctrl+K should open palette');
  assert.equal(await evaluate('document.activeElement.id'), 'oabcPaletteInput', 'palette should receive focus');
  await pressKey('Escape', 'Escape', 27);
  assert.equal(await evaluate("document.getElementById('oabcPalette').hidden"), true, 'Escape should close palette');
  assert.equal(await evaluate('document.activeElement.id'), 'oabcSearchButton', 'Escape should restore focus');

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate("document.getElementById('oabcMenu').focus(); document.getElementById('oabcMenu').click()");
  assert.equal(await evaluate("document.getElementById('oabcMenu').getAttribute('aria-expanded')"), 'true', 'menu should open');
  await pressKey('Escape', 'Escape', 27);
  assert.equal(await evaluate("document.getElementById('oabcMenu').getAttribute('aria-expanded')"), 'false', 'Escape should close drawer');
  assert.equal(await evaluate('document.activeElement.id'), 'oabcMenu', 'Escape should return focus to menu');
  await evaluate("document.querySelector('[data-page=\"help\"]').click()");
  await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-help-report')"), 'Help report preview');
  await evaluate("document.querySelector('[data-action=\"review-help-draft\"]').focus(); document.querySelector('[data-action=\"review-help-draft\"]').click()");
  assert.equal(await evaluate("!document.querySelector('[data-help-confirm]').hidden"), true, 'review action should open local confirmation');
  assert.equal(await evaluate('document.activeElement.getAttribute("data-action")'), 'close-help-review', 'confirmation should receive focus');
  await pressKey('Escape', 'Escape', 27);
  assert.equal(await evaluate("document.querySelector('[data-help-confirm]').hidden"), true, 'Escape should close local confirmation');
  assert.equal(await evaluate('document.activeElement.getAttribute("data-action")'), 'review-help-draft', 'Escape should restore review focus');

  await evaluate("document.querySelector('[data-page=\"projects\"]').click()");
  await waitUntil(async () => await evaluate("!!document.querySelector('[data-action=\"open-template-preview\"][data-template-kind=\"project-scaffold\"]')"), 'project scaffold trigger');
  await evaluate("document.querySelector('[data-action=\"open-template-preview\"][data-template-kind=\"project-scaffold\"]').focus(); document.querySelector('[data-action=\"open-template-preview\"][data-template-kind=\"project-scaffold\"]').click()");
  assert.equal(await evaluate('document.activeElement.getAttribute("data-action")'), 'close-template-preview', 'template preview should receive focus');
  await pressKey('Tab', 'Tab', 9);
  assert.equal(await evaluate('document.activeElement === document.querySelector("[data-template-preview] .oabc-row [data-action=close-template-preview]")'), true, 'Tab should move to the modal close button');
  await pressKey('Tab', 'Tab', 9);
  assert.equal(await evaluate('document.activeElement.getAttribute("data-action")'), 'close-template-preview', 'Tab at the modal end should wrap to its first control');
  await pressKey('Tab', 'Tab', 9, 8);
  assert.equal(await evaluate('document.activeElement === document.querySelector("[data-template-preview] .oabc-row [data-action=close-template-preview]")'), true, 'Shift+Tab at the modal start should wrap to its last control');
  await pressKey('Escape', 'Escape', 27);
  assert.equal(await evaluate("!document.querySelector('[data-template-preview]')"), true, 'Escape should close template preview');
  assert.equal(await evaluate('document.activeElement === document.querySelector("[data-action=open-template-preview][data-template-kind=project-scaffold]")'), true, 'Escape should restore scaffold trigger focus');

  await evaluate("document.querySelector('[data-page=\"settings\"]').click()");
  await waitUntil(async () => await evaluate("!!document.querySelector('[data-settings-category=\"notifications\"]')"), 'notification settings category');
  await evaluate("document.querySelector('[data-settings-category=\"notifications\"]').click()");
  await evaluate("document.querySelector('[data-action=\"preview-notification\"][data-notification-type=\"backupFailure\"]').click()");
  assert.equal(await evaluate("/Backup needs attention|ต้องตรวจสอบการสำรองข้อมูล/.test(document.getElementById('oabcStatus').textContent)"), true, 'notification preview should show its generic message');
  assert.equal(await evaluate("document.getElementById('oabcStatus').textContent.includes('settings-preview')"), false, 'notification preview must not expose its local resource token');
  await evaluate("document.querySelector('[data-action=\"preview-notification\"][data-notification-type=\"backupFailure\"]').click()");
  assert.equal(await evaluate("/already previewed|แสดงตัวอย่างเหตุการณ์นี้แล้ว/.test(document.getElementById('oabcStatus').textContent)"), true, 'same resource transition should be deduplicated');
  await evaluate("document.querySelector('[data-settings-notification=\"backupFailure\"]').click()");
  assert.equal(await evaluate("document.querySelector('[data-action=\"preview-notification\"][data-notification-type=\"backupFailure\"]').disabled"), true, 'disabling a notification should disable its preview control');

  await evaluate("document.querySelector('[data-settings-category=\"advanced\"]').click()");
  await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing [data-remote-access] [data-remote-mode][value=\"tailscale-serve\"]')"), 'remote access mode radios');
  await evaluate("document.querySelector('[data-remote-mode][value=\"tailscale-serve\"]').focus()");
  assert.equal(await evaluate('document.activeElement.value'), 'tailscale-serve', 'remote mode radio should accept focus');
  await pressKey('ArrowDown', 'ArrowDown', 40);
  await waitUntil(async () => await evaluate("document.querySelector('[data-remote-mode][value=\"tailscale-funnel\"]').checked"), 'arrow-key remote mode selection');
  assert.equal(await evaluate("document.activeElement === document.querySelector('[data-remote-mode][value=\"tailscale-funnel\"]')"), true, 'keyboard mode change must keep focus on the selected radio');
  await clickElement('[data-remote-mode][value="off"]');
  await waitUntil(async () => await evaluate("document.querySelector('[data-remote-mode][value=\"off\"]').checked"), 'pointer remote mode selection');
  assert.equal(await evaluate("document.activeElement === document.querySelector('[data-remote-mode][value=\"off\"]')"), true, 'pointer mode change must keep focus on the selected radio');
  console.log('keyboard and notification checks passed: search → theme, Ctrl+K, Escape/focus restore, narrow drawer, Help/template focus, generic toast and transition deduplication, remote mode radio focus');
}

async function checkZoom(baseUrl) {
  const cases = [
    { name: '200%', width: 720, height: 450, deviceScaleFactor: 2, narrow: true },
    { name: '150%', width: 960, height: 600, deviceScaleFactor: 1.5, narrow: false },
  ];
  for (const item of cases) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: item.width, height: item.height, deviceScaleFactor: item.deviceScaleFactor, mobile: false
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
    await waitForShell();
    assert.equal(await evaluate('window.innerWidth'), item.width, `${item.name} zoom viewport must be exact`);
    const layout = await evaluate(`(() => {
      const menu = document.getElementById('oabcMenu');
      const theme = document.getElementById('oabcTheme');
      const lang = document.getElementById('oabcLang');
      const inside = (element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth + 1;
      };
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        menuVisible: getComputedStyle(menu).display !== 'none',
        themeInside: inside(theme),
        langInside: inside(lang),
      };
    })()`);
    assert.ok(layout.overflow <= 1, `${item.name} zoom must not create horizontal overflow`);
    assert.equal(layout.menuVisible, item.narrow, `${item.name} zoom follows the 899px layout breakpoint`);
    assert.equal(layout.themeInside, true, `${item.name} zoom keeps the theme control on screen`);
    assert.equal(layout.langInside, true, `${item.name} zoom keeps the language control on screen`);
    await evaluate("document.getElementById('oabcSearchButton').focus()");
    await pressKey('k', 'KeyK', 75, 2);
    assert.equal(await evaluate("document.getElementById('oabcPalette').hidden"), false, `${item.name} zoom keeps Ctrl+K working`);
    await pressKey('Escape', 'Escape', 27);
    await evaluate("document.querySelector('[data-page=\"help\"]').click()");
    await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-help-report')"), `${item.name} zoom Help page`);
    await capturePng(`help-${item.name.replace('%', 'pct')}-zoom`);
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  console.log('zoom checks passed: 200% (720 CSS px) and 150% (960 CSS px) keep layout, header controls, Ctrl+K and Help navigation usable');
}

async function checkNavigationHeadingVisibility(baseUrl) {
  // Device-metrics emulation changes the CSS viewport size; it is not native
  // WebView2 zoom. The 195x422 case is the 390x844 phone viewport at 200% CSS
  // pixels, where the sticky `.oabc-top` wraps to more than one row.
  const cases = [
    { name: 'desktop-1440x900', width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
    { name: 'desktop-720x450', width: 720, height: 450, deviceScaleFactor: 2, mobile: false },
    { name: 'mobile-390x844', width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
    { name: 'mobile-195x422', width: 195, height: 422, deviceScaleFactor: 2, mobile: true },
  ];
  for (const item of cases) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: item.width, height: item.height, deviceScaleFactor: item.deviceScaleFactor, mobile: item.mobile
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
    await waitForShell();
    for (const page of ['home', 'settings', 'help']) {
      // Scroll away first so a focus-scroll would be visible if it came back.
      await evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
      await evaluate(`document.querySelector('[data-page="${page}"]').click()`);
      await waitUntil(async () => await evaluate(`(() => {
        const headings = Array.from(document.querySelectorAll('#oabcMain h1')).filter((el) => el.getClientRects().length > 0);
        return headings.length > 0;
      })()`), `${item.name} ${page} heading`);
      const geometry = await evaluate(`(() => {
        const heading = Array.from(document.querySelectorAll('#oabcMain h1')).filter((el) => el.getClientRects().length > 0)[0];
        const top = document.querySelector('.oabc-top');
        if (!heading || !top) return null;
        return {
          headerBottom: top.getBoundingClientRect().bottom,
          headerHeight: top.getBoundingClientRect().height,
          headingTop: heading.getBoundingClientRect().top,
          headingBottom: heading.getBoundingClientRect().bottom,
          scrollY: window.scrollY,
        };
      })()`);
      assert.ok(geometry, `${item.name} ${page} must expose a header and heading`);
      assert.ok(
        Number.isFinite(geometry.headerHeight) && geometry.headerHeight > 0,
        `${item.name} ${page} sticky header must have layout`
      );
      assert.ok(
        geometry.headingTop >= geometry.headerBottom - 0.5,
        `${item.name} ${page} h1 (top ${geometry.headingTop.toFixed(1)}) must sit below the sticky header (bottom ${geometry.headerBottom.toFixed(1)})`
      );
      assert.ok(
        geometry.headingBottom > geometry.headingTop && geometry.headingBottom <= item.height,
        `${item.name} ${page} h1 must be visible in the viewport`
      );
      await capturePng(`nav-heading-${page}-${item.name}`);
    }
    if (item.width === 195) {
      // R4: "Notifications" must not break mid-word at the 195x422 CSS viewport.
      await evaluate("localStorage.setItem('oabc-lang', 'en'); location.reload()");
      await waitForShell();
      await evaluate("document.querySelector('[data-page=\"settings\"]').click()");
      await waitUntil(async () => await evaluate("!!document.querySelector('[data-settings-category=\"notifications\"]')"), `${item.name} settings categories`);
      await evaluate("document.querySelector('[data-settings-category=\"notifications\"]').click()");
      await waitUntil(async () => await evaluate("!!document.querySelector('.oabc-settings-heading h2')"), `${item.name} notification heading`);
      const labels = await evaluate(`(() => {
        const measure = (element) => {
          const text = (element.textContent || '').trim();
          const node = Array.from(element.childNodes).find((child) => child.nodeType === 3 && child.textContent.trim() !== '');
          if (!node) return { text, lines: 0 };
          const range = document.createRange();
          const tops = new Set();
          for (let index = 0; index < node.textContent.length; index += 1) {
            range.setStart(node, index);
            range.setEnd(node, index + 1);
            tops.add(Math.round(range.getBoundingClientRect().top));
          }
          return { text, lines: tops.size };
        };
        return {
          category: measure(document.querySelector('[data-settings-category="notifications"]')),
          heading: measure(document.querySelector('.oabc-settings-heading h2')),
        };
      })()`);
      assert.equal(labels.category.text, 'Notifications', `${item.name} category label text`);
      assert.equal(labels.category.lines, 1, `${item.name} Notifications category must not break mid-word`);
      assert.equal(labels.heading.text, 'Notifications', `${item.name} notification heading text`);
      assert.equal(labels.heading.lines, 1, `${item.name} Notifications heading must not break mid-word`);
      await capturePng(`settings-notifications-${item.name}`);
    }
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  console.log('navigation heading checks passed: Home, Settings and Help keep h1 below the sticky header after a scrolled navigation at desktop 1440x900/720x450 and mobile 390x844/195x422 CSS viewports');
}

async function checkHelpBoundaryAndNoNetwork(baseUrl, requests) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
  await waitForShell();
  await evaluate("document.querySelector('[data-page=\"help\"]').click()");
  await waitUntil(async () => await evaluate("!!document.querySelector('#oabcComing .oabc-help-report')"), 'Help report preview');
  const helpState = await evaluate(`(() => {
    const url = document.querySelector('[data-help-url]').textContent;
    return {
      bytes: OrcaOabc.utf8ByteLength(url),
      bytesText: document.querySelector('[data-help-url-bytes]').textContent,
      anchors: document.querySelectorAll('#oabcComing a').length,
      hrefs: document.querySelectorAll('#oabcComing [href]').length,
    };
  })()`);
  assert.match(helpState.bytesText, new RegExp(`${helpState.bytes} / 2000`), 'Help byte counter must match the rendered URL');
  assert.equal(helpState.anchors, 0, 'Help must not render anchors in P2');
  assert.equal(helpState.hrefs, 0, 'Help must not render href attributes in P2');
  // P2 Help intentionally has only fixed-content fields and boolean options.
  // Use a temporary browser form control to enter a multibyte draft, then run
  // it through the same URL builder and rendered fallback used by the page.
  const boundaryDrafts = await evaluate(`(() => {
    const form = document.querySelector('#oabcComing .oabc-help-report');
    const draftInput = document.createElement('textarea');
    draftInput.setAttribute('aria-label', 'Boundary draft input');
    form.appendChild(draftInput);
    const prefix = 'https://github.com/4ek-1/orca-agentic-bot-console/issues/new?title=OABC%20issue%20report&body=';
    const unit = '界';
    const unitBytes = OrcaOabc.utf8ByteLength(encodeURIComponent(unit));
    const prefixBytes = OrcaOabc.utf8ByteLength(prefix);
    const exactCount = Math.floor((2000 - prefixBytes) / unitBytes);
    const exactText = unit.repeat(exactCount) + 'a'.repeat(2000 - prefixBytes - exactCount * unitBytes);
    draftInput.focus();
    return { exactText, prefix };
  })()`);
  await cdp.send('Input.insertText', { text: boundaryDrafts.exactText });
  const exactBoundary = await evaluate(`(() => {
    const draftInput = document.querySelector('[aria-label="Boundary draft input"]');
    const exactUrl = ${JSON.stringify(boundaryDrafts.prefix)} + encodeURIComponent(draftInput.value);
    const exactMeasured = OrcaOabc.measureHelpIssueUrl(exactUrl);
    draftInput.value += 'a';
    draftInput.dispatchEvent(new Event('input', { bubbles: true }));
    const overUrl = ${JSON.stringify(boundaryDrafts.prefix)} + encodeURIComponent(draftInput.value);
    const overMeasured = OrcaOabc.measureHelpIssueUrl(overUrl);
    const rendered = OrcaOabc.helpIssuePreviewView(overMeasured, 'en');
    const fallback = document.querySelector('#oabcComing .oabc-help-report [data-help-url-fallback]');
    fallback.hidden = rendered.fallbackHidden;
    fallback.dataset.actions = overMeasured.fallback.join(',');
    return {
      exactBytes: exactMeasured.urlBytes,
      exactLimit: exactMeasured.withinLimit,
      overBytes: overMeasured.urlBytes,
      overLimit: overMeasured.withinLimit,
      enteredMultibyte: /界/.test(draftInput.value),
      fallback: overMeasured.fallback,
      fallbackHidden: fallback.hidden,
      renderedActions: fallback.dataset.actions.split(','),
    };
  })()`);
  const boundary = exactBoundary;
  assert.equal(boundary.exactBytes, 2000, 'exactly 2,000 UTF-8 bytes stays within the cap');
  assert.equal(boundary.exactLimit, true);
  assert.equal(boundary.overBytes, 2001, '2,001 UTF-8 bytes is over the cap');
  assert.equal(boundary.overLimit, false);
  assert.deepEqual(boundary.fallback, ['copy-redacted-draft', 'open-blank-issue']);
  assert.equal(boundary.fallbackHidden, false, 'over-limit fallback metadata is visible');
  assert.equal(boundary.enteredMultibyte, true, 'browser draft input contains actual multibyte text');
  assert.deepEqual(boundary.renderedActions, ['copy-redacted-draft', 'open-blank-issue']);

  const beforeReview = requests.length;
  await evaluate("document.querySelector('[data-action=\"review-help-draft\"]').click()");
  await waitUntil(async () => await evaluate("!document.querySelector('[data-help-confirm]').hidden"), 'local Help confirmation');
  await delay(250);
  const reviewRequests = requests.slice(beforeReview);
  assert.equal(
    reviewRequests.every((requestUrl) => requestUrl.startsWith(baseUrl) || requestUrl.startsWith('data:')),
    true,
    'reviewing a Help draft must not reach GitHub or any external origin before confirmation',
  );
  assert.equal(reviewRequests.some((requestUrl) => /github\.com/i.test(requestUrl)), false);
  await pressKey('Escape', 'Escape', 27);
  assert.equal(await evaluate("document.querySelector('[data-help-confirm]').hidden"), true, 'Escape closes the local confirmation');
  console.log('Help boundary checks passed: exact 2,000/2,001 UTF-8 bytes, local-only review, no external request');
}

const OFFLINE_FIXTURE_SOURCE = `(() => {
  const nativeFetch = window.fetch.bind(window);
  // Same fixture-first instrumentation as the design matrix: the offline check
  // asserts the preview fallback banner and last-good items, so the live
  // snapshot route is forced unavailable before the preview fixture loads.
  window.EventSource = undefined;
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/api/oabc/snapshot') === 0) {
      return Promise.resolve(new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }));
    }
    if (url.indexOf('/oabc-home-preview.json') !== -1) {
      return nativeFetch(input, init).then((response) => response.json()).then((raw) => {
        raw.state = 'offline';
        raw.source = Object.assign({}, raw.source, { offline: true, checkedAt: '07 Dec 2026, 08:42 ICT' });
        return new Response(JSON.stringify(raw), { status: 200, headers: { 'content-type': 'application/json' } });
      });
    }
    return nativeFetch(input, init);
  };
})();`;

async function checkOfflineFallback(baseUrl) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const injected = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OFFLINE_FIXTURE_SOURCE });
  try {
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` });
    await waitForShell();
    await evaluate("localStorage.setItem('oabc-lang', 'en'); localStorage.setItem('oabc-theme', 'light'); location.reload()");
    await waitForShell();
    const state = await evaluate(`(() => ({
      notice: document.querySelector('#oabcHome .oabc-notice-warning')?.textContent || '',
      items: document.querySelectorAll('#oabcHome [data-action="open-in-orca"]').length,
      disabledAnswers: document.querySelectorAll('#oabcHome [data-action="answer-in-app"][disabled]').length,
      hrefs: document.querySelectorAll('#oabcHome a[href]').length,
    }))()`);
    assert.match(state.notice, /Stale/, 'offline snapshot must show the stale banner');
    assert.match(state.notice, /Showing the last available items/, 'offline snapshot must explain the last-good fallback');
    assert.equal(state.items, 2, 'last-good items remain visible');
    assert.equal(state.disabledAnswers, state.items, 'offline in-app answering stays disabled');
    assert.equal(state.hrefs, 0, 'offline Home adds no external navigation');
    await capturePng('home-offline-en');
  } finally {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injected.identifier }).catch(() => {});
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` }).catch(() => {});
  }
  console.log('offline fallback checks passed: stale banner, last-good items, disabled actions, no links');
}

async function checkSetupWizard(baseUrl) {
  const setupDataDir = path.join(tempRoot, 'setup-wizard-data');
  await mkdir(setupDataDir, { recursive: true });
  const started = await startServerFor(setupDataDir, 'temporary setup-wizard server');
  try {
    await cdp.send('Page.navigate', { url: started.address });
    await waitUntil(async () => await evaluate("document.readyState === 'complete' && !document.querySelector('#auth').classList.contains('hidden') && !document.querySelector('#passwordForm').classList.contains('hidden')"), 'initial Setup wizard');
    assert.equal(await evaluate("document.querySelector('#passwordSubmit').textContent.includes('ตั้งรหัสผ่าน')"), true, 'fresh browser session must show the Setup wizard action');
    await evaluate(`(() => {
      document.querySelector('#password').value = 'Temporary-Wizard-Only-8842';
      document.querySelector('#passwordConfirm').value = 'Temporary-Wizard-Only-8842';
      document.querySelector('#passwordForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await waitUntil(async () => await evaluate("!document.querySelector('#shell').classList.contains('hidden')"), 'browser Setup wizard completion');
    const repeatedSetup = await evaluate(`fetch('/api/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'Temporary-Wizard-Skip-8843' }) }).then((response) => response.status)`);
    assert.equal(repeatedSetup, 409, 'browser session must observe setup skip after the wizard completes');
  } finally {
    await cdp.send('Page.navigate', { url: `${baseUrl}/index.html` }).catch(() => {});
    cleanupProblems.push(...await stopServer(started.child, 'temporary setup-wizard server'));
  }
  console.log('Setup wizard browser flow passed: fresh setup succeeds and repeated setup is skipped with 409');
}

let completed = false;
let checkFailure;
try {
  const baseUrl = await startFixtureServer();
  const setup = await fetch(`${baseUrl}/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'Temporary-Visual-Only-8841' }),
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(setup.status, 200, 'temporary server setup must succeed');
  const cookieHeaders = typeof setup.headers.getSetCookie === 'function'
    ? setup.headers.getSetCookie()
    : [setup.headers.get('set-cookie') || ''];
  const cookie = cookieHeaders[0].split(';', 1)[0];
  const separator = cookie.indexOf('=');
  assert.ok(separator > 0, 'temporary setup must return a session cookie');
  await startChrome();
  const requests = [];
  cdp.on('Network.requestWillBeSent', ({ request }) => requests.push(request.url));
  await captureMatrix(baseUrl, cookie.slice(0, separator), cookie.slice(separator + 1));
  await checkKeyboard(baseUrl);
  await checkZoom(baseUrl);
  await checkNavigationHeadingVisibility(baseUrl);
  await checkHelpBoundaryAndNoNetwork(baseUrl, requests);
  await checkOfflineFallback(baseUrl);
  await checkSetupWizard(baseUrl);
  completed = true;
  console.log(`visual matrix complete: ${captureCount} captures in ${outputDir}`);
} catch (error) {
  checkFailure = error;
}

// Cleanup is part of the outcome: a child that is still running, a failed kill,
// a temporary profile that could not be removed or a cleanup timeout means the
// run left resources behind, so it must not report success.
const cleanupErrors = [...cleanupProblems];
if (cdp) {
  // `Browser.close` can close the DevTools socket before its reply arrives, so
  // bound the wait; the forced Chrome stop below completes the shutdown.
  await cdp.send('Browser.close', {}, 3000).catch(() => {});
  cdp.close();
  cdp = null;
}
cleanupErrors.push(...await stopChild(chrome, { timeoutMs: 3000, label: 'headless Chrome' }));
cleanupErrors.push(...await stopChild(server, { timeoutMs: 3000, label: 'temporary fixture server' }));
cleanupErrors.push(...await removeTempRoot(tempRoot, { timeoutMs: 5000 }));

// The default capture directory is only kept when a check failed, so the
// failing screenshots can be inspected. A successful run removes its own
// exclusive captures. A caller-supplied OABC_VISUAL_OUT is never deleted.
if (!externalOutputDir && existsSync(outputDir)) {
  if (completed && !checkFailure) {
    cleanupErrors.push(...await removeTempRoot(outputDir, { timeoutMs: 5000, label: 'visual capture output' }));
  } else {
    writeDiagnostic(`oabc-visual-check: failed-run captures kept at ${outputDir}\n`);
  }
} else if (externalOutputDir && checkFailure) {
  writeDiagnostic(`oabc-visual-check: failed-run captures kept at caller-supplied ${outputDir}\n`);
}

if (checkFailure) {
  const detail = checkFailure instanceof Error ? (checkFailure.stack || checkFailure.message) : String(checkFailure);
  writeDiagnostic(`oabc-visual-check: run failed: ${detail}\n`);
}
if (cleanupErrors.length === 0) {
  console.log('cleanup complete: headless Chrome and the temporary server stopped, temporary profile removed');
}
reportCleanupFailures(cleanupErrors);
if (!completed && !checkFailure) {
  writeDiagnostic('oabc-visual-check: the visual matrix ended before all checks completed\n');
}
// Exit explicitly: on a failed cleanup a lagging handle must not keep the runner
// alive after it has already reported failure, and a successful matrix must not
// stay alive because of a lagging Chrome/undici keep-alive handle either.
process.exit(runExitCode({ completed, checkFailure, cleanupErrors }));
